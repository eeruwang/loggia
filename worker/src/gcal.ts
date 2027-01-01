/* =============================================================================
   gcal.ts — 워커가 구글 캘린더의 「로지아」 캘린더를 직접 읽고 쓴다.

   틱틱과 같은 틀이다. 다섯 분마다 캘린더를 읽어 판과 견주고, 캘린더를 판에
   맞추고, 사람이 캘린더에서 한 일은 장부에 적는다. 장부는 같은 시계에 도는
   flush 가 데이터에 옮긴다. 이 파일은 data.enc 를 고치지 않는다. 읽기만 한다.

   갖춰야 할 것
     GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET  구글 클라우드 콘솔에서 받는다
     KV 에 든 토큰                            /gc/login 을 한 번 눌러 받는다
   하나라도 없으면 조용히 건너뛴다.

   판에서 캘린더로 나가는 것 (모두 하루 종일 일정)
     할 일의 기한          [항목 이름] 할 일       열쇠 <항목>.<지문>
     항목의 마감           [항목 이름] 마감        열쇠 due:<항목>
     (항목 이름은 데이터의 short. 없으면 제목)
     낼 곳의 마감          [낼 곳] 이름 마감       열쇠 vdue:<낼 곳>
     해마다 돌아오는 것    [해마다] 이름           열쇠 rep:<낼 곳>:<이름>  (해마다 되풀이)

   캘린더에서 판으로 돌아오는 것
     할 일 일정의 날짜, 제목, 설명을 고치면  그 할 일의 기한, 글, 메모가 바뀐다
     할 일 일정의 머리 [항목] 을 바꾸면       그 할 일이 그 항목으로 옮겨 간다
     할 일 일정을 지우면                      그 할 일을 끝낸 것으로 친다
     마감 일정의 날짜를 옮기면                항목이나 낼 곳의 마감이 바뀐다
     마감 일정을 지우면                        마감은 그대로 두고 그 일정만 다시 만들지 않는다.
                                               판에서 마감 날짜가 바뀌면 다시 만든다
     해마다 일정은 판을 따른다. 캘린더에서 고친 것은 되돌린다
     새로 만든 일정                           제목 머리 [항목 이름] 으로 그 항목의 할 일이 된다.
                                               머리가 없거나 맞는 항목이 없으면 새 항목으로
                                               심는다. 다음 갱신 때 Claude 가 자리를 묻는다

   누가 고쳤는지 가리는 법
     틱틱과 같다. 회차마다 캘린더에서 본 값을 살림에 적어 둔다. 이번에 본 값이
     지난 회차와 다르면 캘린더에서 고친 것이니 판으로 보낸다. 캘린더는 그대로인데
     판이 다르면 판에서 고친 것이니 캘린더를 고친다.

   어느 일정이 판의 무엇인지 알아보는 법
     일정의 extendedProperties.private.loggia 에 열쇠를 적는다. 사람 눈에는
     보이지 않고, 일정을 옮기거나 고쳐도 따라다닌다.
   ========================================================================== */
import { loadData, type FlushEnv } from './flush';

export interface GCEnv extends FlushEnv {
  LEDGER?: KVNamespace;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REDIRECT?: string;
  GOOGLE_CALENDAR_ID?: string;   // 손으로 정할 때만. 비우면 「로지아」 캘린더를 만들어 쓴다
  GOOGLE_API?: string;           // 시험할 때만 바꾼다
  GOOGLE_TOKEN_URL?: string;     // 시험할 때만 바꾼다
  LEDGER_TOKEN?: string;
}

type Any = any;

const TOKEN_KEY = 'gcal:token';
const CAL_KEY = 'gcal:cal';
const SEEN_KEY = 'gcal:seen';
const HIDE_KEY = 'gcal:hide';
const HEALTH_KEY = 'gcal:health';
const DONE_KEY = 'board';
const ADD_KEY = 'added';
const EDIT_KEY = 'edited';
const SEED_KEY = 'seeds';

const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const SCOPE = 'https://www.googleapis.com/auth/calendar';
const CAL_NAME = '로지아';
const TZ = 'Asia/Seoul';
/* 한 회차에 쓰는 횟수의 상한. 워커가 한 번 깨어나 바깥으로 부를 수 있는 수에
   한도가 있다. 처음 이을 때 만들 일정이 많으면 몇 회차에 나눠 만든다. */
const WRITE_CAP = 30;
/* 하루 종일 일정의 알림. 그날 0시를 기준으로 잰다.
   900 분 앞은 전날 아침 아홉 시, 9540 분 앞은 일주일 전 아침 아홉 시다.
   만들 때 한 번만 건다. 사람이 고친 알림은 건드리지 않는다. */
