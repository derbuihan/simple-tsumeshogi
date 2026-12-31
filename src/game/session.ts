import type { EngineLike, EnginePosition, MateSolverLike, MateVerdict } from '../engine/types';
import { isMatedScore, type Score } from '../engine/usi';
import { applyMove } from '../shogi/move';
import { parseSfen, positionKey } from '../shogi/sfen';
import type { Position } from '../shogi/types';
import type { Problem } from './problem';

/**
 * 玉方の探索時間（攻方が指した後の、問題の残り手数ごと）。詰み専用エンジンの判定も、この時間で打ち切る。
 * 詰みがあればエンジンはたいてい見つけた時点で返すが、無ければ時間いっぱい考える。
 * その差で正誤が分からないよう、画面側は応手を見せるまでの時間をこの値にそろえる。
 */
export function defenderMovetimeMs(remainingPlies: number): number {
  // 正誤は詰み専用エンジンで判定し、結論が出なかったときだけ mini の探索結果（score mate）を使う。
  // 計測（PC の Node、mini）: 詰みが見つかるまでの最大は残り4手まで約50ms、6手で約300ms。
  // 残り8・10手はこの時間では見落としがある（4スレッドで残り10手の約1割。docs/engine-tuning.md）。
  // スマホは数倍遅いので、その分を見込む。時間内に見落としても、たいてい猶予に入り次の手で取り消される
  if (remainingPlies <= 4) return 300;
  if (remainingPlies <= 6) return 500;
  if (remainingPlies <= 8) return 1000;
  return 1500;
}

/**
 * 攻方の手の後の局面で、玉方の応手ごとに詰むかを詰み専用エンジンで調べる。
 * 詰まない応手が見つかっても、mini の最善手が詰まない応手かを知るため最後まで調べる。
 * budgetMs を使い切ったら、残りの応手は unknown。
 */
export async function judgeReplies(
  solver: MateSolverLike,
  pos: EnginePosition,
  replies: readonly string[],
  budgetMs: number,
): Promise<Map<string, MateVerdict>> {
  const deadline = performance.now() + budgetMs;
  const verdicts = new Map<string, MateVerdict>();
  for (const reply of replies) {
    const left = deadline - performance.now();
    const verdict = left > 0 ? await solver.solve({ sfen: pos.sfen, moves: [...pos.moves, reply] }, left) : 'unknown';
    verdicts.set(reply, verdict);
  }
  return verdicts;
}

/** 詰みを逃した後に続けさせる最大の手数（攻方の手） */
export const MAX_GRACE = 2;

/** 攻方の優勢（玉方から見た評価値の符号を反転したもの）がこれ未満なら、明らかに逃したとしてすぐ不正解にする */
const CLEAR_MISS_CP = 300;

/**
 * 詰みを逃した直後に、あと何手続けさせるか（0〜MAX_GRACE）。
 * 攻方がまだ大きく優勢（＝惜しい逃し方）なほど長く続けさせ、どこで間違えたかを分かりにくくする。
 * @param score 攻方の手の後の玉方の探索結果（玉方から見た値）
 * @param random 0以上1未満の乱数
 */
export function graceMoves(score: Score | null, random: number): number {
  if (score?.kind !== 'cp') return 0;
  const advantage = -score.value;
  if (advantage < CLEAR_MISS_CP) return 0;
  const weights = advantage < 1000 ? [0.6, 0.3, 0.1] : advantage < 2000 ? [0.3, 0.4, 0.3] : [0.1, 0.3, 0.6];
  let acc = 0;
  for (let n = 0; n < weights.length; n++) {
    acc += weights[n];
    if (random < acc) return Math.min(n, MAX_GRACE);
  }
  return MAX_GRACE;
}

/** 詰まない応手が複数あるとき、各応手の後の局面を探索する時間（ms）と、調べる応手の最大数 */
const ESCAPE_EVAL_MS = 80;
const ESCAPE_EVAL_MAX = 4;

/** 攻方の手番の局面の探索結果を、攻方から見た比べやすい数値にする（大きいほど攻方に有利）。結果なしは 0 */
function attackerValue(score: Score | null): number {
  if (!score) return 0;
  if (score.kind === 'cp') return score.value;
  const n = Math.abs(score.value);
  return score.sign === '+' ? 100000 - n : -100000 + n;
}

