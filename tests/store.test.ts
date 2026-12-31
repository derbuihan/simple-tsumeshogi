import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleHistory } from '../src/history/api';
import { MAX_CODES } from '../src/history/protocol';
import { HistoryStore, PUSH_EVERY } from '../src/history/store';
import { handleCode, handleJoin, handleSync } from '../src/history/syncApi';
import { memoryD1 } from './d1';

// HistoryStore はブラウザ向けなので、localStorage・fetch を差し替えて動かす。storage を入れ替えると別の端末になる
let storage = new Map<string, string>();
let full = false;
vi.stubGlobal('localStorage', {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (full) throw new Error('quota');
    storage.set(k, v);
  },
});

let db = memoryD1();
/** サーバーの状態。数字はその HTTP ステータスで断る */
let server: 'ok' | 'offline' | number = 'ok';
let requests: string[] = [];
const handlers = { '/api/sync': handleSync, '/api/sync/code': handleCode, '/api/sync/join': handleJoin, '/api/history': handleHistory };
vi.stubGlobal('fetch', async (url: keyof typeof handlers, init?: RequestInit) => {
  requests.push(url);
  if (server === 'offline') throw new TypeError('offline');
  if (server !== 'ok') return new Response('{}', { status: server });
  return handlers[url](new Request(`http://x${url}`, init), db.db);
});

beforeEach(() => {
  storage = new Map();
  full = false;
  db = memoryD1();
  server = 'ok';
  requests = [];
});

const problem = (n: number) => `mate3/000/${n}`;
const solve = (s: HistoryStore, from: number, to = from + 1) => {
  for (let i = from; i < to; i++) s.record(problem(i), 'shortest', 3);
};
const tried = (s: HistoryStore) => Object.keys(s.records).map((k) => Number(k.split('/')[2])).sort((a, b) => a - b);
const attempts = (s: HistoryStore) => Object.values(s.records).reduce((n, r) => n + r.attempts, 0);

/** コードのある端末を作り、リクエストの記録を消す */
async function started() {
  const s = new HistoryStore();
  solve(s, 0);
  await s.sync();
  requests = [];
  return s;
}

describe('送る時機', () => {
  it('開いただけではコードを作らない', async () => {
    const s = new HistoryStore();
    await s.sync();
    expect(requests).toEqual(['/api/sync']);
    expect(s.snapshot.code).toBeNull();
  });

  it('最初の1問でコードを作り、そのあとは10問たまるまで送らない', async () => {
    const s = new HistoryStore();
    solve(s, 0);
    await s.sync();
    expect(s.snapshot.code).toMatch(/^[0-9A-Za-z]{4}$/);
    expect(db.count()).toBe(1);
    requests = [];
    solve(s, 1, PUSH_EVERY);
    expect(requests).toEqual([]);
    expect(s.syncState).toBe('pending');
    solve(s, PUSH_EVERY);
    expect(requests).toEqual(['/api/sync']);
    await s.sync();
    expect(db.count()).toBe(PUSH_EVERY + 1);
    expect(s.syncState).toBe('synced');
    expect(attempts(s)).toBe(PUSH_EVERY + 1);
  });

  it('閉じるときは、未送信があればすぐ送り、無ければ送らない', async () => {
    const s = await started();
    s.flush();
    expect(requests).toEqual([]);
    solve(s, 1);
    s.flush();
    expect(requests).toEqual(['/api/sync']);
    await s.sync();
    expect(db.count()).toBe(2);
  });
});

describe('送れないとき', () => {
  it.each(['offline', 429, 503] as const)('%s では端末に残し、次の機会に送る', async (state) => {
    const s = await started();
    server = state;
    solve(s, 1, 4);
    await s.sync();
    expect([s.syncState, s.snapshot.pending, db.count()]).toEqual(['offline', 3, 1]);
    // 開き直しても残っている
    const reopened = new HistoryStore();
    expect(tried(reopened)).toEqual([0, 1, 2, 3]);
    server = 'ok';
    await reopened.sync();
    expect([reopened.syncState, reopened.snapshot.pending, db.count()]).toEqual(['synced', 0, 4]);
    expect(attempts(reopened)).toBe(4);
  });

  it('送れない間は、1問ごとに試し直さない', async () => {
    server = 'offline';
    const s = new HistoryStore();
    solve(s, 0);
    await s.sync();
    requests = [];
    solve(s, 1, PUSH_EVERY);
    expect(requests).toEqual([]);
  });

  it('コードの数が上限でも、この端末の履歴は保存する', async () => {
    for (let i = 0; i < MAX_CODES; i++) db.sqlite.exec(`INSERT INTO history_codes VALUES ('h${i}', 'g${i}')`);
    const s = new HistoryStore();
    solve(s, 0);
    await s.sync();
    expect([s.snapshot.status, s.snapshot.code, s.snapshot.pending, db.count()]).toEqual(['full', null, 0, 1]);
  });

  it('localStorage に書けなくても、開いている間は送れる', async () => {
    const s = await started();
    full = true;
    solve(s, 1, 3);
    expect(tried(s)).toEqual([0, 1, 2]);
    await s.sync();
    expect(db.count()).toBe(3);
  });

  it('長くたまった未送信は分けて全部送る', async () => {
    server = 'offline';
    const s = new HistoryStore();
    solve(s, 0, 620);
    await s.sync();
    server = 'ok';
    await s.sync();
    expect([db.count(), s.snapshot.pending, attempts(s)]).toEqual([620, 0, 620]);
  });
});