const REMIND_TODO = [{ method: 'popup', minutes: 900 }];
const REMIND_DUE = [{ method: 'popup', minutes: 9540 }, { method: 'popup', minutes: 900 }];

const api = (env: GCEnv) => env.GOOGLE_API || 'https://www.googleapis.com/calendar/v3';
const tokenUrl = (env: GCEnv) => env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const redirectUri = (env: GCEnv) =>
  env.GOOGLE_REDIRECT || 'https://loggia.moonilsun.com/gc/callback';
const say = (t: string, status = 200) => new Response(t, {
  status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

/* ── 토큰 ────────────────────────────────────────────────────────────────── */

/** 구글의 허용 화면으로 보낸다.  GET /gc/login?k=<LEDGER_TOKEN> */
export function gcLogin(env: GCEnv): Response {
  if (!env.GOOGLE_CLIENT_ID) return say('설정이 없습니다', 404);
  const u = new URL(AUTH);
  u.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
  u.searchParams.set('redirect_uri', redirectUri(env));
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', SCOPE);
  u.searchParams.set('access_type', 'offline');   // 오래 쓰는 토큰을 받는다
  u.searchParams.set('prompt', 'consent');         // 그래야 매번 그 토큰이 온다
  u.searchParams.set('state', 'loggia');
  return Response.redirect(u.toString(), 302);
}

/** 구글이 되돌려 보내는 자리.  GET /gc/callback?code=... */
export async function gcCallback(env: GCEnv, url: URL): Promise<Response> {
  const code = url.searchParams.get('code');
  if (!code) return say(`코드가 없습니다 ${url.searchParams.get('error') || ''}`, 400);
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.LEDGER) {
    return say('설정이 없습니다', 404);
  }
  const res = await fetch(tokenUrl(env), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, grant_type: 'authorization_code', redirect_uri: redirectUri(env),
      client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
    }),
  });
  const j = (await res.json()) as Any;
  if (!res.ok || !j.refresh_token) {
    return say(`토큰을 받지 못했습니다 ${res.status} ${j.error || ''} ${j.error_description || ''}`, 502);
  }
  await env.LEDGER.put(TOKEN_KEY, JSON.stringify({
    refresh: j.refresh_token, access: j.access_token,
    exp: Date.now() + (Number(j.expires_in || 3600) - 120) * 1000,
  }));
  try {
    const id = await calendarId(env, j.access_token);
    return say(`구글 캘린더를 이었습니다. 「${CAL_NAME}」 캘린더 ${id}\n`
      + '다섯 분 안에 일정이 채워지기 시작합니다. 이 창은 닫아도 됩니다.');
  } catch (e) {
    return say(`토큰은 받았으나 캘린더를 만들지 못했습니다\n${e}`, 502);
  }
}

async function token(env: GCEnv): Promise<string | null> {
  if (!env.LEDGER || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return null;
  const t = (await env.LEDGER.get(TOKEN_KEY, 'json')) as Any;
  if (!t?.refresh) return null;
  if (t.access && t.exp && t.exp > Date.now()) return t.access;
  const res = await fetch(tokenUrl(env), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token', refresh_token: t.refresh,
      client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
    }),
  });
  const j = (await res.json()) as Any;
  if (!res.ok || !j.access_token) {
    // 끊겼다. 동의 화면이 「테스트」로 남아 있으면 이레마다 이렇게 된다
    await env.LEDGER.put(HEALTH_KEY, JSON.stringify({
      at: Date.now(), ok: false, why: `토큰 갱신 실패 ${res.status} ${j.error || ''}`,
    }));
    return null;
  }
  await env.LEDGER.put(TOKEN_KEY, JSON.stringify({
    ...t, access: j.access_token,
    exp: Date.now() + (Number(j.expires_in || 3600) - 120) * 1000,
  }));
  return j.access_token;
}

