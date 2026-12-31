import { applyMoves, isUsiMove } from '../shogi/move';
import { parseSfen } from '../shogi/sfen';
import { formatProblemLine, parseProblemLine, type Problem } from './problem';
import { MAX_GRACE, type SessionProgress } from './session';

const KEY = 'tsume.attempt.v1';

export interface SavedAttempt {
  attemptId: string;
  problem: Problem;
  notice?: string;
  viewedAnswer: boolean;
  progress: SessionProgress;
}

interface StoredAttempt extends Omit<SavedAttempt, 'problem'> {
  id: string;
  line: string;
}

/** 進行中の1問を読む。次の問題と違い、出題設定が変わっても再開する */
export function readAttempt(): SavedAttempt | null {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<StoredAttempt> | null;
    if (!stored || typeof stored.attemptId !== 'string' || !stored.attemptId ||
        typeof stored.id !== 'string' || !/^mate(?:3|5|7|9|11)\/\d{3}\/\d+$/.test(stored.id) ||
        typeof stored.line !== 'string' || typeof stored.viewedAnswer !== 'boolean' || !stored.progress) return null;

    const { moves, missedAt, graceLeft } = stored.progress;
    if (!Array.isArray(moves) || moves.length % 2 !== 0 || !moves.every(isUsiMove)) return null;
    if (missedAt === null) {
      if (graceLeft !== 0) return null;
    } else if (!Number.isInteger(missedAt) || missedAt < 1 || missedAt >= moves.length || missedAt % 2 !== 1 ||
               !Number.isInteger(graceLeft) || graceLeft < 1 || graceLeft > MAX_GRACE) return null;

    const problem = parseProblemLine(stored.id, stored.line);
    if (!problem.solution.every(isUsiMove)) return null;
    applyMoves(parseSfen(problem.sfen), moves);
    return {
      attemptId: stored.attemptId,
      problem,
      notice: typeof stored.notice === 'string' ? stored.notice : undefined,
      viewedAnswer: stored.viewedAnswer,
      progress: { moves, missedAt, graceLeft },
    };
  } catch {
    return null;
  }
}

function storedAttemptId(): string | undefined {
  const stored = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<StoredAttempt> | null;
  return stored?.attemptId;
}

/** expectedId を指定したときは、別の挑戦が保存されていたら上書きしない */
export function writeAttempt({ problem, ...attempt }: SavedAttempt, expectedId?: string): void {
  try {
    if (expectedId !== undefined && storedAttemptId() !== expectedId) return;
    const stored: StoredAttempt = { ...attempt, id: problem.id, line: formatProblemLine(problem) };
    localStorage.setItem(KEY, JSON.stringify(stored));
  } catch {
    /* 保存できなくても、この画面での挑戦は続けられる */
  }
}

export function clearAttempt(attemptId: string): void {
  try {
    if (storedAttemptId() === attemptId) localStorage.removeItem(KEY);
  } catch {
    /* 保存を使えない場合も結果画面には進む */
  }
}
