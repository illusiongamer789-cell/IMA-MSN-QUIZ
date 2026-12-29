// ============================================================================
// HOST-CONTROLLED LIVE QUIZ ENGINE & DYNAMIC LEADERBOARD PURE LOGIC
// Server-authoritative state transitions, response timing, distribution, and
// deterministic backend leaderboard ranking with tie-breakers.
// ============================================================================

import { scoreSingleResponse } from './scoring';
import type {
  IntegrityRiskLevel,
  LiveDistributionSummary,
  LiveLeaderboardEntry,
  LiveQuizSessionState,
  LiveResponseRecord,
  QuestionPublic,
  ReadingTimeSeconds,
  ScoringConfig,
  TieBreakerCriterion,
} from './types';

export const READING_TIME_OPTIONS: ReadonlyArray<{ value: ReadingTimeSeconds; label: string }> = [
  { value: 0, label: 'Off (answer immediately)' },
  { value: 3, label: '3 seconds' },
  { value: 5, label: '5 seconds' },
];

export function normalizeReadingTimeSeconds(value: unknown): ReadingTimeSeconds {
  const num = Number(value);
  if (num === 3) return 3;
  if (num === 5) return 5;
  return 0;
}

export type LiveQuestionPhase = 'IDLE' | 'READING' | 'ANSWERING' | 'LOCKED';

export interface ResolvedLiveQuestionPhase {
  phase: LiveQuestionPhase;
  readingDurationSeconds: ReadingTimeSeconds;
  readingRemainingMs: number;
  answeringRemainingMs: number;
}

/**
 * Derives the current question phase strictly from server-authoritative
 * timestamps so transitions from Reading -> Answering happen smoothly with zero
 * extra database writes and zero client-clock drift exploitation.
 */
export function resolveLiveQuestionPhase(
  liveState: Pick<
    LiveQuizSessionState,
    | 'stage'
    | 'timerStatus'
    | 'responsesLocked'
    | 'questionTimeLimitSeconds'
    | 'questionDeadlineAt'
    | 'timerPausedRemainingMs'
    | 'readingDurationSeconds'
    | 'readingEndsAt'
    | 'pausedDuringReading'
    | 'readingPausedRemainingMs'
  >,
  now: number
): ResolvedLiveQuestionPhase {
  const readingDurationSeconds = normalizeReadingTimeSeconds(liveState.readingDurationSeconds);
  const fullAnsweringMs = Math.max(1000, Math.floor(liveState.questionTimeLimitSeconds || 45) * 1000);

  if (liveState.responsesLocked || liveState.stage !== 'QUESTION_LIVE') {
    return {
      phase: 'LOCKED',
      readingDurationSeconds,
      readingRemainingMs: 0,
      answeringRemainingMs: 0,
    };
  }

  if (liveState.timerStatus === 'PAUSED') {
    if (liveState.pausedDuringReading && typeof liveState.readingPausedRemainingMs === 'number') {
      return {
        phase: 'READING',
        readingDurationSeconds,
        readingRemainingMs: Math.max(0, liveState.readingPausedRemainingMs),
        answeringRemainingMs: Math.max(0, liveState.timerPausedRemainingMs ?? fullAnsweringMs),
      };
    }
    return {
      phase: 'ANSWERING',
      readingDurationSeconds,
      readingRemainingMs: 0,
      answeringRemainingMs: Math.max(0, liveState.timerPausedRemainingMs ?? 0),
    };
  }

  if (liveState.timerStatus === 'RUNNING') {
    if (typeof liveState.readingEndsAt === 'number' && now < liveState.readingEndsAt) {
      return {
        phase: 'READING',
        readingDurationSeconds,
        readingRemainingMs: Math.max(0, liveState.readingEndsAt - now),
        answeringRemainingMs: fullAnsweringMs,
      };
    }
    if (typeof liveState.questionDeadlineAt === 'number') {
      return {
        phase: 'ANSWERING',
        readingDurationSeconds,
        readingRemainingMs: 0,
        answeringRemainingMs: Math.max(0, liveState.questionDeadlineAt - now),
      };
    }
  }

  if (liveState.timerStatus === 'IDLE') {
    return {
      phase: 'IDLE',
      readingDurationSeconds,
      readingRemainingMs: readingDurationSeconds * 1000,
      answeringRemainingMs: fullAnsweringMs,
    };
  }

  return {
    phase: 'LOCKED',
    readingDurationSeconds,
    readingRemainingMs: 0,
    answeringRemainingMs: 0,
  };
}

