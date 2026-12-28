// ============================================================================
// CLOUDFLARE D1 OPERATIONAL ROUTE HANDLERS (STAGING-SAFE, OPT-IN)
// Reuses existing Firebase Auth, RBAC, quiz catalog, and answer keys in
// Firestore while executing operational quiz reads/writes against `QUIZ_DB`.
// Production Firestore routes remain unchanged until explicit cutover approval.
// ============================================================================

import {
  adjustSessionTimerD1,
  calculateAndSaveResultsD1,
  cancelEnrollmentD1,
  checkQuizD1Health,
  enrollParticipantD1,
  exportQuizResultsRowsD1,
  finalizeAttemptD1,
  getLeaderboardD1,
  getParticipantResultD1,
  joinSessionParticipantD1,
  requireQuizDb,
  resolveQuizDbMode,
  startOrRecoverAttemptD1,
  submitResponseD1,
  upsertQuizSessionD1,
  type D1SessionMode,
  type D1SessionStatus,
  type D1TimerStatus,
} from '../db/quizD1';
import type { AuthenticatedActor, FirestoreStore, WorkerEnv } from '../types';
import { WorkerHttpError } from '../utils/errors';
import {
  assertGlobalAdmin,
  assertQuizMasterOrAdminAccess,
  getQuizOrThrow,
  listAnswerKeys,
  listQuestionsPublic,
} from '../utils/helpers';

export async function handleD1HealthCheck(params: {
  env: WorkerEnv;
  includeCounts?: boolean;
}): Promise<Record<string, unknown>> {
  const db = requireQuizDb(params.env);
  const mode = resolveQuizDbMode(params.env);
  const health = await checkQuizD1Health(db, {
    includeCounts: params.includeCounts === true,
    mode,
  });
  if (!health.ok) {
    throw new WorkerHttpError(
      'D1 database schema verification failed.',
      503,
      { missingTables: health.missingTables },
      'D1_SCHEMA_INCOMPLETE'
    );
  }
  return { status: 'ready', ...health };
}

export async function handleAdminD1Status(params: {
  env: WorkerEnv;
  actor: AuthenticatedActor;
}): Promise<Record<string, unknown>> {
  assertGlobalAdmin(params.actor);
  const mode = resolveQuizDbMode(params.env);
  if (!params.env.QUIZ_DB) {
    return {
      ok: false,
      bound: false,
      mode,
      missingTables: [],
      message: 'QUIZ_DB binding is not attached in this environment. Production remains on Firestore.',
    };
  }
  const health = await checkQuizD1Health(params.env.QUIZ_DB, {
    includeCounts: true,
    mode,
  });
  return { ...health };
}

export async function handleD1Enroll(params: {
  env: WorkerEnv;
  store: FirestoreStore;
  actor: AuthenticatedActor;
  quizId: string;
  body: Record<string, unknown>;
  now: number;
}): Promise<Record<string, unknown>> {
  const db = requireQuizDb(params.env);
  const quiz = await getQuizOrThrow(params.store, params.quizId);
  if (
    !quiz.registrationOpen ||
    quiz.status === 'DRAFT' ||
    quiz.status === 'COMPLETED' ||
    quiz.status === 'ARCHIVED'
  ) {
    throw new WorkerHttpError('Registration is not currently open for this quiz.', 409);
  }
  const capacity =
    typeof quiz.participantCapacity === 'number' && quiz.participantCapacity > 0
      ? quiz.participantCapacity
      : null;

  const consentVersion =
    typeof params.body.consentVersion === 'string' ? params.body.consentVersion : null;
  const consentHash = typeof params.body.consentHash === 'string' ? params.body.consentHash : null;

  // Always derive participant identity from verified Firebase Auth actor.uid
  const out = await enrollParticipantD1(db, {
    quizId: quiz.id,
    userId: params.actor.uid,
    capacity,
    consentVersion,
    consentHash,
    now: params.now,
  });
  return out;
}

