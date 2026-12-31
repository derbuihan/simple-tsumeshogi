import { createCode, PUSH_LIMIT, type SyncRequest, type SyncResponse } from './protocol';
import { applyEvent, isValidEvent, type HistoryEvent, type Outcome, type Records } from './record';

const HISTORY_KEY = 'tsume.history.v2';
/** 更新前の版の保存先。未送信の解答を取り込むためだけに読む（古い版を開いたままのタブが書き続けることがある） */
const LEGACY_KEY = 'tsume.history.v1';
const SYNC_KEY = 'tsume.sync.v1';
const ID_KEY = 'tsume.historyId';
const API = `${import.meta.env.BASE_URL}api/sync`;

/** この数だけ解いたら送る。ほかに、アプリを開いたときと閉じるときに送る */
export const PUSH_EVERY = 10;
/** 作ったコードがほかの履歴と重なったときに、作り直す回数 */
const REGISTER_ATTEMPTS = 5;

/** ヘッダーの印。pending はこの端末に未送信の解答がある */
export type SyncState = 'synced' | 'syncing' | 'pending' | 'offline';

/** off は同期をやめた。full はコードの数が上限で、コードを作れない（この端末の履歴の保存は続ける） */
export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'full' | 'off';

export interface SyncSnapshot {
  status: SyncStatus;
  code: string | null;
  stopped: boolean;
  pending: number;
  lastSyncedAt: number | null;
}

interface HistoryState {
  /** サーバーから受け取った after までの解答の集計 */
  base: Records;
  after: number;
  revision: number;
  /** サーバーから戻ってきていない解答 */
  pending: HistoryEvent[];
  /** base を作り直している間、画面に出しておく集計（更新直後と、ほかの端末とまとめた直後） */
  shown?: Records;
}

interface SyncSetup {
  code?: string;
  /** 登録を試しているコード。応答が届かなくても、次は同じコードで送り直す */
  candidate?: string;
  stopped?: boolean;
  lastSyncedAt?: number;
}

interface LegacyCache {
  history: { version: 1; records: Records };
  pending: HistoryEvent[];
}

/**
 * この端末の履歴 ID（推測できないランダムな UUID）。サーバーの保存キーになる。
 * localStorage を消すと別の端末になる。localStorage が使えないときはページを開いている間だけ有効。
 */
let memoryId: string | null = null;
function historyId(): string {
  try {
    let id = localStorage.getItem(ID_KEY);
    if (!id) localStorage.setItem(ID_KEY, (id = crypto.randomUUID()));
    return id;
  } catch {
    return (memoryId ??= crypto.randomUUID());
  }
}

function parse<T>(raw: string | null): T | null {
  try {
    return JSON.parse(raw ?? 'null') as T | null;
  } catch {
    return null;
  }
}

/**
 * localStorage の1項目。タブが2つあっても上書きし合わないように、変えるときは毎回読み直してから書く。
 * 書けないとき（容量超過など）は、ページを開いている間はメモリの値を使う。
 */
class Cell<T> {
  private raw: string | null = null;
  private value: T | null = null;
  private memoryOnly = false;

  constructor(
    private readonly key: string,
    private readonly valid: (v: T) => boolean,
    private readonly initial: () => T,
  ) {}

  read(): T {
    if (!this.memoryOnly) {
      try {
        const raw = localStorage.getItem(this.key);
        if (raw !== null && raw !== this.raw) {
          const v = parse<T>(raw);
          if (v && this.valid(v)) [this.raw, this.value] = [raw, v];
        }
      } catch {
        /* 読めないときはメモリの値 */
      }
    }
    return (this.value ??= this.initial());
  }

  update(change: (value: T) => void): void {
    const value = this.read();
    change(value);
    try {
      const raw = JSON.stringify(value);
      localStorage.setItem(this.key, raw);
      this.raw = raw;
      this.memoryOnly = false;
    } catch {
      this.memoryOnly = true;
    }
  }
}

const readLegacy = (): LegacyCache | null => {
  try {
    const c = parse<LegacyCache>(localStorage.getItem(LEGACY_KEY));
    return c?.history?.version === 1 && Array.isArray(c.pending) ? c : null;
  } catch {
    return null;
  }
};

/** records に解答を足した新しい集計（records は変えない） */
function withEvents(records: Records, events: readonly HistoryEvent[]): Records {
  const next = { ...records };
  for (const ev of events) {
    const r = next[ev.problemId];
    if (r) next[ev.problemId] = { ...r };
    applyEvent(next, ev);
  }
  return next;
}

/** 画面に出す集計。作り直している間は shown、そうでなければ受け取った分＋未送信分 */
const viewOf = (s: HistoryState): Records => s.shown ?? withEvents(s.base, s.pending);

