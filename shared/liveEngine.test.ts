import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeEffectiveResponseTimeMs,
  computeLiveDistribution,
  createInitialLiveState,
  gradeLiveResponse,
  normalizeReadingTimeSeconds,
  recomputeLiveLeaderboard,
  resolveLiveQuestionPhase,
  toggleDisplayLeaderboardState,
  validateLiveSubmissionWindow,
} from './liveEngine';
import type { LiveResponseRecord, QuestionPublic, ScoringConfig } from './types';

const baseScoring: ScoringConfig = {
  defaultCorrectMarks: 10,
  defaultIncorrectMarks: 0,
  negativeMarkingEnabled: true,
  negativeMarkValue: 2,
  timeBonusEnabled: true,
  timeBonusFormula: 'LINEAR_DECAY',
  minScoreLimit: 0,
  maxScoreLimit: null,
};

test('validateLiveSubmissionWindow blocks unreleased, locked, paused, and expired submissions', () => {
  const waiting = createInitialLiveState('quiz_1', 30, false, 1000);
  assert.equal(
    validateLiveSubmissionWindow({ liveState: waiting, questionId: 'q1', now: 1500 }).allowed,
    false
  );

  const live = {
    ...waiting,
    status: 'LIVE' as const,
    stage: 'QUESTION_LIVE' as const,
    currentQuestionIndex: 0,
    currentQuestionId: 'q1',
    questionReleasedAt: 2000,
    questionDeadlineAt: 32000,
    timerStatus: 'RUNNING' as const,
  };

  // Correct active question within deadline
  assert.equal(
    validateLiveSubmissionWindow({ liveState: live, questionId: 'q1', now: 10000 }).allowed,
    true
  );

  // Unreleased future question rejected
  assert.equal(
    validateLiveSubmissionWindow({ liveState: live, questionId: 'q2', now: 10000 }).allowed,
    false
  );

  // Expired beyond grace window rejected and flagged for lock
  const expired = validateLiveSubmissionWindow({ liveState: live, questionId: 'q1', now: 35000 });
  assert.equal(expired.allowed, false);
  assert.equal(expired.shouldLockExpired, true);

  // Locked responses rejected
  const locked = { ...live, responsesLocked: true, stage: 'RESPONSES_LOCKED' as const };
  assert.equal(
    validateLiveSubmissionWindow({ liveState: locked, questionId: 'q1', now: 10000 }).allowed,
    false
  );
});

test('toggleDisplayLeaderboardState switches leaderboard without altering timer or active question', () => {
  const initial = {
    ...createInitialLiveState('quiz_1', 45, false, 1000),
    status: 'LIVE' as const,
    stage: 'QUESTION_LIVE' as const,
    currentQuestionIndex: 1,
    currentQuestionId: 'q2',
    questionReleasedAt: 5000,
    questionDeadlineAt: 50000,
    timerStatus: 'RUNNING' as const,
  };

  const shown = toggleDisplayLeaderboardState(initial, true, {
    participantCanViewLeaderboard: true,
    leaderboardVisibleLimit: 25,
    now: 12000,
  });

  assert.equal(shown.displayLeaderboard, true);
  assert.equal(shown.participantCanViewLeaderboard, true);
  assert.equal(shown.leaderboardVisibleLimit, 25);
  assert.equal(shown.currentQuestionId, 'q2');
  assert.equal(shown.questionDeadlineAt, 50000);
  assert.equal(shown.timerStatus, 'RUNNING');
  assert.equal(shown.responsesLocked, false);

  const hidden = toggleDisplayLeaderboardState(shown, false, { now: 15000 });
  assert.equal(hidden.displayLeaderboard, false);
  assert.equal(hidden.questionDeadlineAt, 50000);
  assert.equal(hidden.currentQuestionId, 'q2');
});

test('computeEffectiveResponseTimeMs excludes host-paused time and clamps to time limit', () => {
  const ms = computeEffectiveResponseTimeMs({
    releasedAt: 10_000,
    submittedAt: 25_000,
    timerTotalPausedMs: 5_000,
    timeLimitSeconds: 30,
  });
  assert.equal(ms, 10_000);

  const clamped = computeEffectiveResponseTimeMs({
    releasedAt: 10_000,
    submittedAt: 90_000,
    timerTotalPausedMs: 0,
    timeLimitSeconds: 30,
  });
  assert.equal(clamped, 30_000);
});