export async function handleD1CancelEnrollment(params: {
  env: WorkerEnv;
  actor: AuthenticatedActor;
  quizId: string;
  now: number;
}): Promise<Record<string, unknown>> {
  const db = requireQuizDb(params.env);
  const enrollment = await cancelEnrollmentD1(db, {
    quizId: params.quizId,
    userId: params.actor.uid,
    now: params.now,
  });
  return { enrollment };
}

export async function handleD1UpsertSession(params: {
  env: WorkerEnv;
  store: FirestoreStore;
  actor: AuthenticatedActor;
  quizId: string;
  body: Record<string, unknown>;
  now: number;
}): Promise<Record<string, unknown>> {
  const db = requireQuizDb(params.env);
  const quiz = await getQuizOrThrow(params.store, params.quizId);
  assertQuizMasterOrAdminAccess(quiz, params.actor);

  const rawSessionId =
    typeof params.body.sessionId === 'string' && params.body.sessionId.trim()
      ? params.body.sessionId.trim()
      : `sess_${quiz.id}`;
  const mode: D1SessionMode =
    params.body.mode === 'SYNCHRONIZED' ? 'SYNCHRONIZED' : 'INDIVIDUAL';
  const allowedStatuses: D1SessionStatus[] = ['WAITING', 'LIVE', 'PAUSED', 'ENDED'];
  const status: D1SessionStatus = allowedStatuses.includes(params.body.status as D1SessionStatus)
    ? (params.body.status as D1SessionStatus)
    : 'WAITING';
  const allowedTimers: D1TimerStatus[] = ['IDLE', 'RUNNING', 'PAUSED', 'EXPIRED'];
  const timerStatus: D1TimerStatus = allowedTimers.includes(params.body.timerStatus as D1TimerStatus)
    ? (params.body.timerStatus as D1TimerStatus)
    : 'IDLE';

  const session = await upsertQuizSessionD1(db, {
    sessionId: rawSessionId,
    quizId: quiz.id,
    mode,
    status,
    currentQuestionIndex:
      typeof params.body.currentQuestionIndex === 'number'
        ? params.body.currentQuestionIndex
        : 0,
    currentQuestionId:
      typeof params.body.currentQuestionId === 'string' ? params.body.currentQuestionId : null,
    questionTimeLimitSec:
      typeof params.body.questionTimeLimitSec === 'number'
        ? params.body.questionTimeLimitSec
        : quiz.config.defaultQuestionTimerSeconds || 30,
    questionReleasedAt:
      typeof params.body.questionReleasedAt === 'number' ? params.body.questionReleasedAt : null,
    questionDeadlineAt:
      typeof params.body.questionDeadlineAt === 'number' ? params.body.questionDeadlineAt : null,
    timerStatus,
    responsesLocked: params.body.responsesLocked === true,
    answerRevealed: params.body.answerRevealed === true,
    createdBy: params.actor.uid,
    now: params.now,
  });

  return { session };
}

export async function handleD1JoinSession(params: {
  env: WorkerEnv;
  store: FirestoreStore;
  actor: AuthenticatedActor;
  quizId: string;
  sessionId: string;
  body: Record<string, unknown>;
  now: number;
}): Promise<Record<string, unknown>> {
  const db = requireQuizDb(params.env);
  const quiz = await getQuizOrThrow(params.store, params.quizId);
  const isHost =
    params.actor.role === 'ADMIN' ||
    (params.actor.role === 'QUIZ_MASTER' &&
      Array.isArray(quiz.assignedQuizMasterIds) &&
      quiz.assignedQuizMasterIds.includes(params.actor.uid));

  const participant = await joinSessionParticipantD1(db, {
    quizId: quiz.id,
    sessionId: params.sessionId,
    userId: params.actor.uid,
    role: isHost ? 'HOST' : 'PARTICIPANT',
    activeTabId: typeof params.body.activeTabId === 'string' ? params.body.activeTabId : null,
    now: params.now,
  });
  return { participant };
}