/** 初めての起動では、更新前の版が保存した集計（未送信分を含む）を、受け取り直すまで画面に出す */
function initialHistory(): HistoryState {
  const legacy = readLegacy();
  return {
    base: {},
    after: 0,
    revision: 0,
    pending: legacy?.pending.filter(isValidEvent) ?? [],
    ...(legacy ? { shown: legacy.history.records } : {}),
  };
}

/**
 * 解答履歴。localStorage に保存し、/api/sync（D1）と同期する（docs/sync.md）。
 * 解答は1問ごとには送らず、PUSH_EVERY 問たまったときと、アプリを開いたとき・閉じるときにまとめて送る。
 * 受け取るのは前回より後の解答だけで、端末で集計に足す。送れなかった解答は端末に残り、次の機会に送る。
 * 4文字のコードはアプリが自動で作る。ほかの端末のコードを入れると、履歴が1つにまとまる。
 */
export class HistoryStore {
  private readonly history = new Cell<HistoryState>(HISTORY_KEY, (s) => Array.isArray(s.pending) && !!s.base, initialHistory);
  private readonly setup = new Cell<SyncSetup>(SYNC_KEY, (s) => typeof s === 'object', () => ({}));
  private running: Promise<void> | null = null;
  private again = false;
  /** 前に送り始めてから解いた数 */
  private unsent = 0;
  private status: SyncStatus;
  private synced = false;
  private cachedSnapshot = '';
  private readonly listeners = new Set<() => void>();
  onChange: (() => void) | null = null;

  constructor() {
    // 更新前の版の集計を、古いタブが書き換える前に取り込んでおく
    this.history.update(() => undefined);
    this.status = this.setup.read().stopped ? 'off' : 'idle';
  }

  get records(): Records {
    return viewOf(this.history.read());
  }

  get syncState(): SyncState {
    if (this.status === 'offline') return 'offline';
    if (this.status === 'syncing') return 'syncing';
    return this.synced && !this.history.read().pending.length ? 'synced' : 'pending';
  }