function roundScore(val: number): number {
  return Math.round(val * 100) / 100;
}

export function createInitialLiveState(
  quizId: string,
  defaultQuestionTimerSeconds: number,
  participantCanViewLeaderboard = false,
  now = Date.now()
): LiveQuizSessionState {
  return {
    quizId,
    status: 'WAITING',
    stage: 'WAITING_ROOM',
    currentQuestionIndex: -1,
    currentQuestionId: null,
    releasedQuestionIds: [],
    skippedQuestionIds: [],
    questionTimeLimitSeconds: Math.max(5, Math.floor(defaultQuestionTimerSeconds || 45)),
    questionReleasedAt: null,
    questionDeadlineAt: null,
    readingDurationSeconds: 0,
    readingStartedAt: null,
    readingEndsAt: null,
    answeringStartedAt: null,
    pausedDuringReading: false,
    readingPausedRemainingMs: null,
    timerStatus: 'IDLE',
    timerPausedRemainingMs: null,
    timerTotalPausedMs: 0,
    responsesLocked: false,
    answerRevealed: false,
    explanationVisible: false,
    displayLeaderboard: false,
    participantCanViewLeaderboard,
    leaderboardVisibleLimit: 10,
    leaderboardVersion: 0,
    updatedAt: now,
  };
}

/**
 * Computes effective server answering time excluding reading phase and
 * host-paused duration during answering, clamped within [0, timeLimitSeconds * 1000].
 */
export function computeEffectiveResponseTimeMs(params: {
  releasedAt: number;
  answeringStartedAt?: number | null;
  submittedAt: number;
  timerTotalPausedMs: number;
  timeLimitSeconds: number;
}): number {
  const effectiveStart =
    typeof params.answeringStartedAt === 'number' && Number.isFinite(params.answeringStartedAt)
      ? params.answeringStartedAt
      : params.releasedAt;
  const rawMs = params.submittedAt - effectiveStart - Math.max(0, params.timerTotalPausedMs);
  const maxMs = Math.max(1000, params.timeLimitSeconds * 1000);
  return Math.max(0, Math.min(Math.round(rawMs), maxMs));
}

/**
 * Validates whether a participant answer submission is allowed under current
 * server-authoritative live state, reading window, and answering deadline.
 */
export function validateLiveSubmissionWindow(params: {
  liveState: LiveQuizSessionState;
  questionId: string;
  now: number;
  networkGraceMs?: number;
}): {
  allowed: boolean;
  reason?: string;
  shouldLockExpired?: boolean;
  isReadingPhase?: boolean;
} {
  const { liveState, questionId, now, networkGraceMs = 1500 } = params;

  if (liveState.status === 'WAITING') {
    return { allowed: false, reason: 'The Quiz Master has not started the live quiz yet.' };
  }
  if (liveState.status === 'PAUSED') {
    return { allowed: false, reason: 'The live quiz is currently paused by the Quiz Master.' };
  }
  if (liveState.status === 'ENDED' || liveState.stage === 'SESSION_ENDED') {
    return { allowed: false, reason: 'This live quiz session has already ended.' };
  }
  if (!liveState.currentQuestionId || liveState.currentQuestionId !== questionId) {
    return {
      allowed: false,
      reason: 'Submissions are only accepted for the currently active live question.',
    };
  }
  if (liveState.responsesLocked || liveState.stage !== 'QUESTION_LIVE') {
    return {
      allowed: false,
      reason: 'Responses are locked for this question.',
    };
  }
  if (liveState.timerStatus === 'PAUSED') {
    return {
      allowed: false,
      reason: 'The question timer is currently paused by the Quiz Master.',
    };
  }
  if (
    liveState.timerStatus === 'RUNNING' &&
    typeof liveState.readingEndsAt === 'number' &&
    now < liveState.readingEndsAt
  ) {
    return {
      allowed: false,
      isReadingPhase: true,
      reason:
        'Question reading phase is still active. Answer submission opens when the countdown finishes.',
    };
  }
  if (liveState.questionDeadlineAt !== null && now > liveState.questionDeadlineAt + networkGraceMs) {
    return {
      allowed: false,
      reason: 'The countdown timer has expired and responses are locked.',
      shouldLockExpired: true,
    };
  }

  return { allowed: true };
}

