/**
 * 同期（/api/sync）の形と、コードの決まり。端末（store.ts）と Worker（syncApi.ts）で共有する。
 * 依存の無い純粋な TypeScript に保つこと。
 */
import type { HistoryEvent } from './record';

/** 1回に送る解答の上限。Worker の CPU 時間（無料は1リクエスト10ms）と、keepalive で送れる本文 64KB に収める */
export const PUSH_LIMIT = 100;
/** 1回に受け取る解答の上限 */
export const PULL_LIMIT = 500;
/** コードの数の上限。登録は誰でもできるので、D1 が際限なく増えないようにする */
export const MAX_CODES = 100;

/**
 * POST /api/sync。ヘッダー x-history-id（端末の ID）。
 *   after    : 受け取り済みの最後の seq（初めてなら 0）
 *   revision : 前回の応答の revision（初めてなら 0）
 */
export interface SyncRequest {
  after: number;
  revision: number;
  events: HistoryEvent[];
}

export interface SyncResponse {
  /** after より後の解答（自分が送ったものも含む） */
  events: HistoryEvent[];
  /** 次に送る after */
  next: number;
  /** 続きがある */
  more: boolean;
  /** 履歴をまとめている端末の数。増えるのは端末が加わったときだけ */
  revision: number;
  /** 端末が加わったので、events は最初から。受け取った分を作り直す */
  reset: boolean;
}

/** コードは英大文字・小文字・数字の4文字（大文字と小文字は区別する）。simple-eigo と同じ形で、コードはアプリごとに別 */
const CODE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** 作るコードには、見分けにくい文字（0 O o、1 l I）を使わない */
const NEW_CODE_ALPHABET = CODE_ALPHABET.replace(/[0Oo1lI]/g, '');
const CODE_LENGTH = 4;

export function createCode(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(CODE_LENGTH)), (v) => NEW_CODE_ALPHABET[v % NEW_CODE_ALPHABET.length]).join('');
}

/** 入力されたコードをそろえる。空白と区切りを除くだけ。形が違えば null */
export function normalizeCode(input: string): string | null {
  const compact = input.normalize('NFKC').replace(/[\s\-‐‑–—ー−]/g, '');
  return compact.length === CODE_LENGTH && [...compact].every((c) => CODE_ALPHABET.includes(c)) ? compact : null;
}
