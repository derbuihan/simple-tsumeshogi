/**
 * 同期の API。Worker（worker/index.ts）から呼ばれる。どれも POST で、ヘッダー x-history-id（端末の ID）が要る。
 *
 *   /api/sync       { after, revision, events } → 解答を追記し、after より後の解答を返す（protocol.ts）
 *   /api/sync/code  { code }                    → この端末の履歴にコードを付ける
 *   /api/sync/join  { code }                    → この端末の履歴を、コードの履歴にまとめる
 *
 * 解答は history_events に端末ごとに入る（古い版の POST /api/history と同じ）。どの端末の解答をまとめるかは
 * history_members が持つので、まとめても history_events の行は書き換えない。
 * 📝 D1 の読み取り枠は走査した行数で数える。起動のたびに全履歴を読まないように、seq より後だけを取り出す。
 */
import { historyId, json, type D1Like } from './api';
import { MAX_CODES, normalizeCode, PULL_LIMIT, PUSH_LIMIT, type SyncResponse } from './protocol';
import { isValidEvent, type HistoryEvent, type Outcome } from './record';

/** 100 件のイベントでも約 15KB */
const MAX_SYNC_BODY = 32 * 1024;
const MAX_CODE_BODY = 1024;

/** この端末（?1）と同じグループの端末。グループが無ければ自分だけ */
const MEMBERS_SQL = `
SELECT ?1 UNION SELECT device_id FROM history_members
 WHERE group_id = (SELECT group_id FROM history_members WHERE device_id = ?1)`;

interface EventRow {
  seq: number;
  id: string;
  problemId: string;
  outcome: Outcome;
  moves: number | null;
  at: number;
}

export async function handleSync(request: Request, db: D1Like): Promise<Response> {
  const input = await read(request, MAX_SYNC_BODY);
  if (input instanceof Response) return input;
  const { deviceId, body } = input;
  const { after, revision, events } = body;
  if (!isCount(after) || !isCount(revision) || !Array.isArray(events) || events.length > PUSH_LIMIT) {
    return json({ error: 'invalid request' }, 400);
  }

  return guard(async () => {
    const [{ n }] = await all<{ n: number }>(db, `SELECT COUNT(*) AS n FROM (${MEMBERS_SQL})`, deviceId);
    const reset = revision !== n;
    const from = reset ? 0 : after;
    const valid = events.filter(isValidEvent);
    if (valid.length) {
      // 1文にまとめる（無料プランは1リクエストのクエリ数に上限がある）。再送された解答は無視される
      await db.batch([
        db
          .prepare(
            `INSERT OR IGNORE INTO history_events (device_id, id, problem_id, outcome, moves, at)
             SELECT ?1, value ->> 'id', value ->> 'problemId', value ->> 'outcome', value ->> 'moves', value ->> 'at' FROM json_each(?2)`,
          )
          .bind(deviceId, JSON.stringify(valid)),
      ]);
    }
    // 1件多く取って、続きがあるかを調べる
    const rows = await all<EventRow>(
      db,
      `SELECT seq, id, problem_id AS problemId, outcome, moves, at FROM history_events
        WHERE device_id IN (${MEMBERS_SQL}) AND seq > ?2 ORDER BY seq LIMIT ?3`,
      deviceId,
      from,
      PULL_LIMIT + 1,
    );
    const page = rows.slice(0, PULL_LIMIT);
    const response: SyncResponse = {
      events: page.map(({ seq: _, moves, ...e }) => ({ ...e, ...(moves === null ? {} : { moves }) }) as HistoryEvent),
      next: page.at(-1)?.seq ?? from,
      more: rows.length > PULL_LIMIT,
      revision: n,
      reset,
    };
    return json(response);
  });
}

/**
 * アプリが作ったコードを、この端末の履歴に付ける。ほかの履歴が使っていれば 409（アプリが作り直す）、上限なら 403。
 * 応答が届かなかった端末が同じコードで送り直したときは 200
 */
