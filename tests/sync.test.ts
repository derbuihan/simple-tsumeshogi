import { describe, expect, it } from 'vitest';
import { handleHistory } from '../src/history/api';
import { createCode, MAX_CODES, normalizeCode, PULL_LIMIT, PUSH_LIMIT, type SyncResponse } from '../src/history/protocol';
import type { HistoryEvent } from '../src/history/record';
import { handleCode, handleJoin, handleSync } from '../src/history/syncApi';
import { memoryD1 } from './d1';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PHONE = uuid(1);
const PC = uuid(2);
const TABLET = uuid(3);

type Handler = typeof handleSync;
const call = (handler: Handler, db: Parameters<Handler>[1], id: string, body: unknown) =>
  handler(
    new Request('http://x/api/sync', { method: 'POST', headers: { 'x-history-id': id }, body: typeof body === 'string' ? body : JSON.stringify(body) }),
    db,
  );
const event = (id: string, at = 1): HistoryEvent => ({ id, problemId: 'mate3/000/1', outcome: 'shortest', moves: 3, at });
const events = (n: number, prefix = 'e') => Array.from({ length: n }, (_, i) => event(`${prefix}${i}`));

function server() {
  const d1 = memoryD1();
  const sync = async (id: string, after = 0, revision = 1, list: HistoryEvent[] = []) =>
    (await (await call(handleSync, d1.db, id, { after, revision, events: list })).json()) as SyncResponse;
  const code = async (id: string, value: string) => (await call(handleCode, d1.db, id, { code: value })).status;
  const join = async (id: string, value: string) => (await call(handleJoin, d1.db, id, { code: value })).status;
  /** この端末が受け取れる解答の ID（最初から読む） */
  const seen = async (id: string) => (await sync(id, 0, 0)).events.map((e) => e.id).sort();
  const rows = (sql: string) => d1.sqlite.prepare(sql).all();
  return { ...d1, sync, code, join, seen, rows };
}

describe('コード', () => {
  it('4文字で、大文字と小文字を区別し、見分けにくい文字は作らない', () => {
    expect(createCode()).toMatch(/^[0-9A-Za-z]{4}$/);
    expect(Array.from({ length: 500 }, createCode).join('')).not.toMatch(/[0Oo1lI]/);
    expect(normalizeCode(' aB-1o ')).toBe('aB1o');
    expect(normalizeCode('a_b1')).toBeNull();
    expect(normalizeCode('aB1')).toBeNull();
    expect(normalizeCode('aB1o2')).toBeNull();
  });
});

describe('POST /api/sync', () => {
  it('after より後だけを返し、再送は二重にならない', async () => {
    const s = server();
    const first = await s.sync(PHONE, 0, 1, events(3));
    expect(first).toMatchObject({ next: 3, more: false, revision: 1, reset: false });
    expect(first.events).toEqual(events(3));
    expect((await s.sync(PHONE, 3)).events).toEqual([]);
    const again = await s.sync(PHONE, 3, 1, [...events(3), event('new')]);
    expect(again.events.map((e) => e.id)).toEqual(['new']);
    expect(s.count()).toBe(4);
  });

  it('古い版が /api/history に送った解答も受け取れる', async () => {
    const s = server();
    await handleHistory(
      new Request('http://x/api/history', { method: 'POST', headers: { 'x-history-id': PHONE }, body: JSON.stringify({ events: [event('old')] }) }),
      s.db,
    );
    expect(await s.seen(PHONE)).toEqual(['old']);
  });

  it('ほかの端末の解答は、まとめるまで見えない', async () => {
    const s = server();
    await s.sync(PHONE, 0, 1, events(2));
    expect(await s.seen(PC)).toEqual([]);
  });

  it('長い履歴は分けて返す', async () => {
    const s = server();
    for (let i = 0; i < 6; i++) await s.sync(PHONE, 0, 1, events(PUSH_LIMIT, `p${i}-`));
    const first = await s.sync(PHONE);
    expect([first.events.length, first.more]).toEqual([PULL_LIMIT, true]);
    const rest = await s.sync(PHONE, first.next);
    expect([rest.events.length, rest.more]).toEqual([100, false]);
  });

  it('形の合わない解答は捨て、不正なリクエストは書き込まない', async () => {
    const s = server();
    await s.sync(PHONE, 0, 1, [event('ok'), { ...event('bad'), problemId: '../x' }]);
    expect(s.count()).toBe(1);
    const status = async (body: unknown, id = PHONE) => (await call(handleSync, s.db, id, body)).status;
    expect(await status('not json')).toBe(400);
    expect(await status('null')).toBe(400);
    expect(await status({ after: -1, revision: 0, events: [] })).toBe(400);
    expect(await status({ after: 0, revision: 0, events: events(PUSH_LIMIT + 1, 'x') })).toBe(400);
    expect(await status({ after: 0, revision: 0, events: [] }, 'default')).toBe(400);
    expect(await status('x'.repeat(64 * 1024))).toBe(413);
    expect((await handleSync(new Request('http://x/api/sync'), s.db)).status).toBe(405);
    expect(s.count()).toBe(1);
  });

  it('D1 が失敗したら 503', async () => {
    const broken = { prepare: () => { throw new Error('D1_ERROR: daily limit'); }, batch: async () => [] };
    expect((await call(handleSync, broken, PHONE, { after: 0, revision: 0, events: [] })).status).toBe(503);
    expect((await call(handleCode, broken, PHONE, { code: 'aaaa' })).status).toBe(503);
    expect((await call(handleJoin, broken, PHONE, { code: 'aaaa' })).status).toBe(503);
  });
});

