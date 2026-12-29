/* =============================================================================
   ticks.ts — 휴대전화 위젯에서 끝냈다고 누른 것을 장부로 옮긴다.

   위젯은 열쇠를 품지 못한다. 그래서 /done 을 부르지 못하고, 깃헙 커넥터로
   저장소의 ticks/ 아래에 작은 파일 하나를 남긴다. 파일 이름이 곧 표시다.
   이름은 할 일 열쇠(항목.지문)의 SHA-1 앞 열여섯 글자다. 저장소가 공개여도
   어느 항목의 어느 할 일인지 이름에서 드러나지 않는다.

   순서
     ticks/ 를 훑는다 → 비었으면 아무것도 안 한다
     데이터를 풀어 할 일마다 같은 셈을 해 보고, 이름이 맞는 것을 장부에 적는다
     훑은 파일을 한 커밋으로 지운다
   장부에 적어 두면 같은 시계에 뒤따라 도는 flush 가 데이터에 옮긴다.
   이 파일은 data.enc 를 고치지 않는다. 읽기만 한다.

   지우다 실패해도 다음 회차에 다시 훑을 뿐이다. 같은 열쇠를 두 번 적어도
   결과는 같고, 이미 데이터에서 빠진 할 일은 짝이 없으니 파일만 지워진다.

   설정이 하나라도 없으면 조용히 건너뛴다.
   ========================================================================== */
import { loadData, type FlushEnv } from './flush';

const DIR = 'ticks';
const BRANCH = 'main';
const DONE_KEY = 'board';

type Any = any;

function headers(env: FlushEnv) {
  return {
    authorization: `Bearer ${env.GITHUB_TOKEN}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'loggia-worker',
    'content-type': 'application/json',
  };
}

async function gh(env: FlushEnv, path: string, init?: RequestInit): Promise<Any> {
  const base = env.GITHUB_API || 'https://api.github.com';
  const res = await fetch(`${base}${path}`, { ...init, headers: headers(env) });
  if (!res.ok) throw new Error(`깃허브 ${path} → ${res.status} ${await res.text()}`);
  return res.json();
}

async function sha1(t: string) {
  const h = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(t));
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** 위젯과 같은 셈. 열쇠는 flush 가 쓰는 「항목.지문」 그대로다. */
export async function markOf(item: string, text: string): Promise<{ key: string; mark: string }> {
  const key = `${item}.${(await sha1(text)).slice(0, 8)}`;
  return { key, mark: (await sha1(key)).slice(0, 16) };
}

export async function soakTicks(env: FlushEnv): Promise<string> {
  if (!env.LEDGER || !env.PAGE_KEY || !env.GITHUB_TOKEN) {
    return '위젯 표시를 걷을 설정이 없어 건너뜁니다';
  }
  const repo = env.GITHUB_REPO || 'eeruwang/loggia';
  const base = env.GITHUB_API || 'https://api.github.com';

  // 자리가 아직 없으면 404 다. 위젯에서 한 번도 누르지 않은 것이니 잘못이 아니다
  const res = await fetch(`${base}/repos/${repo}/contents/${DIR}?ref=${BRANCH}`,
    { headers: headers(env) });
  if (res.status === 404) return '위젯 표시가 없습니다';
  if (!res.ok) throw new Error(`깃허브 ${DIR} → ${res.status} ${await res.text()}`);
  const list = (await res.json()) as Any;
  const files: Any[] = (Array.isArray(list) ? list : []).filter(
    (f: Any) => f && f.type === 'file' && /^[0-9a-f]{16}\.json$/.test(String(f.name)));
  if (!files.length) return '위젯 표시가 없습니다';

  // 판의 할 일마다 표시를 셈해 둔다
  const d = await loadData(env);
  const keyByMark = new Map<string, string>();
  for (const s of d.sections || []) {
    for (const it of s.items || []) {
      const steps = it.steps || (it.next ? [it.next] : []);
      for (const x of steps) {
        const t = typeof x === 'string' ? x : x && x.t;
        if (!t) continue;
        const m = await markOf(String(it.id), String(t));
        keyByMark.set(m.mark, m.key);
      }
    }
  }

  // 날짜는 판의 다른 자리와 같이 서울 기준으로 적는다
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const done = ((await env.LEDGER.get(DONE_KEY, 'json')) ?? {}) as Record<string, Any>;
  let n = 0;
  for (const f of files) {
    const key = keyByMark.get(String(f.name).slice(0, 16));
    if (key && !done[key]) { done[key] = { at: today }; n++; }
  }
  if (n) await env.LEDGER.put(DONE_KEY, JSON.stringify(done));

  // 훑은 파일을 한 커밋으로 지운다. 장부에 적은 다음이라야 표시를 잃지 않는다
  const ref = await gh(env, `/repos/${repo}/git/ref/heads/${BRANCH}`);
  const parent = ref.object.sha;
  const head = await gh(env, `/repos/${repo}/git/commits/${parent}`);
  const tree = files.map((f: Any) => ({
    path: `${DIR}/${f.name}`, mode: '100644', type: 'blob', sha: null,
  }));
  const newTree = await gh(env, `/repos/${repo}/git/trees`, {
    method: 'POST', body: JSON.stringify({ base_tree: head.tree.sha, tree }),
  });
  const commit = await gh(env, `/repos/${repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({
      message: `위젯 표시 ${files.length}건을 걷었습니다`, tree: newTree.sha, parents: [parent],
    }),
  });
  await gh(env, `/repos/${repo}/git/refs/heads/${BRANCH}`, {
    method: 'PATCH', body: JSON.stringify({ sha: commit.sha }),
  });
  return `위젯 표시 ${files.length}건 가운데 ${n}건을 장부에 적었습니다`;
}