test('gradeLiveResponse applies time bonus formula and negative marking accurately', () => {
  const fastCorrect = gradeLiveResponse({
    selectedOptionIndex: 2,
    correctOptionIndex: 2,
    questionMarks: 10,
    timeLimitSeconds: 40,
    responseTimeMs: 10_000,
    scoring: baseScoring,
  });
  // 10 * (1 - 10/40) = 7.5
  assert.equal(fastCorrect.isCorrect, true);
  assert.equal(fastCorrect.awardedMarks, 7.5);

  const wrong = gradeLiveResponse({
    selectedOptionIndex: 0,
    correctOptionIndex: 2,
    questionMarks: 10,
    timeLimitSeconds: 40,
    responseTimeMs: 4_000,
    scoring: baseScoring,
  });
  assert.equal(wrong.isCorrect, false);
  assert.equal(wrong.awardedMarks, -2);
});

test('recomputeLiveLeaderboard ranks dynamically with tie-breakers, clamping, and idempotency', () => {
  const questions: QuestionPublic[] = [
    {
      id: 'q1',
      quizId: 'quiz_1',
      orderIndex: 0,
      stem: 'Q1',
      options: ['A', 'B', 'C', 'D'],
      marks: 10,
      timerSeconds: 30,
      createdBy: 'qm1',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 'q2',
      quizId: 'quiz_1',
      orderIndex: 1,
      stem: 'Q2',
      options: ['A', 'B', 'C', 'D'],
      marks: 10,
      timerSeconds: 30,
      createdBy: 'qm1',
      createdAt: 1,
      updatedAt: 1,
    },
  ];

  const responses: LiveResponseRecord[] = [
    {
      id: 'quiz_1_q1_u1',
      quizId: 'quiz_1',
      questionId: 'q1',
      sessionId: 's1',
      userId: 'u1',
      participantId: 'IMAMSN-2026-100001',
      participantName: 'Dr. Fast',
      college: 'AIIMS',
      batchYear: '2022',
      selectedOptionIndex: 1,
      releasedAt: 1000,
      submittedAt: 6000,
      responseTimeMs: 5000,
      isCorrect: true,
      awardedMarks: 8,
      maxMarks: 10,
    },
    // Duplicate response for u1/q1 should be ignored idempotently
    {
      id: 'quiz_1_q1_u1',
      quizId: 'quiz_1',
      questionId: 'q1',
      sessionId: 's1',
      userId: 'u1',
      participantId: 'IMAMSN-2026-100001',
      participantName: 'Dr. Fast',
      college: 'AIIMS',
      batchYear: '2022',
      selectedOptionIndex: 1,
      releasedAt: 1000,
      submittedAt: 7000,
      responseTimeMs: 6000,
      isCorrect: true,
      awardedMarks: 8,
      maxMarks: 10,
    },
    {
      id: 'quiz_1_q1_u2',
      quizId: 'quiz_1',
      questionId: 'q1',
      sessionId: 's2',
      userId: 'u2',
      participantId: 'IMAMSN-2026-100002',
      participantName: 'Dr. Slower',
      college: 'CMC',
      batchYear: '2023',
      selectedOptionIndex: 1,
      releasedAt: 1000,
      submittedAt: 11000,
      responseTimeMs: 10000,
      isCorrect: true,
      awardedMarks: 8,
      maxMarks: 10,
    },
    {
      id: 'quiz_1_q1_u3',
      quizId: 'quiz_1',
      questionId: 'q1',
      sessionId: 's3',
      userId: 'u3',
      participantId: 'IMAMSN-2026-100003',
      participantName: 'Dr. Wrong',
      college: 'KEM',
      batchYear: '2023',
      selectedOptionIndex: 0,
      releasedAt: 1000,
      submittedAt: 4000,
      responseTimeMs: 3000,
      isCorrect: false,
      awardedMarks: -2,
      maxMarks: 10,
    },
  ];

  const board = recomputeLiveLeaderboard({
    quizId: 'quiz_1',
    questions,
    responses,
    scoring: baseScoring,
    tieBreakers: ['TOTAL_RESPONSE_TIME_ASC', 'CORRECT_COUNT_DESC'],
    now: 20000,
  });

  assert.equal(board.length, 3);
  assert.equal(board[0].userId, 'u1');
  assert.equal(board[0].rank, 1);
  assert.equal(board[0].totalScore, 8);
  assert.equal(board[1].userId, 'u2');
  assert.equal(board[1].rank, 2);
  // Clamped to minScoreLimit = 0
  assert.equal(board[2].userId, 'u3');
  assert.equal(board[2].totalScore, 0);

  const dist = computeLiveDistribution(responses.slice(0, 1).concat(responses.slice(2)), 'q1', 4);
  assert.equal(dist.totalSubmitted, 3);
  assert.deepEqual(dist.optionCounts, [1, 2, 0, 0]);
  assert.deepEqual(dist.optionPercentages, [33, 67, 0, 0]);
});