describe('受け取りと、まとめ', () => {
  it('2台の履歴が1つになり、その後は増えた分だけ受け取る', async () => {
    const phoneStorage = (storage = new Map());
    const phone = new HistoryStore();
    solve(phone, 0, 3);
    await phone.sync();
    const code = phone.snapshot.code!;

    storage = new Map();
    const pc = new HistoryStore();
    solve(pc, 3, 5);
    await pc.sync();
    expect(await pc.join(code)).toBe('ok');
    expect(tried(pc)).toEqual([0, 1, 2, 3, 4]);
    expect(pc.snapshot.code).toBe(code);
    solve(pc, 5);
    await pc.sync();

    storage = phoneStorage;
    await phone.sync();
    expect(tried(phone)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(attempts(phone)).toBe(6);
    const after = () => JSON.parse(storage.get('tsume.history.v2')!) as { after: number; shown?: unknown };
    expect(after()).toMatchObject({ after: 6 });
    expect(after().shown).toBeUndefined();
    await phone.sync();
    expect(attempts(phone)).toBe(6);
  });

  it('知らないコードや、オフラインでは何も変えない', async () => {
    const s = await started();
    const code = s.snapshot.code;
    expect(await s.join(code === 'zzzz' ? 'yyyy' : 'zzzz')).toBe('invalidCode');
    server = 'offline';
    expect(await s.join('aaaa')).toBe('offline');
    expect(s.snapshot.code).toBe(code);
  });

  it('やめている間は何も送らず、再開するとたまった分を送る', async () => {
    const s = await started();
    s.leave();
    solve(s, 1, PUSH_EVERY + 2);
    s.flush();
    await s.sync();
    expect(requests).toEqual([]);
    expect(new HistoryStore().snapshot).toMatchObject({ status: 'off', stopped: true });
    await s.resume();
    expect([db.count(), s.snapshot.status]).toEqual([PUSH_EVERY + 2, 'idle']);
  });

  it('タブが2つあっても、未送信の解答は消えず、二重に数えない', async () => {
    const a = await started();
    const b = new HistoryStore();
    server = 'offline';
    solve(a, 1);
    solve(b, 2);
    expect(tried(a)).toEqual([0, 1, 2]);
    server = 'ok';
    await Promise.all([a.sync(), b.sync()]);
    expect([db.count(), attempts(a), attempts(b)]).toEqual([3, 3, 3]);
  });
});

describe('更新前の版からの移行', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const old = (id: string, n: number) => ({ id, problemId: problem(n), outcome: 'shortest', moves: 3, at: n + 1 });
  const record = { attempts: 1, clears: 1, shortest: 1, clearsAfterViewing: 0, fails: 0, giveups: 0, lastAt: 1, lastOutcome: 'shortest' };
  const legacy = () => JSON.parse(storage.get('tsume.history.v1')!) as { pending: { id: string }[] };

  /** サーバーに 0、端末の未送信に 1 がある、更新前の版の状態 */
  async function upgraded() {
    await handleHistory(new Request('http://x/api/history', { method: 'POST', headers: { 'x-history-id': ID }, body: JSON.stringify({ events: [old('a', 0)] }) }), db.db);
    storage.set('tsume.historyId', ID);
    storage.set(
      'tsume.history.v1',
      JSON.stringify({ history: { version: 1, records: { [problem(0)]: record, [problem(1)]: record }, recentEventIds: [] }, pending: [old('b', 1)] }),
    );
  }

  it('受け取り直すまでは前の集計を出し、サーバーの成績と未送信の解答を引き継ぐ', async () => {
    await upgraded();
    server = 'offline';
    const s = new HistoryStore();
    expect(tried(s)).toEqual([0, 1]);
    solve(s, 2);
    await s.sync();
    expect(tried(s)).toEqual([0, 1, 2]);
    server = 'ok';
    await s.sync();
    expect([db.count(), tried(s), attempts(s)]).toEqual([3, [0, 1, 2], 3]);
    expect(s.snapshot.code).not.toBeNull();
    expect(legacy().pending).toEqual([]);
  });

  it('開いたままの古い版が後から書いた未送信分も取り込む', async () => {
    await upgraded();
    const s = new HistoryStore();
    await s.sync();
    // 古いタブが、送れなかった解答を v1 に書く
    storage.set('tsume.history.v1', JSON.stringify({ history: { version: 1, records: {}, recentEventIds: [] }, pending: [old('b', 1), old('c', 2)] }));
    await s.sync();
    expect([db.count(), attempts(s)]).toEqual([3, 3]);
  });

  it('送れなかったら、古い版の保存は消さない', async () => {
    await upgraded();
    server = 503;
    await new HistoryStore().sync();
    expect(legacy().pending.map((e) => e.id)).toEqual(['b']);
  });
});