/**
 * Toggles the host leaderboard presentation view WITHOUT interrupting,
 * resetting, or mutating the active question or timer deadline.
 */
export function toggleDisplayLeaderboardState(
  state: LiveQuizSessionState,
  display: boolean,
  options?: {
    participantCanViewLeaderboard?: boolean;
    leaderboardVisibleLimit?: number;
    now?: number;
  }
): LiveQuizSessionState {
  const now = options?.now ?? Date.now();
  return {
    ...state,
    displayLeaderboard: display,
    participantCanViewLeaderboard:
      typeof options?.participantCanViewLeaderboard === 'boolean'
        ? options.participantCanViewLeaderboard
        : state.participantCanViewLeaderboard,
    leaderboardVisibleLimit:
      typeof options?.leaderboardVisibleLimit === 'number' && options.leaderboardVisibleLimit >= 0
        ? Math.floor(options.leaderboardVisibleLimit)
        : state.leaderboardVisibleLimit,
    updatedAt: now,
  };
}

/**
 * Computes live option distribution for the active question without exposing
 * which option is correct.
 */
export function computeLiveDistribution(
  responses: LiveResponseRecord[],
  questionId: string,
  optionCount: number
): LiveDistributionSummary {
  const counts = Array.from({ length: Math.max(0, optionCount) }, () => 0);
  let totalSubmitted = 0;

  for (const r of responses) {
    if (r.questionId !== questionId) continue;
    totalSubmitted += 1;
    if (r.selectedOptionIndex >= 0 && r.selectedOptionIndex < counts.length) {
      counts[r.selectedOptionIndex] += 1;
    }
  }

  const optionPercentages = counts.map((c) =>
    totalSubmitted > 0 ? Math.round((c / totalSubmitted) * 100) : 0
  );

  return {
    questionId,
    totalSubmitted,
    optionCounts: counts,
    optionPercentages,
  };
}

/**
 * Evaluates a single live participant response on the trusted backend using
 * server timestamps and scoring configuration.
 */
export function gradeLiveResponse(params: {
  selectedOptionIndex: number;
  correctOptionIndex: number;
  questionMarks: number;
  timeLimitSeconds: number;
  responseTimeMs: number;
  scoring: ScoringConfig;
}): { isCorrect: boolean; awardedMarks: number; maxMarks: number } {
  const maxMarks = Math.max(
    0,
    params.questionMarks > 0 ? params.questionMarks : params.scoring.defaultCorrectMarks
  );
  const graded = scoreSingleResponse({
    selectedOriginalOptionIndex: params.selectedOptionIndex,
    correctOptionIndex: params.correctOptionIndex,
    questionMaxMarks: maxMarks,
    questionMaxTimeSeconds: params.timeLimitSeconds,
    responseTimeMs: params.responseTimeMs,
    scoring: params.scoring,
  });

  return {
    isCorrect: graded.isCorrect,
    awardedMarks: graded.awardedMarks,
    maxMarks,
  };
}

/**
 * Recomputes the cumulative backend-maintained live leaderboard from permanent
 * auditable `live_responses` records with deterministic tie-breaking and score limits.
 */