async function gc(env: GCEnv, tok: string, path: string, init?: RequestInit): Promise<Any> {
  const res = await fetch(`${api(env)}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${tok}`,
      'content-type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  if (res.status === 204) return null;
  const text = await res.text();
  if (!res.ok) {
    const err: Any = new Error(`구글 ${init?.method || 'GET'} ${path} → ${res.status} ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

/** 「로지아」 캘린더의 아이디. 없으면 만든다. */
async function calendarId(env: GCEnv, tok: string): Promise<string> {
  if (env.GOOGLE_CALENDAR_ID) return env.GOOGLE_CALENDAR_ID;
  const kept = env.LEDGER ? await env.LEDGER.get(CAL_KEY) : null;
  if (kept) {
    try {
      await gc(env, tok, `/calendars/${encodeURIComponent(kept)}`);
      return kept;
    } catch (e: Any) {
      if (e.status !== 404 && e.status !== 410) throw e;
      // 사람이 캘린더를 통째로 지웠다. 새로 만든다
    }
  }
  // 같은 이름이 이미 있으면 그것을 쓴다
  const list = await gc(env, tok, '/users/me/calendarList?maxResults=250');
  const found = (list?.items || []).find((c: Any) => c.summary === CAL_NAME && c.accessRole === 'owner');
  let id = found?.id;
  if (!id) {
    const made = await gc(env, tok, '/calendars', {
      method: 'POST',
      body: JSON.stringify({ summary: CAL_NAME, timeZone: TZ,
        description: '로지아 판과 양방향으로 맞춰지는 캘린더. loggia.moonilsun.com' }),
    });
    id = made.id;
  }
  if (env.LEDGER) {
    await env.LEDGER.put(CAL_KEY, id);
    // 새 캘린더면 지난 살림은 쓸모가 없다
    if (!found || found.id !== kept) await env.LEDGER.put(SEEN_KEY, '{}');
  }
  return id;
}

/** 이어졌는지 눈으로 보는 자리.  GET /gc/probe?k=<LEDGER_TOKEN> */
export async function gcProbe(env: GCEnv): Promise<Response> {
  const tok = await token(env);
  const h = env.LEDGER ? await env.LEDGER.get(HEALTH_KEY) : null;
  if (!tok) return say(`토큰이 없거나 끊겼습니다\n마지막 기록 ${h || '없음'}`);
  try {
    const id = await calendarId(env, tok);
    const ev = await gc(env, tok, `/calendars/${encodeURIComponent(id)}/events?maxResults=2500`);
    const reps = (ev?.items || []).filter((e: Any) => e.recurrence)
      .map((e: Any) => `  ${e.summary} ${e.recurrence.join(' | ')}`).join('\n');
    return say(`이어져 있습니다. 「${CAL_NAME}」 ${id}\n일정 ${(ev?.items || []).length}개\n`
      + `마지막 기록 ${h || '없음'}\n해마다 일정\n${reps}`);
  } catch (e) {
    return say(`통하지 않습니다\n${e}`);
  }
}

/* ── 날짜와 글 ───────────────────────────────────────────────────────────── */

async function fp(t: string) {
  const b = new TextEncoder().encode(t);
  const h = await crypto.subtle.digest('SHA-1', b);
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 8);
}

const plus = (d: string, n: number) => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const isDay = (s: Any) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
/** 연월만 적힌 마감은 그 달 1일에 둔다. */
const dayOf = (s: Any): string | null => {
  if (isDay(s)) return s;
  if (typeof s === 'string' && /^\d{4}-\d{2}$/.test(s)) return `${s}-01`;
  return null;
};

/** 시각이 있는 일정의 날짜. 일정에 시간대가 적혀 있으면 그 시간대의 날짜로 읽는다.
    몬트리올 토요일 오전 11시는 서울에서는 일요일 0시라, 구글이 캘린더 시간대로 돌려준
    글자를 앞에서 자르기만 하면 판의 날짜가 하루 밀린다. */
function dayIn(x: Any): string | null {
  const dt = x?.dateTime;
  if (!dt) return null;
  if (x.timeZone) {
    try {
      const p = new Intl.DateTimeFormat('en-CA', { timeZone: x.timeZone,
        year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(dt));
      if (isDay(p)) return p;
    } catch { /* 모르는 시간대면 아래로 */ }
  }
  return String(dt).slice(0, 10) || null;
}

/** 일정의 시작일과 끝날. 하루 종일 일정은 끝이 다음 날이라 하루를 뺀다. */
function span(ev: Any): { from: string | null; to: string | null } {
  const s = ev.start?.date || dayIn(ev.start) || null;
  let e = ev.end?.date ? plus(ev.end.date, -1) : (dayIn(ev.end) || s);
  if (e && s && e < s) e = s;
  return { from: s, to: e };
}

/** 제목 머리의 [ ] 를 떼어 낸다. */
function head(summary: string): { tag: string | null; rest: string } {
  const m = /^\s*\[([^\]]+)\]\s*(.*)$/s.exec(summary || '');
  return m ? { tag: m[1].trim(), rest: m[2].trim() } : { tag: null, rest: (summary || '').trim() };
}

function stepsOf(item: Any): Any[] {
  const st = item.steps || (item.next ? [item.next] : []);
  return st.map((x: Any) => (typeof x === 'string' ? { t: x } : { ...x }));
}

/** 캘린더 제목 머리에 보일 항목 이름. 데이터의 short 를 쓰고, 없으면 제목을 쓴다. */
function label(it: Any): string {
  const t = String(it.short || it.title || it.id || '').replace(/[\[\]]/g, '').trim();
  return t.length > 24 ? `${t.slice(0, 23)}…` : t;
}

/** 머리의 글로 항목을 찾는다. 아이디가 같으면 그것, 아니면 제목이나 아이디에
    그 글이 든 항목이 하나뿐일 때만. 둘 이상이면 모른다고 한다. */
function resolve(items: Map<string, Any>, tag: string | null): string | null {
  if (!tag) return null;
  const s = tag.toLowerCase();
  if (items.has(tag)) return tag;
  for (const id of items.keys()) if (id.toLowerCase() === s) return id;
  // 캘린더에 보이는 이름이 그대로 적혀 있으면 그 항목이다
  for (const [id, it] of items) if (label(it).toLowerCase() === s) return id;
  const hits = [...items.entries()].filter(([id, it]) =>
    id.toLowerCase().includes(s) || String(it.title || '').toLowerCase().includes(s)
    || String(it.short || '').toLowerCase().includes(s));
  return hits.length === 1 ? hits[0][0] : null;
}

/** 해마다 되풀이하는 규칙과 그다음 날짜. */
function yearly(r: Any, today: string): { start: string; rule: string } | null {
  const months: number[] = (r.months || []).map(Number).filter((m: number) => m >= 1 && m <= 12);
  if (!months.length) return null;
  const last = r.day === '말일';
  const dd = last ? -1 : Number(r.day);
  if (!last && !(dd >= 1 && dd <= 31)) return null;
  const y0 = Number(today.slice(0, 4));
  let start: string | null = null;
  for (const y of [y0, y0 + 1]) {
    for (const m of [...months].sort((a, b) => a - b)) {
      const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const d = last ? lastDay : Math.min(dd, lastDay);
      const s = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      if (s >= today) { start = s; break; }
    }
    if (start) break;
  }
  if (!start) return null;
  return {
    start,
    rule: `RRULE:FREQ=YEARLY;BYMONTH=${[...months].sort((a, b) => a - b).join(',')};BYMONTHDAY=${dd}`,
  };
}

/* ── 한 회차 ─────────────────────────────────────────────────────────────── */

interface Want {
  kind: 'todo' | 'due' | 'vdue' | 'rep';
  summary: string;
  from: string | null;     // 시작일
  to: string | null;       // 끝날 (하루짜리면 시작일과 같다)
  desc: string;
  rule?: string;           // 되풀이 규칙. 여러 줄이면 줄바꿈으로 잇는다
  item?: string;           // 할 일과 항목 마감
  lab?: string;            // 제목 머리에 보일 항목 이름
  venue?: string;          // 낼 곳 마감. 항목 마감에 붙으면 같은 날로 합친 낼 곳
  t?: string;              // 할 일의 글
}

/** 판이 바라는 캘린더. */
async function wanted(d: Any, today: string) {
  const want = new Map<string, Want>();
  const items = new Map<string, Any>();
  for (const s of d.sections || []) {
    for (const it of s.items || []) {
      items.set(it.id, it);
      for (const x of stepsOf(it)) {
        if (!isDay(x.due)) continue;
        const from = isDay(x.from) && x.from < x.due ? x.from : x.due;
        want.set(`${it.id}.${await fp(x.t)}`, {
          kind: 'todo', summary: `[${label(it)}] ${x.t}`, from, to: x.due,
          desc: x.memo || '', item: it.id, t: x.t, lab: label(it),
        });
      }
      const dl = dayOf(it.dates?.deadline);
      if (dl) {
        want.set(`due:${it.id}`, {
          kind: 'due', summary: `[${label(it)}] 마감`, from: dl, to: dl,
          desc: isDay(it.dates.deadline) ? '' : `${it.dates.deadline} 중. 날짜는 아직 모른다`,
          item: it.id,
        });
      }
    }
  }
  const vens = new Map<string, Any>();
  for (const g of d.venueGroups || []) {
    if (/지난/.test(String(g.name || ''))) continue;
    for (const v of g.venues || []) {
      vens.set(v.id, v);
      const dl = dayOf(v.deadline);
      if (!dl) continue;
      const tail = isDay(v.deadline) ? '' : `${v.deadline} 중. 날짜는 아직 모른다\n`;
      want.set(`vdue:${v.id}`, {
        kind: 'vdue', summary: `[낼 곳] ${v.name} 마감`, from: dl, to: dl,
        desc: `${tail}${v.sub ? v.sub + '\n' : ''}${v.url || ''}`.trim(), venue: v.id,
      });
    }
  }
  for (const r of d.repeats || []) {
    const y = yearly(r, today);
    if (!y) continue;
    const v = vens.get(r.venue) || {};
    want.set(`rep:${r.venue || ''}:${r.label}`, {
      kind: 'rep',
      summary: `[해마다] ${r.label} ${v.name || r.venue || ''}${r['짐작'] ? ' (짐작)' : ''}`.trim(),
      from: y.start, to: y.start, desc: r.note || '', rule: y.rule,
    });
  }
  /* 같은 마감이 두 번 보이지 않게 한다.
     항목의 마감과 그 항목이 겨누는 낼 곳의 마감이 같은 날이면 낼 곳 쪽을 뺀다.
     항목 마감 일정의 날짜를 옮기면 낼 곳의 마감도 함께 옮긴다.
     해마다 일정이 그해 마감과 같은 날에 떨어지면 그 한 회만 빼 둔다. */
  const taken = new Map<string, string>();     // 낼 곳 → 그 마감이 보이는 날
  for (const it of items.values()) {
    const w = want.get(`due:${it.id}`);
    const vw = it.venue ? want.get(`vdue:${it.venue}`) : undefined;
    if (w && vw && vw.from === w.from) {
      want.delete(`vdue:${it.venue}`);
      w.venue = it.venue;
    }
    if (w && it.venue) taken.set(it.venue, w.from!);
  }
  for (const [k, w] of want) {
    if (w.kind === 'vdue' && w.venue && !taken.has(w.venue)) taken.set(w.venue, w.from!);
    if (w.kind !== 'rep') continue;
    const vid = k.slice(4, k.indexOf(':', 4));
    if (taken.get(vid) === w.from) {
      w.rule = `${w.rule}\nEXDATE;VALUE=DATE:${w.from!.replace(/-/g, '')}`;
    }
  }
  return { want, items };
}

/** 캘린더에 보낼 일정의 몸. */
function body(k: string, w: Want, withReminders: boolean): Any {
  const b: Any = {
    summary: w.summary,
    description: w.desc,
    start: { date: w.from },
    end: { date: plus(w.to || w.from!, 1) },
    transparency: 'transparent',
    extendedProperties: { private: { loggia: k } },
  };
  if (w.rule) b.recurrence = w.rule.split('\n');
  if (withReminders) {
    b.reminders = { useDefault: false, overrides: w.kind === 'todo' ? REMIND_TODO : REMIND_DUE };
  }
  return b;
}

/** 되풀이 규칙을 견줄 꼴로. 구글은 줄의 차례를 바꿔 돌려주기도 한다.
    EXDATE 는 날짜 여덟 자리만 남긴다. 구글이 꼬리를 붙여 돌려줄 때가 있다. */
const rules = (xs: string[]) => xs.map((x) => {
  const t = String(x).trim();
  if (/^EXDATE/i.test(t)) return `EXDATE ${(t.match(/\d{8}/g) || []).sort().join(',')}`;
  return t.toUpperCase();
}).sort().join('\n');

/** 살림에 적는 한 줄. 지난 회차에 캘린더에서 본 모습이다. */
/** 이미 있는 일정을 판에 맞출 때 보내는 몸.
    시각이 있는 일정은 날짜가 판과 같으면 시각을 그대로 둔다. 날짜가 다르면 하루 종일
    일정으로 바꾸는데, 이때 dateTime 을 비우지 않고 date 만 보내면 구글이 400
    「Invalid start time」으로 물리고 그 회차 전체가 멈춘다. */
function bodyFor(ev: Any, k: string, w: Want): Any {
  const b = body(k, w, false);
  if (!ev?.start?.dateTime && !ev?.end?.dateTime) return b;
  const sp = span(ev);
  if (sp.from === w.from && sp.to === (w.to || w.from)) {
    delete b.start; delete b.end; delete b.transparency;
    return b;
  }
  b.start = { date: w.from, dateTime: null, timeZone: null };
  b.end = { date: plus(w.to || w.from!, 1), dateTime: null, timeZone: null };
  return b;
}

const snap = (ev: Any) => {
  const sp = span(ev);
  return { s: ev.summary || '', f: sp.from, e: sp.to, d: ev.description || '',
           r: rules(ev.recurrence || []) };
};
const snapOfWant = (w: Want) => ({
  s: w.summary, f: w.from, e: w.to, d: w.desc, r: rules(w.rule ? w.rule.split('\n') : []) });
const same = (a: Any, b: Any) =>
  a.s === b.s && a.f === b.f && a.e === b.e && (a.d || '') === (b.d || '') && (a.r || '') === (b.r || '');

export async function gcSync(env: GCEnv): Promise<string> {
  if (!env.LEDGER || !env.PAGE_KEY || !env.GITHUB_TOKEN
      || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return '구글 캘린더 설정이 없어 건너뜁니다';
  }
  const tok = await token(env);
  if (!tok) return '구글 캘린더 토큰이 없어 건너뜁니다';
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const cal = encodeURIComponent(await calendarId(env, tok));
  const d = await loadData(env);
  const { want, items } = await wanted(d, today);

  // 캘린더의 지금. 지운 것도 함께 받아야 사람이 지웠는지 안다
  const events: Any[] = [];
  let page: string | null = null;
  do {
    const q = new URLSearchParams({ maxResults: '2500', showDeleted: 'true', singleEvents: 'false' });
    if (page) q.set('pageToken', page);
    const r = await gc(env, tok, `/calendars/${cal}/events?${q}`);
    events.push(...(r?.items || []));
    page = r?.nextPageToken || null;
  } while (page);

  const seen = ((await env.LEDGER.get(SEEN_KEY, 'json')) ?? {}) as Record<string, Any>;
  const hide = ((await env.LEDGER.get(HIDE_KEY, 'json')) ?? {}) as Record<string, string>;
  const nowSeen: Record<string, Any> = {};
  const done: Any = {}; const add: Any = {}; const edit: Any = {}; const seed: Any = {};
  const note: string[] = [];
  const here = new Set<string>();
  let writes = 0;
  const canWrite = () => writes < WRITE_CAP;
  const patch = async (id: string, b: Any) => {
    writes++;
    return gc(env, tok, `/calendars/${cal}/events/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(b) });
  };
  const remove = async (id: string) => {
    writes++;
    try {
      await gc(env, tok, `/calendars/${cal}/events/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch (e: Any) {
      if (e.status !== 404 && e.status !== 410) throw e;
    }
  };

  // 하나의 열쇠에 일정이 둘 이상 붙어 있으면 하나만 남긴다
  const byKey = new Map<string, Any>();
  // 이미 일정이 붙어 있는 열쇠들
  const evKeys = new Set<string>(events
    .filter((e) => e.status !== 'cancelled' && !e.recurringEventId)
    .map((e) => e.extendedProperties?.private?.loggia).filter(Boolean));

  for (const ev of events) {
    // 되풀이 일정의 한 회를 따로 고치거나 지운 것. 해마다 일정은 판을 따르므로 손대지 않는다
    if (ev.recurringEventId) continue;
    const k: string | undefined = ev.extendedProperties?.private?.loggia;
    const last = seen[ev.id];

    // 사람이 지운 것
    if (ev.status === 'cancelled') {
      if (!last || !k) continue;          // 우리가 지운 것이거나 모르는 것
      const w = want.get(k);
      if (w?.kind === 'todo') {
        done[k] = { at: today };
        note.push(`캘린더에서 지움, 끝냄 ${k}`);
      } else if (w) {
        hide[k] = w.from || '';
        note.push(`캘린더에서 지움, 다시 만들지 않음 ${k}`);
      }
      continue;
    }

    // 캘린더에서 새로 만든 것
    if (!k) {
      // 이번 회차에 더 쓸 수 없으면 다음 회차로 미룬다. 열쇠를 못 붙인 채 장부에만
      // 적으면 다음 회차에 같은 일정을 또 새것으로 읽어 두 번 들어간다
      if (!canWrite()) continue;
      const sp = span(ev);
      const { tag, rest } = head(ev.summary || '');
      const iid = resolve(items, tag);
      if (iid && rest) {
        const row: Any = { item: iid, t: rest, at: today };
        if (sp.to) row.due = sp.to;
        if (sp.from && sp.to && sp.from !== sp.to) row.from = sp.from;
        if ((ev.description || '').trim()) row.memo = String(ev.description).trim();
        const nk = `${iid}.${await fp(rest)}`;
        const b = { summary: `[${label(items.get(iid))}] ${rest}`,
                    extendedProperties: { private: { loggia: nk } } };
        const got = await patch(ev.id, b);
        nowSeen[ev.id] = { k: nk, ...snap(got || { ...ev, ...b }) };
        add[`gc-${ev.id}`] = row;
        here.add(nk);
        note.push(`새 할 일 ${iid}`);
        continue;
      }
      // 맞는 항목이 없다. 새 항목으로 심는다
      const title = (rest || ev.summary || '').trim();
      if (!title) continue;
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const sid = (slug.length > 2 ? slug.slice(0, 20)
        : `gc-${String(ev.id).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)}`);
      if (items.has(sid)) continue;       // 지난 회차에 심어 이미 항목이 되었다
      const row: Any = { title, at: today, kind: '미정',
        note: `구글 캘린더에서 들어온 일정. 머리 [${tag || ''}] 로 맞는 항목을 찾지 못했다.`
          + ((ev.description || '').trim() ? `\n${String(ev.description).trim()}` : '') };
      if (sp.to) row.deadline = sp.to;
      const b = { summary: `[${title.slice(0, 24)}] 마감`,
                  extendedProperties: { private: { loggia: `due:${sid}` } } };
      const got = await patch(ev.id, b);
      nowSeen[ev.id] = { k: `due:${sid}`, ...snap(got || { ...ev, ...b }) };
      seed[sid] = row;
      here.add(`due:${sid}`);
      note.push(`새 항목 ${sid}`);
      continue;
    }

    // 판이 더는 바라지 않는 것
    let w = want.get(k);
    if (!w && k.includes('.') && !k.includes(':')) {
      /* 판에서 할 일의 글을 고치면 열쇠가 바뀐다. 같은 항목에 같은 날짜로 아직 일정이
         없는 할 일이 있으면 그것이 이 일정이다. 지우고 새로 만들지 않고 열쇠를 옮긴다.
         그래야 사람이 이 일정에 걸어 둔 알림이 남는다. */
      const iid = k.slice(0, k.lastIndexOf('.'));
      const sp = span(ev);
      const c = [...want.entries()].find(([ck, cw]) => cw.kind === 'todo' && cw.item === iid
        && !evKeys.has(ck) && !here.has(ck) && cw.to === sp.to);
      if (c && canWrite()) {
        const got = await patch(ev.id, bodyFor(ev, c[0], c[1]));
        nowSeen[ev.id] = { k: c[0], ...snap(got || ev) };
        here.add(c[0]);
        note.push(`열쇠 옮김 ${k} → ${c[0]}`);
        continue;
      }
    }
    if (!w) {
      if (canWrite()) {
        await remove(ev.id);
        note.push(`판에 없어 거둠 ${k}`);
      } else {
        nowSeen[ev.id] = last || { k, ...snap(ev) };
      }
      continue;
    }
    if (byKey.has(k)) {
      if (canWrite()) { await remove(ev.id); note.push(`겹쳐서 거둠 ${k}`); }
      continue;
    }
    byKey.set(k, ev);
    here.add(k);
    delete hide[k];

    const now = snap(ev);
    const goal = snapOfWant(w);
    const calMoved = !!last && !same(last, now);
    const boardDiff = !same(goal, now);

    if (!boardDiff) { nowSeen[ev.id] = { k, ...now }; continue; }

    if (calMoved) {
      // 캘린더에서 고쳤다. 판으로 보낸다
      if (w.kind === 'todo') {
        const { tag, rest } = head(now.s);
        const iid = resolve(items, tag) || w.item!;
        const text = rest || w.t!;
        if (iid !== w.item) {
          // 머리를 바꿔 다른 항목으로 옮겼다
          edit[k] = { item: w.item, t: w.t, del: true, at: today };
          const row: Any = { item: iid, t: text, at: today };
          if (now.e) row.due = now.e;
          if (now.f && now.e && now.f !== now.e) row.from = now.f;
          if ((now.d || '').trim()) row.memo = now.d.trim();
          add[`gcmv-${ev.id}`] = row;
          const nk = `${iid}.${await fp(text)}`;
          if (canWrite()) {
            const b = { summary: `[${label(items.get(iid))}] ${text}`,
                        extendedProperties: { private: { loggia: nk } } };
            const got = await patch(ev.id, b);
            nowSeen[ev.id] = { k: nk, ...snap(got || { ...ev, ...b }) };
          }
          note.push(`항목 옮김 ${w.item} → ${iid}`);
          continue;
        }
        const row: Any = { item: w.item, t: text, at: today, memo: now.d || '' };
        if (now.e) row.due = now.e;
        row.from = (now.f && now.e && now.f !== now.e) ? now.f : '';
        edit[k] = row;
        note.push(`캘린더에서 고침 ${k}`);
        /* 글을 고치면 열쇠가 바뀐다. 다음 회차에 판이 새 열쇠로 이 일정을 알아보도록
           일정에도 새 열쇠를 적는다. 머리를 지웠으면 판의 꼴로 되돌려 둔다. */
        const nk = `${w.item}.${await fp(text)}`;
        const b: Any = {};
        if (`[${w.lab}] ${text}` !== now.s) b.summary = `[${w.lab}] ${text}`;
        if (nk !== k) b.extendedProperties = { private: { loggia: nk } };
        if (Object.keys(b).length && canWrite()) {
          const got = await patch(ev.id, b);
          nowSeen[ev.id] = { k: nk, ...snap(got || { ...ev, ...b }) };
        } else {
          nowSeen[ev.id] = { k: nk, ...now };
        }
        continue;
      }
      if ((w.kind === 'due' || w.kind === 'vdue') && now.f && now.f !== goal.f) {
        // 마감 날짜를 옮겼다. 제목과 설명은 판을 따른다
        if (w.kind === 'due') edit[`due:${w.item}`] = { item: w.item, deadline: now.f, at: today };
        // 항목 마감에 합쳐 둔 낼 곳의 마감도 함께 옮긴다
        if (w.venue) edit[`vdue:${w.venue}`] = { venue: w.venue, deadline: now.f, at: today };
        note.push(`캘린더에서 마감 옮김 ${k} → ${now.f}`);
        const fixed = { ...goal, f: now.f, e: now.f };
        if (!same({ ...now, e: now.f }, fixed) && canWrite()) {
          const b = { summary: goal.s, description: goal.d, end: { date: plus(now.f, 1) } };
          const got = await patch(ev.id, b);
          nowSeen[ev.id] = { k, ...snap(got || { ...ev, ...b }) };
        } else {
          nowSeen[ev.id] = { k, ...now };
        }
        continue;
      }
      // 해마다 일정이나 마감의 제목과 설명. 판을 따라 되돌린다
    }

    // 판에서 고쳤다. 캘린더를 판에 맞춘다
    if (canWrite()) {
      const b = bodyFor(ev, k, w);
      const got = await patch(ev.id, b);
      nowSeen[ev.id] = { k, ...snap(got || { ...ev, ...b }) };
      note.push(`판에서 고침 ${k}`);
    } else {
      nowSeen[ev.id] = last || { k, ...now };
    }
  }

  // 지난 회차에 보던 일정이 아예 안 보이면 지운 것으로 친다
  for (const [id, v] of Object.entries(seen)) {
    if (events.some((e) => e.id === id)) continue;
    const w = want.get(v.k);
    if (!w || here.has(v.k)) continue;
    if (w.kind === 'todo') { done[v.k] = { at: today }; note.push(`사라짐, 끝냄 ${v.k}`); }
    else hide[v.k] = w.from || '';
    here.add(v.k);
  }

  // 판에서 날짜가 바뀌면 숨김을 거둔다. 새 마감은 다시 보여야 한다
  for (const [k, at] of Object.entries(hide)) {
    const w = want.get(k);
    if (!w || (w.from || '') !== at) delete hide[k];
  }

  // 없는 일정을 만든다
  let left = 0;
  for (const [k, w] of want) {
    if (here.has(k) || hide[k] !== undefined || done[k]) continue;
    // 지난 마감과 지난 해마다 일정은 새로 만들지 않는다. 할 일은 늦었어도 만든다
    if (w.kind !== 'todo' && (w.to || '') < today) continue;
    if (!canWrite()) { left++; continue; }
    writes++;
    const made = await gc(env, tok, `/calendars/${cal}/events`,
      { method: 'POST', body: JSON.stringify(body(k, w, true)) });
    if (made?.id) nowSeen[made.id] = { k, ...snap(made) };
    note.push(`세움 ${k}`);
  }
  if (left) note.push(`다음 회차에 ${left}개 더`);

  // 장부에 적는다. 같은 시계에 도는 flush 가 데이터로 옮긴다
  for (const [key, rows] of [[DONE_KEY, done], [ADD_KEY, add], [EDIT_KEY, edit], [SEED_KEY, seed]] as const) {
    if (!Object.keys(rows).length) continue;
    const cur: Any = (await env.LEDGER.get(key, 'json')) ?? {};
    for (const [k, v] of Object.entries(rows)) cur[k] = v;
    await env.LEDGER.put(key, JSON.stringify(cur));
  }
  await env.LEDGER.put(SEEN_KEY, JSON.stringify(nowSeen));
  await env.LEDGER.put(HIDE_KEY, JSON.stringify(hide));
  await env.LEDGER.put(HEALTH_KEY, JSON.stringify({ at: Date.now(), ok: true, note: note.slice(0, 20) }));

  return note.length ? `캘린더 ${note.join(', ').slice(0, 300)}` : '캘린더 맞출 것이 없습니다';
}