  get snapshot(): SyncSnapshot {
    const setup = this.setup.read();
    return {
      status: this.status,
      code: setup.code ?? null,
      stopped: !!setup.stopped,
      pending: this.history.read().pending.length,
      lastSyncedAt: setup.lastSyncedAt ?? null,
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 挑戦の結果を記録する */
  record(problemId: string, outcome: Outcome, moves?: number): void {
    const ev: HistoryEvent = { id: crypto.randomUUID(), problemId, outcome, moves, at: Date.now() };
    this.history.update((s) => {
      s.pending.push(ev);
      if (s.shown) s.shown = withEvents(s.shown, [ev]);
    });
    this.changed();
    const { code, stopped } = this.setup.read();
    if (stopped) return;
    this.unsent++;
    // 最初の1問では、コードを作るためにすぐ送る。作れなかったあとは、ほかと同じ数だけたまってから
    if ((!code && this.status === 'idle') || this.unsent >= PUSH_EVERY) void this.sync();
  }

  /** アプリが閉じる・隠れるときに呼ぶ。未送信があれば送る（keepalive でページが閉じても届く） */
  flush(): void {
    if (this.history.read().pending.length && (!this.running || this.unsent > 0)) void this.sync();
  }

  /** 送信と受信。すでに動いていれば、終わってからもう一度だけ動かす */
  sync(): Promise<void> {
    this.unsent = 0;
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        try {
          await this.run();
        } catch (e) {
          console.warn('履歴を同期できませんでした', e);
          this.setStatus('offline');
        }
      } while (this.again);
    })().finally(() => (this.running = null));
    return this.running;
  }

  /** ほかの端末のコードを入れて、履歴を1つにまとめる */
  async join(code: string): Promise<'ok' | 'invalidCode' | 'offline'> {
    await this.running;
    const res = await this.post('/join', { code });
    if (res?.status === 404) return 'invalidCode';
    if (!res?.ok) return 'offline';
    this.setup.update((s) => {
      s.code = code;
      delete s.candidate;
      delete s.stopped;
    });
    this.setStatus('idle');
    await this.sync();
    return 'ok';
  }

  /** 同期をやめる。解答は端末に残り、再開するまでサーバーとやりとりしない */
  leave(): void {
    this.setup.update((s) => (s.stopped = true));
    this.setStatus('off');
  }

  async resume(): Promise<void> {
    this.setup.update((s) => delete s.stopped);
    this.setStatus('idle');
    await this.sync();
  }

  private async run(): Promise<void> {
    if (this.setup.read().stopped) return this.setStatus('off');
    this.absorbLegacy();
    // コードがあれば待たずに送り始める（閉じるときに、イベントの中で fetch が始まるように）
    const full = !this.setup.read().code && !(await this.register());
    this.setStatus('syncing');
    /** 今回サーバーに届いた解答 */
    const sent = new Set<string>();
    for (;;) {
      if (this.setup.read().stopped) return this.setStatus('off');
      const { after, revision, pending } = this.history.read();
      const request: SyncRequest = { after, revision, events: pending.filter((e) => !sent.has(e.id)).slice(0, PUSH_LIMIT) };
      const response = await this.exchange(request);
      if (!response) return this.setStatus('offline');
      for (const e of request.events) sent.add(e.id);
      let applied = false;
      this.history.update((s) => {
        // 別のタブが先に進めていたら、受け取った分は足さず（二重に数えない）、進んだ所から取り直す
        if (s.after !== after || s.revision !== revision) return;
        applied = true;
        if (response.reset) {
          s.shown ??= viewOf(s);
          s.base = {};
        }
        s.base = withEvents(s.base, response.events);
        s.after = response.next;
        s.revision = response.revision;
        const received = new Set(response.events.map((e) => e.id));
        s.pending = s.pending.filter((e) => !received.has(e.id));
      });
      if (applied && !response.more && this.history.read().pending.every((e) => sent.has(e.id))) break;
    }
    // 最後まで受け取ったので、送った解答は全部 base に入っている
    this.history.update((s) => {
      s.pending = s.pending.filter((e) => !sent.has(e.id));
      delete s.shown;
    });
    this.dropLegacy(sent);
    this.synced = true;
    this.setup.update((s) => (s.lastSyncedAt = Date.now()));
    this.setStatus(this.setup.read().stopped ? 'off' : full ? 'full' : 'idle');
  }

  /**
   * コードが無ければ作って登録する。開いただけ（解答が無い）では登録しない。
   * コードの数が上限のときは false（この端末の履歴の保存は続ける）。つながらないときは次の機会に試す
   */
  private async register(): Promise<boolean> {
    if (!Object.keys(this.records).length && !this.history.read().pending.length) return true;
    this.setup.update((s) => (s.candidate ??= createCode()));
    for (let attempt = 0; attempt < REGISTER_ATTEMPTS; attempt++) {
      const code = this.setup.read().candidate;
      if (!code) return true;
      const res = await this.post('/code', { code });
      if (res?.status === 409) {
        this.setup.update((s) => (s.candidate = createCode()));
        continue;
      }
      if (res?.status === 403) return false;
      if (res?.ok) {
        this.setup.update((s) => {
          s.code ??= code;
          delete s.candidate;
        });
        this.changed();
      }
      break;
    }
    return true;
  }

  /** 更新前の版の未送信分を取り込む。同じ ID はサーバーが無視するので、重ねて送っても二重にならない */
  private absorbLegacy(): void {
    const legacy = readLegacy();
    if (!legacy?.pending.length) return;
    this.history.update((s) => {
      const known = new Set(s.pending.map((e) => e.id));
      const added = legacy.pending.filter((e) => isValidEvent(e) && !known.has(e.id));
      s.pending.push(...added);
      if (s.shown) s.shown = withEvents(s.shown, added);
    });
  }

  private dropLegacy(sent: ReadonlySet<string>): void {
    const legacy = readLegacy();
    if (!legacy?.pending.some((e) => sent.has(e.id))) return;
    legacy.pending = legacy.pending.filter((e) => !sent.has(e.id));
    try {
      localStorage.setItem(LEGACY_KEY, JSON.stringify(legacy));
    } catch {
      /* 残っても、次の同期でもう一度送るだけ */
    }
  }

  /** つながらなければ null */
  private async post(path: string, body: unknown): Promise<Response | null> {
    try {
      return await fetch(`${API}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-history-id': historyId() },
        body: JSON.stringify(body),
        keepalive: true,
      });
    } catch {
      return null;
    }
  }

  /** 上限（429、503）やオフラインのときは null。解答は端末に残り、次の機会に送る */
  private async exchange(request: SyncRequest): Promise<SyncResponse | null> {
    const res = await this.post('', request);
    if (!res?.ok) return null;
    try {
      const body = (await res.json()) as SyncResponse;
      return Array.isArray(body.events) ? body : null;
    } catch {
      return null;
    }
  }

  private setStatus(status: SyncStatus): void {
    this.status = status;
    this.changed();
  }

  /** 画面に出すものが変わっていたら知らせる */
  private changed(): void {
    const next = JSON.stringify([this.syncState, this.snapshot, this.history.read().after]);
    if (next === this.cachedSnapshot) return;
    this.cachedSnapshot = next;
    this.onChange?.();
    for (const listener of this.listeners) listener();
  }
}
