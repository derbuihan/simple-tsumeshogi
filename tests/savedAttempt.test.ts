import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseProblemLine } from '../src/game/problem';
import { clearAttempt, readAttempt, writeAttempt, type SavedAttempt } from '../src/game/savedAttempt';
import { clearUpcoming, readUpcoming, saveUpcoming } from '../src/problems/upcoming';

const KEY = 'tsume.attempt.v1';
const problem = parseProblemLine('mate3/001/0',
  '6g2/4p1s2/2+Ppgp1+L1/7+R1/PG6p/LpPP5/1G2P1S1P/1K3Sk2/1N2S4 b Brb3n2l7p 165 moves 2d2h 3h4i B*3h');
const initial: SavedAttempt = {
  attemptId: 'first',
  problem,
  viewedAnswer: false,
  progress: { moves: [], missedAt: null, graceLeft: 0 },
};
const progressed: SavedAttempt = {
  ...initial,
  notice: '出題のお知らせ',
  viewedAnswer: true,
  progress: { moves: ['2d2h', '3h4i'], missedAt: 1, graceLeft: 2 },
};

describe('解きかけの問題の保存', () => {
  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('初期局面から保存し、着手・解答閲覧・猶予を含む続きも繰り返し読める', () => {
    expect(readAttempt()).toBeNull();
    writeAttempt(initial);
    expect(readAttempt()).toEqual(initial);

    writeAttempt(progressed, initial.attemptId);
    expect(readAttempt()).toEqual(progressed);
    expect(readAttempt()).toEqual(progressed);
  });

  it('古い挑戦から新しい保存を上書きも削除もできない', () => {
    writeAttempt(initial);
    const newer = { ...progressed, attemptId: 'second' };
    writeAttempt(newer, initial.attemptId);
    writeAttempt(initial, initial.attemptId);
    clearAttempt(initial.attemptId);
    expect(readAttempt()).toEqual(newer);

    clearAttempt(newer.attemptId);
    writeAttempt(newer, newer.attemptId);
    expect(readAttempt()).toBeNull();
  });

  it.each([
    { moves: ['2d2h'], missedAt: null, graceLeft: 0 },
    { moves: ['2d2h', '3h4i+?'], missedAt: null, graceLeft: 0 },
    { moves: ['9a9b', '3h4i'], missedAt: null, graceLeft: 0 },
    { moves: ['2d2h', '3h4i'], missedAt: 2, graceLeft: 2 },
    { moves: ['2d2h', '3h4i'], missedAt: 1, graceLeft: 0 },
    { moves: [], missedAt: null, graceLeft: 2 },
  ])('続行できない保存の形式を読み込まない (%j)', (progress) => {
    writeAttempt({ ...initial, progress });
    expect(readAttempt()).toBeNull();
  });

  it('保存が壊れていても先読みしていた別の問題を使える', () => {
    saveUpcoming({ problem });
    const other = { ...problem, id: 'mate3/001/1' };
    writeAttempt({ ...initial, problem: other });
    clearUpcoming(other.id);
    expect(readUpcoming([3])?.problem).toEqual(problem);

    localStorage.setItem(KEY, '{');
    expect(readAttempt()).toBeNull();
    clearUpcoming(problem.id);
    expect(readUpcoming([3])).toBeNull();
  });

  it('保存が使えなくても読み書きや終了で止まらない', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('localStorage denied'); },
      setItem: () => { throw new Error('localStorage denied'); },
    });
    expect(readAttempt()).toBeNull();
    expect(() => writeAttempt(initial)).not.toThrow();
    expect(() => clearAttempt(initial.attemptId)).not.toThrow();
  });
});
