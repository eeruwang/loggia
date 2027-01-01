#!/usr/bin/env python3
"""widget-feed.py — 아이폰 위젯 「로지아 할 일」이 그릴 목록(data.json)을 만든다.

위젯은 판을 직접 읽지 못한다. 판은 암호로 잠겨 있고 위젯은 열쇠를 가질 수 없다.
그래서 위젯의 아티팩트에 올려 둔 data.json 을 그린다. 이 도구는 그 파일을 판에서
뽑아 낸다. 올리는 일은 세션이 한다(스킬의 「위젯」 절).

  python3 tools/widget-feed.py loggia-data.json [지금-위젯의-data.json] > data.json

고르는 법
  · 날짜가 있는 할 일은 모두. 다만 시작일과 끝날이 다른 것(숙박, 체류 같은 기간)은
    일이 아니라 일정이므로 뺀다. 위젯에서 「완료」를 잘못 누르면 캘린더 일정까지 지워진다.
  · 날짜가 없는 할 일은 그 항목의 맨 앞 할 일일 때만, 「진행 중」과 「대기」 칸의
    항목과 마감이 120일 안에 있는 항목에서.
  · 위젯은 30개까지만 읽는다. 날짜 있는 것을 이른 순서로 먼저 채운다.

짧은 이름
  위젯의 한 줄에는 열네 글자쯤 들어간다. 지금 위젯의 data.json 을 둘째 인자로 주면
  같은 할 일의 짧은 이름("task")과 항목 이름("track")을 그대로 이어 쓴다.
  새 할 일은 글이 열네 글자 안이면 그대로 쓰고, 길면 "task" 를 비워 두고 표준오류로
  알려 준다. 빈 것은 위젯이 그리지 않으므로, 세션이 data.json 에서 채워야 보인다.
  긴 글은 "full" 에 마흔네 글자까지만 두고 온전한 글은 "memo" 앞에 붙인다.

표시(id)는 워커의 ticks.ts 와 같은 셈이다. 손으로 고치지 않는다.
"""
import hashlib
import json
import sys
from datetime import date, datetime, timedelta, timezone

CAP = 30          # 위젯의 load() 가 읽는 개수
UNDATED = 8       # 날짜 없는 할 일에 내주는 자리
SHORT = 14        # 위젯 한 줄에 들어가는 글자 수
FULL = 44         # 펼친 화면의 두 줄
MEMO = 240
NEAR = 120        # 마감이 이 날수 안이면 날짜 없는 첫 할 일도 싣는다


def sha(t):
    return hashlib.sha1(t.encode('utf-8')).hexdigest()


def mark(item, text):
    """ticks.ts 의 markOf 와 같다."""
    return sha(f'{item}.{sha(text)[:8]}')[:16]


def steps_of(it):
    st = it.get('steps') or ([it['next']] if it.get('next') else [])
    return [{'t': x} if isinstance(x, str) else dict(x) for x in st]


def day(s):
    try:
        return date.fromisoformat(str(s)[:10]) if s and len(str(s)) >= 10 else None
    except ValueError:
        return None


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    d = json.load(open(sys.argv[1], encoding='utf-8'))
    old = {}
    if len(sys.argv) > 2:
        try:
            for p in json.load(open(sys.argv[2], encoding='utf-8')).get('tasks') or []:
                if p.get('id'):
                    old[p['id']] = p
        except (OSError, ValueError):
            print('지금 위젯의 data.json 을 읽지 못했습니다. 짧은 이름을 새로 지어야 합니다.', file=sys.stderr)
    track_of = {}
    for p in old.values():
        if p.get('item') and p.get('track'):
            track_of.setdefault(p['item'], p['track'])

    today = datetime.now(timezone(timedelta(hours=9))).date()
    dated, undated = [], []
    for s in d.get('sections') or []:
        for it in s.get('items') or []:
            dl = day((it.get('dates') or {}).get('deadline'))
            near = s.get('id') in ('now', 'waiting') or (dl and 0 <= (dl - today).days <= NEAR)
            for n, x in enumerate(steps_of(it)):
                t = (x.get('t') or '').strip()
                if not t:
                    continue
                due, frm = day(x.get('due')), day(x.get('from'))
                if due and frm and frm < due:
                    continue                      # 기간. 일이 아니라 일정
                if due:
                    dated.append((due, it, x, t))
                elif n == 0 and near:
                    undated.append((it, x, t))    # 그 항목에서 지금 할 일
    dated.sort(key=lambda r: r[0])
    undated = undated[:UNDATED]
    rows = [(it, x, t) for _, it, x, t in dated[:CAP - len(undated)]] + undated

    tasks, need = [], []
    for it, x, t in rows:
        i = mark(str(it['id']), t)
        title = str(it.get('title') or it['id'])[:60]
        memo = ' '.join(str(x.get('memo') or '').split())
        was = old.get(i) or {}
        task = was.get('task') or (t if len(t) <= SHORT else '')
        if len(t) > FULL:
            full = was.get('full') if was.get('full') and len(was['full']) <= FULL else ''
            memo = (t + ('. ' + memo if memo else ''))
        else:
            full = t
        if not task:
            need.append((i, t))
        tasks.append({'id': i, 'task': task,
                      'track': was.get('track') or track_of.get(title) or str(it.get('short') or title)[:12],
                      'due': str(x.get('due') or ''), 'full': full, 'memo': memo[:MEMO], 'item': title})

    out = {'at': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'), 'tasks': tasks}
    sys.stdout.write(json.dumps(out, ensure_ascii=False, indent=0) + '\n')
    gone = [p for i, p in old.items() if i not in {x['id'] for x in tasks}]
    print(f'할 일 {len(tasks)}개 (날짜 있는 것 {len(rows) - len(undated)}개). '
          f'전 목록에서 빠진 것 {len(gone)}개.', file=sys.stderr)
    for p in gone:
        print(f'  빠짐  {p.get("task") or p.get("full")}', file=sys.stderr)
    if need:
        print(f'짧은 이름({SHORT}글자 안)이 필요한 할 일 {len(need)}개. data.json 의 "task" 를 채워 주세요.', file=sys.stderr)
        for i, t in need:
            print(f'  {i}  {t}', file=sys.stderr)


if __name__ == '__main__':
    main()