export async function handleCode(request: Request, db: D1Like): Promise<Response> {
  const input = await readCode(request);
  if (input instanceof Response) return input;
  const { deviceId, hash: hashed } = input;

  return guard(async () => {
    const hash = await hashed;
    const owner = await codeGroup(db, hash);
    const mine = await deviceGroup(db, deviceId);
    if (owner !== undefined) return owner === mine ? json({ ok: true }) : json({ error: 'taken' }, 409);
    const [{ n }] = await all<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM history_codes');
    if (n >= MAX_CODES) return json({ error: 'full' }, 403);

    const group = mine ?? deviceId;
    await db.batch([
      db.prepare('INSERT OR IGNORE INTO history_codes (code_hash, group_id) VALUES (?1, ?2)').bind(hash, group),
      // 同時に同じコードを登録されて負けたときは、相手のグループに入らないようにする
      db
        .prepare(
          'INSERT OR IGNORE INTO history_members (device_id, group_id) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM history_codes WHERE code_hash = ?3 AND group_id = ?2)',
        )
        .bind(deviceId, group, hash),
    ]);
    return (await codeGroup(db, hash)) === group ? json({ ok: true }) : json({ error: 'taken' }, 409);
  });
}

/**
 * この端末の履歴を、コードの履歴にまとめる。この端末のグループにいた端末とコードは、すべてコードのグループに移る
 * （どのコードも使い続けられる）。元に戻す API は無い
 */
export async function handleJoin(request: Request, db: D1Like): Promise<Response> {
  const input = await readCode(request);
  if (input instanceof Response) return input;
  const { deviceId, hash: hashed } = input;

  return guard(async () => {
    const target = await codeGroup(db, await hashed);
    if (target === undefined) return json({ error: 'unknown code' }, 404);
    const mine = await deviceGroup(db, deviceId);
    if (mine === undefined) {
      await db.batch([db.prepare('INSERT OR IGNORE INTO history_members (device_id, group_id) VALUES (?1, ?2)').bind(deviceId, target)]);
    } else if (mine !== target) {
      await db.batch([
        db.prepare('UPDATE history_codes SET group_id = ?1 WHERE group_id = ?2').bind(target, mine),
        db.prepare('UPDATE history_members SET group_id = ?1 WHERE group_id = ?2').bind(target, mine),
      ]);
    }
    return json({ ok: true });
  });
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

async function all<T>(db: D1Like, sql: string, ...values: unknown[]): Promise<T[]> {
  return (await db.prepare(sql).bind(...values).all<T>()).results;
}

const codeGroup = async (db: D1Like, hash: string) =>
  (await all<{ g: string }>(db, 'SELECT group_id AS g FROM history_codes WHERE code_hash = ?1', hash))[0]?.g;

const deviceGroup = async (db: D1Like, deviceId: string) =>
  (await all<{ g: string }>(db, 'SELECT group_id AS g FROM history_members WHERE device_id = ?1', deviceId))[0]?.g;

/** D1 の1日の無料枠を使い切ったときもここに来る。解答は端末に残っているので、アプリは後で送り直す */
async function guard(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (e) {
    console.error('履歴を同期できませんでした', e);
    return json({ error: 'unavailable' }, 503);
  }
}

/** 端末の ID と JSON の本文を読む。合わなければ、返す応答 */
async function read(request: Request, maxLength: number): Promise<{ deviceId: string; body: Record<string, unknown> } | Response> {
  if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  const deviceId = historyId(request);
  if (!deviceId) return json({ error: 'invalid history id' }, 400);
  if (Number(request.headers.get('content-length') ?? 0) > maxLength) return json({ error: 'too large' }, 413);
  try {
    const text = await request.text();
    if (text.length > maxLength) return json({ error: 'too large' }, 413);
    const body = JSON.parse(text) as unknown;
    if (!body || typeof body !== 'object') return json({ error: 'invalid request' }, 400);
    return { deviceId, body: body as Record<string, unknown> };
  } catch {
    return json({ error: 'invalid json' }, 400);
  }
}

/** 本文の { code } を読み、ハッシュにする（コードは総当たりを許しているので、salt や遅いハッシュは使わない） */
async function readCode(request: Request): Promise<{ deviceId: string; hash: Promise<string> } | Response> {
  const input = await read(request, MAX_CODE_BODY);
  if (input instanceof Response) return input;
  const code = typeof input.body.code === 'string' ? normalizeCode(input.body.code) : null;
  if (!code) return json({ error: 'invalid code' }, 400);
  const hash = crypto.subtle
    .digest('SHA-256', new TextEncoder().encode(code))
    .then((d) => Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join(''));
  return { deviceId: input.deviceId, hash };
}