describe('コードを付ける・まとめる', () => {
  it('同じ端末の送り直しは通し、ほかが使っているコードは 409', async () => {
    const s = server();
    expect(await s.code(PHONE, 'aB2x')).toBe(200);
    expect(await s.code(PHONE, 'aB2x')).toBe(200);
    expect(await s.code(PC, 'aB2x')).toBe(409);
    expect(await s.code(PC, 'toolong')).toBe(400);
    expect(s.rows('SELECT * FROM history_members')).toHaveLength(1);
    // コードそのものは保存しない
    expect(JSON.stringify(s.rows('SELECT * FROM history_codes'))).not.toContain('aB2x');
  });

  it('コードの数が上限なら 403', async () => {
    const s = server();
    for (let i = 0; i < MAX_CODES; i++) await s.code(uuid(100 + i), `n${String(i).padStart(3, '0')}`);
    expect(await s.code(PHONE, 'zzzz')).toBe(403);
    expect(await s.code(uuid(100), 'n000')).toBe(200);
  });

  it('コードを入れると両方の履歴がまとまり、先に進んでいた端末も受け取り直す', async () => {
    const s = server();
    // PC の解答の seq は、PHONE の受け取り位置より前になる
    await s.sync(PC, 0, 1, events(2, 'pc'));
    const phone = await s.sync(PHONE, 0, 1, events(2, 'ph'));
    await s.code(PHONE, 'aaaa');
    await s.code(PC, 'bbbb');
    expect(await s.join(PC, 'aaaa')).toBe(200);
    const after = await s.sync(PHONE, phone.next, phone.revision);
    expect(after).toMatchObject({ reset: true, revision: 2 });
    expect(after.events.map((e) => e.id).sort()).toEqual(['pc0', 'pc1', 'ph0', 'ph1']);
    // 次からは差分だけ
    expect(await s.sync(PHONE, after.next, after.revision)).toMatchObject({ reset: false, events: [] });
    expect(s.count()).toBe(4);
  });

  it('グループごとまとまり、どのコードも使い続けられる', async () => {
    const s = server();
    await s.sync(PHONE, 0, 1, [event('ph')]);
    await s.sync(PC, 0, 1, [event('pc')]);
    await s.sync(TABLET, 0, 1, [event('tab')]);
    await s.code(PHONE, 'aaaa');
    await s.code(PC, 'bbbb');
    await s.join(TABLET, 'bbbb');
    await s.join(PC, 'aaaa');
    for (const id of [PHONE, PC, TABLET]) expect(await s.seen(id)).toEqual(['pc', 'ph', 'tab']);
    // まとまる前のコードでも、同じ履歴に入る
    expect(await s.join(uuid(9), 'bbbb')).toBe(200);
    expect(await s.seen(uuid(9))).toEqual(['pc', 'ph', 'tab']);
  });

  it('知らないコードは 404 で、何も変えない', async () => {
    const s = server();
    await s.code(PHONE, 'aaaa');
    expect(await s.join(PC, 'AAAA')).toBe(404);
    expect(s.rows('SELECT * FROM history_members')).toHaveLength(1);
  });
});