export type FailureReason =
  /** 玉方の探索で詰みが見つからない（通常評価値・時間切れ） */
  | 'no-mate'
  /** 攻方に王手が無い */
  | 'no-checks'
  /** 連続王手の千日手（攻方の反則） */
  | 'repetition'
  /** 玉方が入玉宣言勝ちなど、詰み以外で終局 */
  | 'defender-win';

export type SessionState =
  | { kind: 'attacker-turn'; checks: string[] }
  | { kind: 'thinking' }
  | { kind: 'success'; moves: number }
  /** missedAt: 詰みを逃した攻方の手（1始まりの手数）。詰みを逃したのでなければ undefined */
  | { kind: 'failure'; reason: FailureReason; missedAt?: number };

/** 玉方の応手まで終わり、攻方の手番に戻った時点の進行状況 */
export interface SessionProgress {
  moves: readonly string[];
  missedAt: number | null;
  graceLeft: number;
}

export interface SessionOptions {
  /** 詰み専用エンジン。無ければ mini の探索結果だけで判定する */
  mateSolver?: MateSolverLike;
  /** 残り手数ごとの玉方の探索時間 */
  movetimeMs?: (remainingPlies: number) => number;
  /** 0以上1未満の乱数（テスト用に差し替える） */
  random?: () => number;
  progress?: SessionProgress;
}

/**
 * 1回の挑戦（問題の初期局面から詰む・詰みを逃すまで）。
 *
 * 判定ルール:
 *   - 攻方は王手しか指せない（checks の中から選ぶ）
 *   - 攻方の手の後、玉方に合法手が無ければ成功（遠回りでも成功）
 *   - 詰みが続くか: 詰み専用エンジンで玉方の応手ごとに調べる（手数の上限なし。遠回りの詰みも詰み）。
 *     すべての応手で詰めば続行、1つでも詰まなければ詰みを逃した。
 *     結論が出なかったとき（時間切れ・メモリ不足）と、詰み専用エンジンが無いときは、
 *     玉方の探索（mini）が「詰まされる」(score mate -N) かで決める
 *   - 玉方の応手は mini の最善手。ただし詰みを逃したときは、詰まないと分かった応手から選ぶ
 *     （mini の最善手がそうでなければ、各応手を短く探索して攻方の評価が最も低い手）
 *   - 詰みを逃しても、すぐには不正解にせず、mini の評価値に応じて
 *     0〜2手は玉方が応じて続ける（猶予）。猶予を使い切ったら不正解。
 *     不正解にする手でも、玉方が先に応じてから不正解を返す（moves の最後は玉方の手）
 *   - 猶予中に本当に詰ませれば成功。猶予中に再び詰みが見つかれば（探索の見落としだった）猶予を取り消して続行
 *   - 同一局面が4回現れたら連続王手の千日手として不正解
 */
export class Session {
  readonly moves: string[] = [];
  position: Position;
  state: SessionState = { kind: 'thinking' };
  private readonly seen = new Map<string, number>();
  private readonly movetimeMs: (remainingPlies: number) => number;
  private readonly random: () => number;
  private readonly mateSolver: MateSolverLike | undefined;
  /** 詰みを逃した手（1始まり）。逃していなければ null */
  private missedAt: number | null = null;
  /** 詰みを逃した後に、あと何手続けさせるか */
  private graceLeft = 0;

  constructor(
    readonly problem: Problem,
    private readonly engine: EngineLike,
    options: SessionOptions = {},
  ) {
    this.movetimeMs = options.movetimeMs ?? defenderMovetimeMs;
    this.random = options.random ?? Math.random;
    this.mateSolver = options.mateSolver;
    this.position = parseSfen(problem.sfen);
    this.remember();
    if (options.progress) {
      for (const move of options.progress.moves) this.push(move);
      this.missedAt = options.progress.missedAt;
      this.graceLeft = options.progress.graceLeft;
    }
  }

  get progress(): SessionProgress {
    return { moves: this.moves.slice(), missedAt: this.missedAt, graceLeft: this.graceLeft };
  }

  get enginePosition() {
    return { sfen: this.problem.sfen, moves: this.moves.slice() };
  }

  /** 次の攻方の手に対して玉方が考える時間。手数だけで決まるので、正誤によらない */
  get nextMovetimeMs(): number {
    return this.movetimeMs(this.problem.length - this.moves.length - 1);
  }

  /** 初期局面または再開する局面の王手を取得して攻方の手番にする */
  async start(): Promise<SessionState> {
    return this.toAttackerTurn();
  }