export function recomputeLiveLeaderboard(params: {
  quizId: string;
  questions: QuestionPublic[];
  responses: LiveResponseRecord[];
  scoring: ScoringConfig;
  tieBreakers: TieBreakerCriterion[];
  integrityRiskByUserId?: Map<string, IntegrityRiskLevel>;
  now?: number;
}): LiveLeaderboardEntry[] {
  const {
    quizId,
    questions,
    responses,
    scoring,
    tieBreakers,
    integrityRiskByUserId,
    now = Date.now(),
  } = params;

  const disregardedIds = new Set(
    questions.filter((q) => q.isDisregarded === true).map((q) => q.id)
  );
  const maxPossibleScore = roundScore(
    questions
      .filter((q) => q.isDisregarded !== true)
      .reduce(
        (sum, q) => sum + (q.marks > 0 ? q.marks : scoring.defaultCorrectMarks),
        0
      )
  );

  // Deduplicate idempotently per (userId, questionId)
  const dedupByUserAndQuestion = new Map<string, LiveResponseRecord>();
  for (const resp of responses) {
    if (resp.quizId !== quizId) continue;
    const key = `${resp.userId}_${resp.questionId}`;
    if (!dedupByUserAndQuestion.has(key)) {
      dedupByUserAndQuestion.set(key, resp);
    }
  }

  const byUser = new Map<
    string,
    {
      userId: string;
      participantId: string;
      participantName: string;
      college: string;
      batchYear: string;
      rawScore: number;
      correctCount: number;
      incorrectCount: number;
      answeredCount: number;
      totalResponseTimeMs: number;
      lastSubmittedAt: number;
    }
  >();

  for (const resp of dedupByUserAndQuestion.values()) {
    if (disregardedIds.has(resp.questionId)) continue;
    let agg = byUser.get(resp.userId);
    if (!agg) {
      agg = {
        userId: resp.userId,
        participantId: resp.participantId,
        participantName: resp.participantName,
        college: resp.college,
        batchYear: resp.batchYear,
        rawScore: 0,
        correctCount: 0,
        incorrectCount: 0,
        answeredCount: 0,
        totalResponseTimeMs: 0,
        lastSubmittedAt: resp.submittedAt,
      };
      byUser.set(resp.userId, agg);
    }

    agg.rawScore += resp.awardedMarks;
    agg.answeredCount += 1;
    if (resp.isCorrect) {
      agg.correctCount += 1;
    } else {
      agg.incorrectCount += 1;
    }
    agg.totalResponseTimeMs += Math.max(0, resp.responseTimeMs);
    if (resp.submittedAt > agg.lastSubmittedAt) {
      agg.lastSubmittedAt = resp.submittedAt;
    }
  }

  const effectiveTieBreakers: TieBreakerCriterion[] =
    tieBreakers.length > 0
      ? tieBreakers
      : ['TOTAL_RESPONSE_TIME_ASC', 'CORRECT_COUNT_DESC', 'EARLIER_SUBMISSION_ASC'];

  const entries: Omit<LiveLeaderboardEntry, 'rank'>[] = Array.from(byUser.values()).map((agg) => {
    let clamped = roundScore(agg.rawScore);
    if (scoring.minScoreLimit !== null && scoring.minScoreLimit !== undefined) {
      clamped = Math.max(scoring.minScoreLimit, clamped);
    }
    if (scoring.maxScoreLimit !== null && scoring.maxScoreLimit !== undefined) {
      clamped = Math.min(scoring.maxScoreLimit, clamped);
    }

    return {
      id: `${quizId}_${agg.userId}`,
      quizId,
      userId: agg.userId,
      participantId: agg.participantId,
      participantName: agg.participantName,
      college: agg.college,
      batchYear: agg.batchYear,
      totalScore: roundScore(clamped),
      maxPossibleScore,
      correctCount: agg.correctCount,
      incorrectCount: agg.incorrectCount,
      answeredCount: agg.answeredCount,
      totalResponseTimeMs: agg.totalResponseTimeMs,
      lastSubmittedAt: agg.lastSubmittedAt,
      integrityRiskLevel: integrityRiskByUserId?.get(agg.userId) ?? 'NORMAL',
      updatedAt: now,
    };
  });

  entries.sort((a, b) => {
    if (b.totalScore !== a.totalScore) {
      return b.totalScore - a.totalScore;
    }
    for (const criterion of effectiveTieBreakers) {
      if (criterion === 'TOTAL_RESPONSE_TIME_ASC' && a.totalResponseTimeMs !== b.totalResponseTimeMs) {
        return a.totalResponseTimeMs - b.totalResponseTimeMs;
      }
      if (criterion === 'CORRECT_COUNT_DESC' && a.correctCount !== b.correctCount) {
        return b.correctCount - a.correctCount;
      }
      if (criterion === 'FEWER_INCORRECT_ASC' && a.incorrectCount !== b.incorrectCount) {
        return a.incorrectCount - b.incorrectCount;
      }
      if (criterion === 'EARLIER_SUBMISSION_ASC' && a.lastSubmittedAt !== b.lastSubmittedAt) {
        return a.lastSubmittedAt - b.lastSubmittedAt;
      }
    }
    return a.participantId.localeCompare(b.participantId);
  });

  return entries.map((entry, idx) => ({
    ...entry,
    rank: idx + 1,
  }));
}