test('recomputeLiveLeaderboard excludes disregarded questions and restores them losslessly', () => {
  const questions: QuestionPublic[] = [
    {
      id: 'q1',
      quizId: 'quiz_d',
      orderIndex: 0,
      stem: 'Active',
      options: ['A', 'B'],
      marks: 10,
      timerSeconds: 30,
      createdBy: 'qm1',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 'q2',
      quizId: 'quiz_d',
      orderIndex: 1,
      stem: 'Disregarded',
      options: ['A', 'B'],
      marks: 10,
      timerSeconds: 30,
      isDisregarded: true,
      createdBy: 'qm1',
      createdAt: 1,
      updatedAt: 2,
    },
  ];
  const responses: LiveResponseRecord[] = [
    {
      id: 'quiz_d_q1_u1',
      quizId: 'quiz_d',
      questionId: 'q1',
      sessionId: 's1',
      userId: 'u1',
      participantId: 'P1',
      participantName: 'Dr. One',
      college: 'AIIMS',
      batchYear: '2023',
      selectedOptionIndex: 0,
      releasedAt: 1000,
      submittedAt: 5000,
      responseTimeMs: 4000,
      isCorrect: true,
      awardedMarks: 10,
      maxMarks: 10,
    },
    {
      id: 'quiz_d_q2_u1',
      quizId: 'quiz_d',
      questionId: 'q2',
      sessionId: 's1',
      userId: 'u1',
      participantId: 'P1',
      participantName: 'Dr. One',
      college: 'AIIMS',
      batchYear: '2023',
      selectedOptionIndex: 1,
      releasedAt: 10_000,
      submittedAt: 15_000,
      responseTimeMs: 5000,
      isCorrect: false,
      awardedMarks: -2,
      maxMarks: 10,
    },
  ];

  const voidedBoard = recomputeLiveLeaderboard({
    quizId: 'quiz_d',
    questions,
    responses,
    scoring: baseScoring,
    tieBreakers: ['TOTAL_RESPONSE_TIME_ASC'],
    now: 20_000,
  });

  assert.equal(voidedBoard[0].maxPossibleScore, 10);
  assert.equal(voidedBoard[0].totalScore, 10);
  assert.equal(voidedBoard[0].incorrectCount, 0);
  assert.equal(voidedBoard[0].answeredCount, 1);
  assert.equal(voidedBoard[0].totalResponseTimeMs, 4000);

  const restoredBoard = recomputeLiveLeaderboard({
    quizId: 'quiz_d',
    questions: questions.map((q) => ({ ...q, isDisregarded: false })),
    responses,
    scoring: baseScoring,
    tieBreakers: ['TOTAL_RESPONSE_TIME_ASC'],
    now: 25_000,
  });

  assert.equal(restoredBoard[0].maxPossibleScore, 20);
  assert.equal(restoredBoard[0].totalScore, 8);
  assert.equal(restoredBoard[0].incorrectCount, 1);
  assert.equal(restoredBoard[0].answeredCount, 2);
});

test('normalizeReadingTimeSeconds allows only 0, 3, and 5 seconds and defaults invalid inputs to 0', () => {
  assert.equal(normalizeReadingTimeSeconds(0), 0);
  assert.equal(normalizeReadingTimeSeconds(3), 3);
  assert.equal(normalizeReadingTimeSeconds(5), 5);
  assert.equal(normalizeReadingTimeSeconds('3'), 3);
  assert.equal(normalizeReadingTimeSeconds('5'), 5);
  assert.equal(normalizeReadingTimeSeconds(undefined), 0);
  assert.equal(normalizeReadingTimeSeconds(null), 0);
  assert.equal(normalizeReadingTimeSeconds(10), 0);
  assert.equal(normalizeReadingTimeSeconds(-3), 0);
  assert.equal(normalizeReadingTimeSeconds('abc'), 0);
  assert.equal(normalizeReadingTimeSeconds(Number.NaN), 0);
});