  /**
   * 攻方の手を指す。玉方の応手まで進めて新しい状態を返す。
   * @param onDefenderMove 玉方が指した直後に呼ばれる（盤面更新用）
   */
  async playAttacker(move: string, onDefenderMove?: (move: string) => void): Promise<SessionState> {
    if (this.state.kind !== 'attacker-turn') throw new Error(`not attacker turn: ${this.state.kind}`);
    if (!this.state.checks.includes(move)) throw new Error(`not a checking move: ${move}`);
    const movetime = this.nextMovetimeMs;
    this.state = { kind: 'thinking' };
    this.push(move);

    if (this.isRepetition()) return this.fail('repetition');

    const legal = await this.engine.legalMoves(this.enginePosition);
    if (legal.length === 0) return (this.state = { kind: 'success', moves: this.moves.length });

    const pos = this.enginePosition;
    const [result, verdicts] = await Promise.all([
      this.engine.think(pos, movetime),
      this.mateSolver ? judgeReplies(this.mateSolver, pos, legal, movetime) : null,
    ]);
    const escapes = verdicts ? legal.filter((m) => verdicts.get(m) === 'nomate') : [];
    const decided = verdicts && (escapes.length > 0 || legal.every((m) => verdicts.get(m) === 'mate'));
    // 不正解にする場合も、玉方が先に応じる（どの手で逃したか、応手を見て納得できるように）
    let failNow = false;
    if (decided ? escapes.length === 0 : isMatedScore(result.score)) {
      // 猶予中に詰みが見つかったなら、前の判定は探索の見落としだった
      this.missedAt = null;
      this.graceLeft = 0;
    } else if (this.missedAt === null) {
      this.missedAt = this.moves.length;
      this.graceLeft = graceMoves(result.score, this.random());
      failNow = this.graceLeft === 0;
    } else {
      this.graceLeft--;
      const clearMiss = result.score?.kind !== 'cp' || -result.score.value < CLEAR_MISS_CP;
      failNow = this.graceLeft <= 0 || clearMiss;
    }

    let reply = result.bestmove;
    if (reply === 'win') return this.fail('defender-win');
    // 詰みを読んでいても resign を返すことがある（ResignValue 等）。その場合は合法手から1つ選ぶ。
    // 詰みを逃したなら、詰まないと分かった応手で応じる（mini は王手以外の手を含む詰みを読むことがある）
    if (escapes.length && !escapes.includes(reply)) reply = await this.bestEscape(pos, escapes);
    if (!legal.includes(reply)) reply = legal[0];
    this.push(reply);
    onDefenderMove?.(reply);

    if (failNow) return this.fail('no-mate');
    if (this.isRepetition()) return this.fail('repetition');
    return this.toAttackerTurn();
  }

  /**
   * 詰まない応手（escapes）のうち、攻方の評価が最も低くなる手（＝玉方にとっての最善）を選ぶ。
   * 各応手の後の局面を短く探索して比べる。応手が1つなら探索しない。探索に失敗したら先頭の手。
   */
  private async bestEscape(pos: EnginePosition, escapes: readonly string[]): Promise<string> {
    if (escapes.length === 1) return escapes[0];
    let best = escapes[0];
    let bestValue = Infinity;
    try {
      for (const escape of escapes.slice(0, ESCAPE_EVAL_MAX)) {
        const r = await this.engine.think({ sfen: pos.sfen, moves: [...pos.moves, escape] }, ESCAPE_EVAL_MS);
        const value = attackerValue(r.score);
        if (value < bestValue) {
          best = escape;
          bestValue = value;
        }
      }
    } catch {
      return escapes[0];
    }
    return best;
  }

  private async toAttackerTurn(): Promise<SessionState> {
    const checks = await this.engine.checks(this.enginePosition);
    if (checks.length === 0) return this.fail('no-checks');
    return (this.state = { kind: 'attacker-turn', checks });
  }

  /** 不正解にする。詰みを逃した後なら、理由は「詰みを逃した」にする（本当の原因はそこなので） */
  private fail(reason: FailureReason): SessionState {
    if (this.missedAt !== null) return (this.state = { kind: 'failure', reason: 'no-mate', missedAt: this.missedAt });
    return (this.state = { kind: 'failure', reason });
  }

  private push(move: string): void {
    this.moves.push(move);
    this.position = applyMove(this.position, move);
    this.remember();
  }

  private remember(): void {
    const key = positionKey(this.position);
    this.seen.set(key, (this.seen.get(key) ?? 0) + 1);
  }

  private isRepetition(): boolean {
    return (this.seen.get(positionKey(this.position)) ?? 0) >= 4;
  }
}