export async function handleD1AdjustTimer(params: {
  env: WorkerEnv;
  store: FirestoreStore;
  actor: AuthenticatedActor;
  quizId: string;
  sessionId: string;
  body: Record<string, unknown>;
  now: number;
}): Promise<Record<string, unknown>> {
  const db = requireQuizDb(params.env);
  const quiz = await getQuizOrThrow(params.store, params.quizId);
  assertQuizMasterOrAdminAccess(quiz, params.actor);

  const allowedActions = ['START', 'PAUSE', 'RESUME', 'EXTEND', 'LOCK', 'REVEAL', 'END'] as const;
  const action = params.body.action;
  if (!allowedActions.includes(action as (typeof allowedActions)[number])) {
    throw new WorkerHttpError('Invalid timer control action.', 400);
  }

  const session = await adjustSessionTimerD1(db, {
    sessionId: params.sessionId,
    quizId: quiz.id,
    action: action as (typeof allowedActions)[number],
    extendSeconds:
      typeof params.body.extendSeconds === 'number' ? params.body.extendSeconds : undefined,
    timeLimitSec:
      typeof params.body.timeLimitSec === 'number' ? params.body.timeLimitSec : undefined,
    now: params.now,
  });

  return { session };
}

export async function handleD1StartOrRecoverAttempt(params: {
  env: WorkerEnv;
  store: FirestoreStore;
  actor: AuthenticatedActor;
  quizId: string;
  sessionId: string;
  now: number;
}): Promise<Record<string, unknown>> {
  const db = requireQuizDb(params.env);
  const quiz = await getQuizOrThrow(params.store, params.quizId);
  const questions = await listQuestionsPublic(params.store, quiz.id);
  const questionOrder = questions.map((q) => q.id);

  const result = await startOrRecoverAttemptD1(db, {
    quizId: quiz.id,
    sessionId: params.sessionId,
    userId: params.actor.uid,
    questionOrder,
    optionMaps: {},
    durationMinutes: quiz.durationMinutes > 0 ? quiz.durationMinutes : null,
    now: params.now,
  });
  return result;
}

export async function handleD1SubmitResponse(params: {
  env: WorkerEnv;
  actor: AuthenticatedActor;
  quizId: string;
  sessionId: string;
  body: Record<string, unknown>;
  now: number;
}): Promise<Record<string, unknown>> {
  const db = requireQuizDb(params.env);
  const attemptId = typeof params.body.attemptId === 'string' ? params.body.attemptId : '';
  const questionId = typeof params.body.questionId === 'string' ? params.body.questionId : '';
  const rawOption = params.body.selectedOptionIndex;
  let selectedOptionIndex: number | null;
  if (rawOption === null || rawOption === undefined) {
    selectedOptionIndex = null;
  } else if (typeof rawOption === 'number' && Number.isInteger(rawOption) && rawOption >= 0) {
    selectedOptionIndex = rawOption;
  } else {
    throw new WorkerHttpError(
      'Selected option index must be a non-negative integer or null.',
      400
    );
  }

  // Explicitly ignore any client-supplied userId, score, isCorrect, or awardedMarks
  const result = await submitResponseD1(db, {
    quizId: params.quizId,
    sessionId: params.sessionId,
    attemptId,
    userId: params.actor.uid,
    questionId,
    selectedOptionIndex,
    idempotencyKey:
      typeof params.body.idempotencyKey === 'string' ? params.body.idempotencyKey : undefined,
    now: params.now,
  });
  return result;
}

export async function handleD1FinalizeAttempt(params: {
  env: WorkerEnv;
  actor: AuthenticatedActor;
  quizId: string;
  sessionId: string;
  body: Record<string, unknown>;
  now: number;
}): Promise<Record<string, unknown>> {
  const db = requireQuizDb(params.env);
  const attemptId = typeof params.body.attemptId === 'string' ? params.body.attemptId : '';
  const result = await finalizeAttemptD1(db, {
    quizId: params.quizId,
    sessionId: params.sessionId,
    attemptId,
    userId: params.actor.uid,
    autoSubmitted: params.body.autoSubmitted === true,
    now: params.now,
  });
  return result;
}