test('resolveLiveQuestionPhase transitions accurately across Off, 3s, 5s, pause, delayed load, and lock', () => {
  const base = {
    ...createInitialLiveState('quiz_r', 30, false, 1_000),
    status: 'LIVE' as const,
    stage: 'QUESTION_LIVE' as const,
    currentQuestionIndex: 0,
    currentQuestionId: 'q1',
    timerStatus: 'RUNNING' as const,
  };

  // Off (0s): immediately answering
  const offState = {
    ...base,
    readingDurationSeconds: 0 as const,
    readingStartedAt: null,
    readingEndsAt: null,
    answeringStartedAt: 10_000,
    questionDeadlineAt: 40_000,
  };
  const offPhase = resolveLiveQuestionPhase(offState, 10_000);
  assert.equal(offPhase.phase, 'ANSWERING');
  assert.equal(offPhase.readingRemainingMs, 0);
  assert.equal(offPhase.answeringRemainingMs, 30_000);

  // 3s reading phase mid-way
  const read3 = {
    ...base,
    readingDurationSeconds: 3 as const,
    readingStartedAt: 10_000,
    readingEndsAt: 13_000,
    answeringStartedAt: 13_000,
    questionDeadlineAt: 43_000,
  };
  const midRead3 = resolveLiveQuestionPhase(read3, 11_200);
  assert.equal(midRead3.phase, 'READING');
  assert.equal(midRead3.readingRemainingMs, 1_800);
  assert.equal(midRead3.answeringRemainingMs, 30_000);

  // Exact boundary (now === readingEndsAt): transitions to full answering duration
  const boundary3 = resolveLiveQuestionPhase(read3, 13_000);
  assert.equal(boundary3.phase, 'ANSWERING');
  assert.equal(boundary3.readingRemainingMs, 0);
  assert.equal(boundary3.answeringRemainingMs, 30_000);

  // 5s delayed client load past reading phase: joins ANSWERING with reduced remaining time (no extra time)
  const read5 = {
    ...base,
    readingDurationSeconds: 5 as const,
    readingStartedAt: 10_000,
    readingEndsAt: 15_000,
    answeringStartedAt: 15_000,
    questionDeadlineAt: 45_000,
  };
  const delayed = resolveLiveQuestionPhase(read5, 22_000);
  assert.equal(delayed.phase, 'ANSWERING');
  assert.equal(delayed.readingRemainingMs, 0);
  assert.equal(delayed.answeringRemainingMs, 23_000);

  // Paused during reading: preserves reading remaining AND full answering duration
  const pausedRead = {
    ...read5,
    timerStatus: 'PAUSED' as const,
    pausedDuringReading: true,
    readingPausedRemainingMs: 2_600,
    timerPausedRemainingMs: 30_000,
    questionDeadlineAt: null,
  };
  const pausedReadPhase = resolveLiveQuestionPhase(pausedRead, 99_000);
  assert.equal(pausedReadPhase.phase, 'READING');
  assert.equal(pausedReadPhase.readingRemainingMs, 2_600);
  assert.equal(pausedReadPhase.answeringRemainingMs, 30_000);

  // Paused during answering: stays in ANSWERING with frozen remaining ms
  const pausedAns = {
    ...read5,
    timerStatus: 'PAUSED' as const,
    pausedDuringReading: false,
    readingPausedRemainingMs: null,
    timerPausedRemainingMs: 14_500,
    questionDeadlineAt: null,
  };
  const pausedAnsPhase = resolveLiveQuestionPhase(pausedAns, 99_000);
  assert.equal(pausedAnsPhase.phase, 'ANSWERING');
  assert.equal(pausedAnsPhase.readingRemainingMs, 0);
  assert.equal(pausedAnsPhase.answeringRemainingMs, 14_500);

  // Locked overrides reading/answering
  const lockedPhase = resolveLiveQuestionPhase({ ...read5, responsesLocked: true }, 11_000);
  assert.equal(lockedPhase.phase, 'LOCKED');
});

test('validateLiveSubmissionWindow blocks premature submissions during reading phase without locking', () => {
  const live = {
    ...createInitialLiveState('quiz_r', 30, false, 1_000),
    status: 'LIVE' as const,
    stage: 'QUESTION_LIVE' as const,
    currentQuestionIndex: 0,
    currentQuestionId: 'q1',
    questionReleasedAt: 10_000,
    readingDurationSeconds: 5 as const,
    readingStartedAt: 10_000,
    readingEndsAt: 15_000,
    answeringStartedAt: 15_000,
    questionDeadlineAt: 45_000,
    timerStatus: 'RUNNING' as const,
  };

  const duringReading = validateLiveSubmissionWindow({
    liveState: live,
    questionId: 'q1',
    now: 14_999,
  });
  assert.equal(duringReading.allowed, false);
  assert.equal(duringReading.isReadingPhase, true);
  assert.equal(duringReading.shouldLockExpired, undefined);

  const exactOpen = validateLiveSubmissionWindow({
    liveState: live,
    questionId: 'q1',
    now: 15_000,
  });
  assert.equal(exactOpen.allowed, true);

  const afterGrace = validateLiveSubmissionWindow({
    liveState: live,
    questionId: 'q1',
    now: 47_000,
  });
  assert.equal(afterGrace.allowed, false);
  assert.equal(afterGrace.shouldLockExpired, true);
});

test('computeEffectiveResponseTimeMs excludes reading phase and answering pauses', () => {
  // Question released at 10s, 5s reading ends at 15s, paused 4s during answering, submitted at 26s
  // Effective answering time = 26 - 15 - 4 = 7s (7000ms)
  const ms = computeEffectiveResponseTimeMs({
    releasedAt: 10_000,
    answeringStartedAt: 15_000,
    submittedAt: 26_000,
    timerTotalPausedMs: 4_000,
    timeLimitSeconds: 30,
  });
  assert.equal(ms, 7_000);
});