export async function handleD1CalculateResults(params: {
  env: WorkerEnv;
  store: FirestoreStore;
  actor: AuthenticatedActor;
  quizId: string;
  now: number;
}): Promise<Record<string, unknown>> {
  const db = requireQuizDb(params.env);
  const quiz = await getQuizOrThrow(params.store, params.quizId);
  assertQuizMasterOrAdminAccess(quiz, params.actor);

  const [questions, answerKeys] = await Promise.all([
    listQuestionsPublic(params.store, quiz.id),
    listAnswerKeys(params.store, quiz.id),
  ]);

  const out = await calculateAndSaveResultsD1(db, {
    quizId: quiz.id,
    questions,
    answerKeys,
    scoring: quiz.config.scoring,
    defaultQuestionTimerSeconds: quiz.config.defaultQuestionTimerSeconds || 30,
    tieBreakers: quiz.config.tieBreakers,
    now: params.now,
  });
  return {
    quizId: quiz.id,
    participantCount: out.results.length,
    gradedResponseCount: out.gradedResponseCount,
    leaderboard: out.results.slice(0, 50),
  };
}

export async function handleD1Leaderboard(params: {
  env: WorkerEnv;
  store: FirestoreStore;
  actor: AuthenticatedActor;
  quizId: string;
  url: URL;
}): Promise<Record<string, unknown>> {
  const db = requireQuizDb(params.env);
  const quiz = await getQuizOrThrow(params.store, params.quizId);
  const isStaff =
    params.actor.role === 'ADMIN' ||
    (params.actor.role === 'QUIZ_MASTER' &&
      Array.isArray(quiz.assignedQuizMasterIds) &&
      quiz.assignedQuizMasterIds.includes(params.actor.uid));

  if (!isStaff && quiz.config.leaderboardEnabled === false) {
    throw new WorkerHttpError('Leaderboard is disabled for this quiz.', 403);
  }

  const limitParam = Number(params.url.searchParams.get('limit') ?? '50');
  const offsetParam = Number(params.url.searchParams.get('offset') ?? '0');

  const leaderboard = await getLeaderboardD1(db, {
    quizId: quiz.id,
    limit: Number.isFinite(limitParam) ? limitParam : 50,
    offset: Number.isFinite(offsetParam) ? offsetParam : 0,
    approvedOnly: !isStaff,
  });
  return { quizId: quiz.id, leaderboard };
}

export async function handleD1MyResult(params: {
  env: WorkerEnv;
  store: FirestoreStore;
  actor: AuthenticatedActor;
  quizId: string;
}): Promise<Record<string, unknown>> {
  const db = requireQuizDb(params.env);
  const quiz = await getQuizOrThrow(params.store, params.quizId);
  const isStaff =
    params.actor.role === 'ADMIN' ||
    (params.actor.role === 'QUIZ_MASTER' &&
      Array.isArray(quiz.assignedQuizMasterIds) &&
      quiz.assignedQuizMasterIds.includes(params.actor.uid));

  const result = await getParticipantResultD1(db, {
    quizId: quiz.id,
    userId: params.actor.uid,
  });
  if (!result) {
    throw new WorkerHttpError('No result found for your account in this quiz.', 404);
  }
  if (!isStaff && result.approval_status !== 'APPROVED_PUBLISHED') {
    throw new WorkerHttpError('Results for this quiz have not been published yet.', 403);
  }
  return { result };
}

export async function handleD1ExportResults(params: {
  env: WorkerEnv;
  store: FirestoreStore;
  actor: AuthenticatedActor;
  quizId: string;
}): Promise<Record<string, unknown>> {
  const db = requireQuizDb(params.env);
  const quiz = await getQuizOrThrow(params.store, params.quizId);
  assertQuizMasterOrAdminAccess(quiz, params.actor);

  const rows = await exportQuizResultsRowsD1(db, { quizId: quiz.id });
  return {
    quizId: quiz.id,
    exportedAt: Date.now(),
    rowCount: rows.length,
    rows,
  };
}
