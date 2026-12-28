// ============================================================================
// CLOUDFLARE D1 OPERATIONAL QUIZ DATA LAYER
// Strictly parameterized SQLite queries via D1DatabaseLike binding (`QUIZ_DB`).
// Stores operational quiz records ONLY — referenced by Firebase Auth UID with
// zero duplicated participant PII (no email, mobile, phone, or profile data).
// ============================================================================

import { scoreSingleResponse } from '../../../shared/scoring';
import type {
  AnswerKeyRecord,
  QuestionPublic,
  ScoringConfig,
  TieBreakerCriterion,
} from '../../../shared/types';
import type { D1DatabaseLike, QuizDbMode, WorkerEnv } from '../types';
import { WorkerHttpError } from '../utils/errors';
import { assertValidDocId, genId } from '../utils/helpers';

export const REQUIRED_D1_TABLES = [
  'quiz_enrollments',
  'quiz_sessions',
  'session_participants',
  'quiz_attempts',
  'quiz_responses',
  'quiz_results',
] as const;

export const REQUIRED_D1_INDEXES = [
  'idx_enrollments_user_status',
  'idx_enrollments_quiz_status',
  'idx_sessions_quiz_status',
  'idx_session_participants_user',
  'idx_session_participants_role',
  'idx_attempts_quiz_status',
  'idx_attempts_user',
  'idx_responses_attempt_question',
  'idx_responses_quiz_question',
  'idx_responses_session_user',
  'idx_responses_idempotency',
  'idx_results_leaderboard',
  'idx_results_approval_rank',
] as const;

export const FORBIDDEN_D1_PII_COLUMNS = [
  'email',
  'mobile',
  'phone',
  'password',
  'full_name',
  'fullname',
  'college',
] as const;

export type D1EnrollmentStatus = 'REGISTERED' | 'WAITLISTED' | 'CANCELLED';
export type D1SessionMode = 'INDIVIDUAL' | 'SYNCHRONIZED';
export type D1SessionStatus = 'WAITING' | 'LIVE' | 'PAUSED' | 'ENDED';
export type D1TimerStatus = 'IDLE' | 'RUNNING' | 'PAUSED' | 'EXPIRED';
export type D1ParticipantRole = 'PARTICIPANT' | 'HOST';
export type D1AttemptStatus = 'IN_PROGRESS' | 'SUBMITTED' | 'AUTO_SUBMITTED';
export type D1ApprovalStatus =
  | 'NOT_PREPARED'
  | 'AWAITING_APPROVAL'
  | 'APPROVED_PUBLISHED'
  | 'REJECTED';

export interface D1HealthReport {
  ok: boolean;
  mode: QuizDbMode;
  bound: boolean;
  missingTables: string[];
  tableCounts?: Record<string, number>;
  latencyMs?: number;
}

export interface D1EnrollmentRow {
  enrollment_id: string;
  quiz_id: string;
  user_id: string;
  status: D1EnrollmentStatus;
  waitlist_position: number | null;
  consent_version: string | null;
  consent_hash: string | null;
  consent_accepted_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface D1SessionRow {
  session_id: string;
  quiz_id: string;
  mode: D1SessionMode;
  status: D1SessionStatus;
  current_question_index: number;
  current_question_id: string | null;
  question_time_limit_sec: number;
  question_released_at: number | null;
  question_deadline_at: number | null;
  timer_status: D1TimerStatus;
  timer_paused_remaining_ms: number | null;
  timer_total_paused_ms: number;
  responses_locked: number;
  answer_revealed: number;
  leaderboard_version: number;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export interface D1SessionParticipantRow {
  session_id: string;
  user_id: string;
  role: D1ParticipantRole;
  joined_at: number;
  last_seen_at: number;
  active_tab_id: string | null;
  kicked_out: number;
  violation_count: number;
}

export interface D1AttemptPublic {
  attemptId: string;
  quizId: string;
  sessionId: string;
  userId: string;
  status: D1AttemptStatus;
  questionOrder: string[];
  startedAt: number;
  deadlineAt: number | null;
  submittedAt: number | null;
  autoSubmitted: boolean;
  currentQuestionIndex: number;
  lastActiveAt: number;
  recoveryToken: string;
  version: number;
}

interface D1AttemptDbRow {
  attempt_id: string;
  quiz_id: string;
  session_id: string;
  user_id: string;
  status: D1AttemptStatus;
  question_order_json: string;
  option_maps_json: string;
  started_at: number;
  deadline_at: number | null;
  submitted_at: number | null;
  auto_submitted: number;
  current_question_index: number;
  last_active_at: number;
  recovery_token: string;
  version: number;
}

export interface D1ResponseRow {
  response_id: string;
  attempt_id: string;
  quiz_id: string;
  session_id: string;
  user_id: string;
  question_id: string;
  selected_option_index: number | null;
  is_correct: number | null;
  awarded_marks: number | null;
  max_marks: number | null;
  response_time_ms: number;
  idempotency_key: string;
  submitted_at: number;
  updated_at: number;
}

export interface D1ResultRow {
  result_id: string;
  quiz_id: string;
  attempt_id: string;
  user_id: string;
  total_score: number;
  max_possible_score: number;
  correct_count: number;
  incorrect_count: number;
  unanswered_count: number;
  total_response_time_ms: number;
  rank: number | null;
  approval_status: D1ApprovalStatus;
  finalized_at: number;
  updated_at: number;
}

export function resolveQuizDbMode(env: WorkerEnv): QuizDbMode {
  const raw = typeof env.QUIZ_DB_MODE === 'string' ? env.QUIZ_DB_MODE.trim().toLowerCase() : '';
  return raw === 'd1' ? 'd1' : 'firestore';
}

export function requireQuizDb(env: WorkerEnv): D1DatabaseLike {
  if (!env.QUIZ_DB) {
    throw new WorkerHttpError(
      'Cloudflare D1 binding (QUIZ_DB) is not configured for this environment.',
      503,
      undefined,
      'D1_NOT_BOUND'
    );
  }
  return env.QUIZ_DB;
}

function isUniqueConstraintError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE|SQLITE_CONSTRAINT_PRIMARYKEY/i.test(
    message
  );
}

function isForeignKeyConstraintError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /FOREIGN KEY constraint failed|SQLITE_CONSTRAINT_FOREIGNKEY/i.test(message);
}

function safeParseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function toAttemptPublic(row: D1AttemptDbRow): D1AttemptPublic {
  // Never return option_maps_json to participants — server-only answer/shuffle mapping.
  return {
    attemptId: row.attempt_id,
    quizId: row.quiz_id,
    sessionId: row.session_id,
    userId: row.user_id,
    status: row.status,
    questionOrder: safeParseJsonArray(row.question_order_json),
    startedAt: row.started_at,
    deadlineAt: row.deadline_at,
    submittedAt: row.submitted_at,
    autoSubmitted: row.auto_submitted === 1,
    currentQuestionIndex: row.current_question_index,
    lastActiveAt: row.last_active_at,
    recoveryToken: row.recovery_token,
    version: row.version,
  };
}

function roundScore(val: number): number {
  return Math.round(val * 100) / 100;
}

function sanitizeD1Error(err: unknown, fallbackMessage: string): never {
  if (err instanceof WorkerHttpError) {
    throw err;
  }
  if (isForeignKeyConstraintError(err)) {
    throw new WorkerHttpError('Referenced quiz session or attempt does not exist.', 404);
  }
  if (isUniqueConstraintError(err)) {
    throw new WorkerHttpError('Duplicate operational record conflict.', 409);
  }
  // Never leak raw SQL, schema details, or Cloudflare internal errors
  throw new WorkerHttpError(fallbackMessage, 503, undefined, 'D1_OPERATION_FAILED');
}

function assertValidKey(value: string, label: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  assertValidDocId(trimmed, label);
  return trimmed;
}

export async function checkQuizD1Health(
  db: D1DatabaseLike,
  options?: { includeCounts?: boolean; mode?: QuizDbMode }
): Promise<D1HealthReport> {
  const start = Date.now();
  const mode = options?.mode ?? 'firestore';
  try {
    await db.prepare('SELECT 1 AS ok').first<{ ok: number }>();

    const tablesRes = await db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?, ?, ?, ?)`
      )
      .bind(...REQUIRED_D1_TABLES)
      .all<{ name: string }>();

    const present = new Set((tablesRes.results ?? []).map((r) => r.name));
    const missingTables = REQUIRED_D1_TABLES.filter((t) => !present.has(t));

    let tableCounts: Record<string, number> | undefined;
    if (options?.includeCounts && missingTables.length === 0) {
      tableCounts = {};
      // Strictly static table names from REQUIRED_D1_TABLES allowlist
      for (const tableName of REQUIRED_D1_TABLES) {
        const countRow = await db
          .prepare(`SELECT COUNT(*) AS cnt FROM ${tableName}`)
          .first<{ cnt: number }>();
        tableCounts[tableName] = Number(countRow?.cnt ?? 0);
      }
    }

    return {
      ok: missingTables.length === 0,
      mode,
      bound: true,
      missingTables,
      ...(tableCounts ? { tableCounts } : {}),
      latencyMs: Math.max(0, Date.now() - start),
    };
  } catch {
    return {
      ok: false,
      mode,
      bound: true,
      missingTables: [...REQUIRED_D1_TABLES],
      latencyMs: Math.max(0, Date.now() - start),
    };
  }
}

// ============================================================================
// ENROLLMENTS
// ============================================================================

export async function enrollParticipantD1(
  db: D1DatabaseLike,
  params: {
    quizId: string;
    userId: string;
    capacity?: number | null;
    consentVersion?: string | null;
    consentHash?: string | null;
    now: number;
  }
): Promise<{ enrollment: D1EnrollmentRow; alreadyEnrolled: boolean }> {
  const quizId = assertValidKey(params.quizId, 'Quiz ID');
  const userId = assertValidKey(params.userId, 'User ID');
  const now = Math.floor(params.now);

  try {
    const existing = await db
      .prepare(
        `SELECT enrollment_id, quiz_id, user_id, status, waitlist_position,
                consent_version, consent_hash, consent_accepted_at, created_at, updated_at
         FROM quiz_enrollments
         WHERE quiz_id = ? AND user_id = ?`
      )
      .bind(quizId, userId)
      .first<D1EnrollmentRow>();

    if (existing && existing.status !== 'CANCELLED') {
      return { enrollment: existing, alreadyEnrolled: true };
    }

    let status: D1EnrollmentStatus = 'REGISTERED';
    let waitlistPosition: number | null = null;

    if (typeof params.capacity === 'number' && params.capacity > 0) {
      const counts = await db
        .prepare(
          `SELECT
             SUM(CASE WHEN status = 'REGISTERED' THEN 1 ELSE 0 END) AS registered_count,
             SUM(CASE WHEN status = 'WAITLISTED' THEN 1 ELSE 0 END) AS waitlisted_count
           FROM quiz_enrollments
           WHERE quiz_id = ?`
        )
        .bind(quizId)
        .first<{ registered_count: number | null; waitlisted_count: number | null }>();
      const registeredCount = Number(counts?.registered_count ?? 0);
      if (registeredCount >= params.capacity) {
        status = 'WAITLISTED';
        waitlistPosition = Number(counts?.waitlisted_count ?? 0) + 1;
      }
    }

    const consentVersion = params.consentVersion ? String(params.consentVersion).slice(0, 64) : null;
    const consentHash = params.consentHash ? String(params.consentHash).slice(0, 128) : null;
    const consentAcceptedAt = consentVersion || consentHash ? now : null;

    if (existing && existing.status === 'CANCELLED') {
      await db
        .prepare(
          `UPDATE quiz_enrollments
           SET status = ?, waitlist_position = ?, consent_version = ?, consent_hash = ?,
               consent_accepted_at = ?, updated_at = ?
           WHERE quiz_id = ? AND user_id = ?`
        )
        .bind(
          status,
          waitlistPosition,
          consentVersion,
          consentHash,
          consentAcceptedAt,
          now,
          quizId,
          userId
        )
        .run();

      const updated = await db
        .prepare(
          `SELECT enrollment_id, quiz_id, user_id, status, waitlist_position,
                  consent_version, consent_hash, consent_accepted_at, created_at, updated_at
           FROM quiz_enrollments
           WHERE quiz_id = ? AND user_id = ?`
        )
        .bind(quizId, userId)
        .first<D1EnrollmentRow>();
      if (!updated) {
        throw new WorkerHttpError('Enrollment update could not be confirmed.', 503);
      }
      return { enrollment: updated, alreadyEnrolled: false };
    }

    const enrollmentId = genId('enr');
    try {
      await db
        .prepare(
          `INSERT INTO quiz_enrollments
             (enrollment_id, quiz_id, user_id, status, waitlist_position,
              consent_version, consent_hash, consent_accepted_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          enrollmentId,
          quizId,
          userId,
          status,
          waitlistPosition,
          consentVersion,
          consentHash,
          consentAcceptedAt,
          now,
          now
        )
        .run();
    } catch (insertErr) {
      if (isUniqueConstraintError(insertErr)) {
        const concurrent = await db
          .prepare(
            `SELECT enrollment_id, quiz_id, user_id, status, waitlist_position,
                    consent_version, consent_hash, consent_accepted_at, created_at, updated_at
             FROM quiz_enrollments
             WHERE quiz_id = ? AND user_id = ?`
          )
          .bind(quizId, userId)
          .first<D1EnrollmentRow>();
        if (concurrent) {
          return { enrollment: concurrent, alreadyEnrolled: true };
        }
      }
      throw insertErr;
    }

    return {
      enrollment: {
        enrollment_id: enrollmentId,
        quiz_id: quizId,
        user_id: userId,
        status,
        waitlist_position: waitlistPosition,
        consent_version: consentVersion,
        consent_hash: consentHash,
        consent_accepted_at: consentAcceptedAt,
        created_at: now,
        updated_at: now,
      },
      alreadyEnrolled: false,
    };
  } catch (err) {
    sanitizeD1Error(err, 'Failed to save quiz enrollment.');
  }
}

export async function cancelEnrollmentD1(
  db: D1DatabaseLike,
  params: { quizId: string; userId: string; now: number }
): Promise<D1EnrollmentRow> {
  const quizId = assertValidKey(params.quizId, 'Quiz ID');
  const userId = assertValidKey(params.userId, 'User ID');
  const now = Math.floor(params.now);

  try {
    const existing = await db
      .prepare(
        `SELECT enrollment_id, quiz_id, user_id, status, waitlist_position,
                consent_version, consent_hash, consent_accepted_at, created_at, updated_at
         FROM quiz_enrollments
         WHERE quiz_id = ? AND user_id = ?`
      )
      .bind(quizId, userId)
      .first<D1EnrollmentRow>();

    if (!existing) {
      throw new WorkerHttpError('Enrollment record not found.', 404);
    }

    await db
      .prepare(
        `UPDATE quiz_enrollments
         SET status = 'CANCELLED', waitlist_position = NULL, updated_at = ?
         WHERE quiz_id = ? AND user_id = ?`
      )
      .bind(now, quizId, userId)
      .run();

    return {
      ...existing,
      status: 'CANCELLED',
      waitlist_position: null,
      updated_at: now,
    };
  } catch (err) {
    sanitizeD1Error(err, 'Failed to cancel quiz enrollment.');
  }
}

export async function listQuizEnrollmentsD1(
  db: D1DatabaseLike,
  params: { quizId: string; status?: D1EnrollmentStatus; limit?: number }
): Promise<D1EnrollmentRow[]> {
  const quizId = assertValidKey(params.quizId, 'Quiz ID');
  const limit = Math.max(1, Math.min(500, Math.floor(params.limit ?? 200)));

  try {
    if (params.status) {
      const res = await db
        .prepare(
          `SELECT enrollment_id, quiz_id, user_id, status, waitlist_position,
                  consent_version, consent_hash, consent_accepted_at, created_at, updated_at
           FROM quiz_enrollments
           WHERE quiz_id = ? AND status = ?
           ORDER BY created_at ASC
           LIMIT ?`
        )
        .bind(quizId, params.status, limit)
        .all<D1EnrollmentRow>();
      return res.results ?? [];
    }

    const res = await db
      .prepare(
        `SELECT enrollment_id, quiz_id, user_id, status, waitlist_position,
                consent_version, consent_hash, consent_accepted_at, created_at, updated_at
         FROM quiz_enrollments
         WHERE quiz_id = ?
         ORDER BY created_at ASC
         LIMIT ?`
      )
      .bind(quizId, limit)
      .all<D1EnrollmentRow>();
    return res.results ?? [];
  } catch (err) {
    sanitizeD1Error(err, 'Failed to list quiz enrollments.');
  }
}

// ============================================================================
// SESSIONS & PARTICIPANTS (meaningful state transitions only — no tick writes)
// ============================================================================

export async function upsertQuizSessionD1(
  db: D1DatabaseLike,
  params: {
    sessionId: string;
    quizId: string;
    mode: D1SessionMode;
    status?: D1SessionStatus;
    currentQuestionIndex?: number;
    currentQuestionId?: string | null;
    questionTimeLimitSec?: number;
    questionReleasedAt?: number | null;
    questionDeadlineAt?: number | null;
    timerStatus?: D1TimerStatus;
    responsesLocked?: boolean;
    answerRevealed?: boolean;
    createdBy: string;
    now: number;
  }
): Promise<D1SessionRow> {
  const sessionId = assertValidKey(params.sessionId, 'Session ID');
  const quizId = assertValidKey(params.quizId, 'Quiz ID');
  const createdBy = assertValidKey(params.createdBy, 'Creator ID');
  const now = Math.floor(params.now);
  const status: D1SessionStatus = params.status ?? 'WAITING';
  const currentQuestionIndex = Math.max(0, Math.floor(params.currentQuestionIndex ?? 0));
  const currentQuestionId = params.currentQuestionId
    ? assertValidKey(params.currentQuestionId, 'Question ID')
    : null;
  const questionTimeLimitSec = Math.max(1, Math.min(3600, Math.floor(params.questionTimeLimitSec ?? 30)));
  const timerStatus: D1TimerStatus = params.timerStatus ?? 'IDLE';
  const responsesLocked = params.responsesLocked ? 1 : 0;
  const answerRevealed = params.answerRevealed ? 1 : 0;

  try {
    await db
      .prepare(
        `INSERT INTO quiz_sessions
           (session_id, quiz_id, mode, status, current_question_index, current_question_id,
            question_time_limit_sec, question_released_at, question_deadline_at,
            timer_status, timer_paused_remaining_ms, timer_total_paused_ms,
            responses_locked, answer_revealed, leaderboard_version,
            created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, 0, ?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET
           status = excluded.status,
           current_question_index = excluded.current_question_index,
           current_question_id = excluded.current_question_id,
           question_time_limit_sec = excluded.question_time_limit_sec,
           question_released_at = excluded.question_released_at,
           question_deadline_at = excluded.question_deadline_at,
           timer_status = excluded.timer_status,
           responses_locked = excluded.responses_locked,
           answer_revealed = excluded.answer_revealed,
           updated_at = excluded.updated_at`
      )
      .bind(
        sessionId,
        quizId,
        params.mode,
        status,
        currentQuestionIndex,
        currentQuestionId,
        questionTimeLimitSec,
        params.questionReleasedAt ?? null,
        params.questionDeadlineAt ?? null,
        timerStatus,
        responsesLocked,
        answerRevealed,
        createdBy,
        now,
        now
      )
      .run();

    const row = await getQuizSessionD1(db, sessionId);
    if (!row) {
      throw new WorkerHttpError('Quiz session could not be loaded after save.', 503);
    }
    return row;
  } catch (err) {
    sanitizeD1Error(err, 'Failed to save quiz session.');
  }
}

export async function getQuizSessionD1(
  db: D1DatabaseLike,
  sessionId: string
): Promise<D1SessionRow | null> {
  const safeSessionId = assertValidKey(sessionId, 'Session ID');
  try {
    return await db
      .prepare(
        `SELECT session_id, quiz_id, mode, status, current_question_index, current_question_id,
                question_time_limit_sec, question_released_at, question_deadline_at,
                timer_status, timer_paused_remaining_ms, timer_total_paused_ms,
                responses_locked, answer_revealed, leaderboard_version,
                created_by, created_at, updated_at
         FROM quiz_sessions
         WHERE session_id = ?`
      )
      .bind(safeSessionId)
      .first<D1SessionRow>();
  } catch (err) {
    sanitizeD1Error(err, 'Failed to load quiz session.');
  }
}

export async function joinSessionParticipantD1(
  db: D1DatabaseLike,
  params: {
    quizId?: string;
    sessionId: string;
    userId: string;
    role: D1ParticipantRole;
    activeTabId?: string | null;
    now: number;
  }
): Promise<D1SessionParticipantRow> {
  const sessionId = assertValidKey(params.sessionId, 'Session ID');
  const userId = assertValidKey(params.userId, 'User ID');
  const activeTabId = params.activeTabId ? String(params.activeTabId).slice(0, 128) : null;
  const now = Math.floor(params.now);

  try {
    if (params.quizId) {
      const expectedQuizId = assertValidKey(params.quizId, 'Quiz ID');
      const session = await getQuizSessionD1(db, sessionId);
      if (!session || session.quiz_id !== expectedQuizId) {
        throw new WorkerHttpError('Quiz session not found for this quiz.', 404);
      }
    }

    await db
      .prepare(
        `INSERT INTO session_participants
           (session_id, user_id, role, joined_at, last_seen_at, active_tab_id, kicked_out, violation_count)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0)
         ON CONFLICT (session_id, user_id) DO UPDATE SET
           role = CASE WHEN session_participants.role = 'HOST' THEN 'HOST' ELSE excluded.role END,
           last_seen_at = excluded.last_seen_at,
           active_tab_id = COALESCE(excluded.active_tab_id, session_participants.active_tab_id)`
      )
      .bind(sessionId, userId, params.role, now, now, activeTabId)
      .run();

    const row = await db
      .prepare(
        `SELECT session_id, user_id, role, joined_at, last_seen_at,
                active_tab_id, kicked_out, violation_count
         FROM session_participants
         WHERE session_id = ? AND user_id = ?`
      )
      .bind(sessionId, userId)
      .first<D1SessionParticipantRow>();

    if (!row) {
      throw new WorkerHttpError('Session participant record could not be confirmed.', 503);
    }
    return row;
  } catch (err) {
    sanitizeD1Error(err, 'Failed to join quiz session.');
  }
}

export async function adjustSessionTimerD1(
  db: D1DatabaseLike,
  params: {
    sessionId: string;
    quizId: string;
    action: 'START' | 'PAUSE' | 'RESUME' | 'EXTEND' | 'LOCK' | 'REVEAL' | 'END';
    extendSeconds?: number;
    timeLimitSec?: number;
    now: number;
  }
): Promise<D1SessionRow> {
  const sessionId = assertValidKey(params.sessionId, 'Session ID');
  const quizId = assertValidKey(params.quizId, 'Quiz ID');
  const now = Math.floor(params.now);

  const session = await getQuizSessionD1(db, sessionId);
  if (!session || session.quiz_id !== quizId) {
    throw new WorkerHttpError('Quiz session not found.', 404);
  }

  let status = session.status;
  let timerStatus = session.timer_status;
  let releasedAt = session.question_released_at;
  let deadlineAt = session.question_deadline_at;
  let pausedRemainingMs = session.timer_paused_remaining_ms;
  let totalPausedMs = session.timer_total_paused_ms;
  let responsesLocked = session.responses_locked;
  let answerRevealed = session.answer_revealed;
  const timeLimitSec =
    typeof params.timeLimitSec === 'number' && params.timeLimitSec > 0
      ? Math.min(3600, Math.floor(params.timeLimitSec))
      : session.question_time_limit_sec;

  switch (params.action) {
    case 'START':
      status = 'LIVE';
      timerStatus = 'RUNNING';
      releasedAt = now;
      deadlineAt = now + timeLimitSec * 1000;
      pausedRemainingMs = null;
      responsesLocked = 0;
      answerRevealed = 0;
      break;
    case 'PAUSE':
      if (timerStatus === 'RUNNING' && deadlineAt !== null) {
        status = 'PAUSED';
        timerStatus = 'PAUSED';
        pausedRemainingMs = Math.max(0, deadlineAt - now);
        responsesLocked = 1;
      }
      break;
    case 'RESUME':
      if (timerStatus === 'PAUSED') {
        const remaining = pausedRemainingMs ?? timeLimitSec * 1000;
        const pausedDuration =
          deadlineAt !== null ? Math.max(0, now + remaining - deadlineAt) : 0;
        status = 'LIVE';
        timerStatus = 'RUNNING';
        deadlineAt = now + remaining;
        totalPausedMs += pausedDuration;
        pausedRemainingMs = null;
        responsesLocked = 0;
      }
      break;
    case 'EXTEND': {
      const addMs = Math.max(5, Math.min(600, Math.floor(params.extendSeconds ?? 15))) * 1000;
      if (timerStatus === 'PAUSED' && pausedRemainingMs !== null) {
        pausedRemainingMs += addMs;
      } else {
        const base = deadlineAt && deadlineAt > now ? deadlineAt : now;
        deadlineAt = base + addMs;
        timerStatus = 'RUNNING';
        status = 'LIVE';
        responsesLocked = 0;
      }
      break;
    }
    case 'LOCK':
      responsesLocked = 1;
      timerStatus = 'EXPIRED';
      break;
    case 'REVEAL':
      responsesLocked = 1;
      answerRevealed = 1;
      timerStatus = 'EXPIRED';
      break;
    case 'END':
      status = 'ENDED';
      responsesLocked = 1;
      timerStatus = 'EXPIRED';
      break;
  }

  try {
    await db
      .prepare(
        `UPDATE quiz_sessions
         SET status = ?, question_time_limit_sec = ?, question_released_at = ?,
             question_deadline_at = ?, timer_status = ?, timer_paused_remaining_ms = ?,
             timer_total_paused_ms = ?, responses_locked = ?, answer_revealed = ?,
             updated_at = ?
         WHERE session_id = ? AND quiz_id = ?`
      )
      .bind(
        status,
        timeLimitSec,
        releasedAt,
        deadlineAt,
        timerStatus,
        pausedRemainingMs,
        totalPausedMs,
        responsesLocked,
        answerRevealed,
        now,
        sessionId,
        quizId
      )
      .run();

    const updated = await getQuizSessionD1(db, sessionId);
    if (!updated) {
      throw new WorkerHttpError('Quiz session update could not be confirmed.', 503);
    }
    return updated;
  } catch (err) {
    sanitizeD1Error(err, 'Failed to adjust session timer.');
  }
}

// ============================================================================
// ATTEMPTS & RECONNECTION / RECOVERY
// ============================================================================

export async function startOrRecoverAttemptD1(
  db: D1DatabaseLike,
  params: {
    quizId: string;
    sessionId: string;
    userId: string;
    questionOrder: string[];
    optionMaps: Record<string, number[]>;
    durationMinutes?: number | null;
    now: number;
  }
): Promise<{
  attempt: D1AttemptPublic;
  recovered: boolean;
  savedResponses: Array<{
    questionId: string;
    selectedOptionIndex: number | null;
    responseTimeMs: number;
    submittedAt: number;
  }>;
}> {
  const quizId = assertValidKey(params.quizId, 'Quiz ID');
  const sessionId = assertValidKey(params.sessionId, 'Session ID');
  const userId = assertValidKey(params.userId, 'User ID');
  const now = Math.floor(params.now);

  try {
    const session = await getQuizSessionD1(db, sessionId);
    if (!session || session.quiz_id !== quizId) {
      throw new WorkerHttpError('Quiz session not found.', 404);
    }
    if (session.status === 'ENDED') {
      throw new WorkerHttpError('This quiz session has already ended.', 409);
    }

    const existing = await db
      .prepare(
        `SELECT attempt_id, quiz_id, session_id, user_id, status,
                question_order_json, option_maps_json, started_at, deadline_at,
                submitted_at, auto_submitted, current_question_index,
                last_active_at, recovery_token, version
         FROM quiz_attempts
         WHERE session_id = ? AND user_id = ?`
      )
      .bind(sessionId, userId)
      .first<D1AttemptDbRow>();

    if (existing) {
      // Refresh recovery heartbeat only when needed (reduces unnecessary write churn)
      if (now - existing.last_active_at >= 5000 && existing.status === 'IN_PROGRESS') {
        await db
          .prepare(
            `UPDATE quiz_attempts
             SET last_active_at = ?, version = version + 1
             WHERE attempt_id = ? AND user_id = ?`
          )
          .bind(now, existing.attempt_id, userId)
          .run();
        existing.last_active_at = now;
        existing.version += 1;
      }

      const saved = await db
        .prepare(
          `SELECT question_id, selected_option_index, response_time_ms, submitted_at
           FROM quiz_responses
           WHERE attempt_id = ? AND user_id = ?
           ORDER BY submitted_at ASC`
        )
        .bind(existing.attempt_id, userId)
        .all<{
          question_id: string;
          selected_option_index: number | null;
          response_time_ms: number;
          submitted_at: number;
        }>();

      return {
        attempt: toAttemptPublic(existing),
        recovered: true,
        savedResponses: (saved.results ?? []).map((r) => ({
          questionId: r.question_id,
          selectedOptionIndex: r.selected_option_index,
          responseTimeMs: r.response_time_ms,
          submittedAt: r.submitted_at,
        })),
      };
    }

    const attemptId = genId('att');
    const recoveryToken = genId('rec');
    const deadlineAt =
      typeof params.durationMinutes === 'number' && params.durationMinutes > 0
        ? now + Math.floor(params.durationMinutes * 60_000)
        : null;
    const questionOrderJson = JSON.stringify(params.questionOrder);
    const optionMapsJson = JSON.stringify(params.optionMaps);

    try {
      await db
        .prepare(
          `INSERT INTO quiz_attempts
             (attempt_id, quiz_id, session_id, user_id, status,
              question_order_json, option_maps_json, started_at, deadline_at,
              submitted_at, auto_submitted, current_question_index,
              last_active_at, recovery_token, version)
           VALUES (?, ?, ?, ?, 'IN_PROGRESS', ?, ?, ?, ?, NULL, 0, 0, ?, ?, 1)`
        )
        .bind(
          attemptId,
          quizId,
          sessionId,
          userId,
          questionOrderJson,
          optionMapsJson,
          now,
          deadlineAt,
          now,
          recoveryToken
        )
        .run();
    } catch (insertErr) {
      if (isUniqueConstraintError(insertErr)) {
        // Concurrent double-start — safely recover the winning row
        return startOrRecoverAttemptD1(db, params);
      }
      throw insertErr;
    }

    return {
      attempt: {
        attemptId,
        quizId,
        sessionId,
        userId,
        status: 'IN_PROGRESS',
        questionOrder: params.questionOrder,
        startedAt: now,
        deadlineAt,
        submittedAt: null,
        autoSubmitted: false,
        currentQuestionIndex: 0,
        lastActiveAt: now,
        recoveryToken,
        version: 1,
      },
      recovered: false,
      savedResponses: [],
    };
  } catch (err) {
    sanitizeD1Error(err, 'Failed to start or recover quiz attempt.');
  }
}

// ============================================================================
// RESPONSES (idempotent, deadline-enforced, zero hot-session-doc writes)
// ============================================================================

export async function submitResponseD1(
  db: D1DatabaseLike,
  params: {
    quizId: string;
    sessionId: string;
    attemptId: string;
    userId: string;
    questionId: string;
    selectedOptionIndex: number | null;
    idempotencyKey?: string;
    now: number;
    graceMs?: number;
  }
): Promise<{
  responseId: string;
  accepted: boolean;
  duplicate: boolean;
  responseTimeMs: number;
  submittedAt: number;
}> {
  const quizId = assertValidKey(params.quizId, 'Quiz ID');
  const sessionId = assertValidKey(params.sessionId, 'Session ID');
  const attemptId = assertValidKey(params.attemptId, 'Attempt ID');
  const userId = assertValidKey(params.userId, 'User ID');
  const questionId = assertValidKey(params.questionId, 'Question ID');
  const now = Math.floor(params.now);
  const graceMs = Math.max(0, Math.min(5000, params.graceMs ?? 1500));

  if (
    params.selectedOptionIndex !== null &&
    (!Number.isInteger(params.selectedOptionIndex) || params.selectedOptionIndex < 0)
  ) {
    throw new WorkerHttpError('Selected option index must be a non-negative integer or null.', 400);
  }

  const idempotencyKey =
    params.idempotencyKey && /^[a-zA-Z0-9_:-]{4,128}$/.test(params.idempotencyKey)
      ? params.idempotencyKey
      : `${attemptId}:${questionId}`;

  try {
    // Load attempt & session in one single indexed join (1 read round-trip, zero hot-doc writes!)
    const ctx = await db
      .prepare(
        `SELECT a.attempt_id, a.quiz_id, a.session_id, a.user_id, a.status AS attempt_status,
                a.started_at, a.deadline_at AS attempt_deadline_at,
                s.mode AS session_mode, s.status AS session_status,
                s.responses_locked, s.question_released_at, s.question_deadline_at
         FROM quiz_attempts a
         INNER JOIN quiz_sessions s ON s.session_id = a.session_id
         WHERE a.attempt_id = ? AND a.session_id = ? AND a.quiz_id = ? AND a.user_id = ?`
      )
      .bind(attemptId, sessionId, quizId, userId)
      .first<{
        attempt_id: string;
        quiz_id: string;
        session_id: string;
        user_id: string;
        attempt_status: D1AttemptStatus;
        started_at: number;
        attempt_deadline_at: number | null;
        session_mode: D1SessionMode;
        session_status: D1SessionStatus;
        responses_locked: number;
        question_released_at: number | null;
        question_deadline_at: number | null;
      }>();

    if (!ctx) {
      throw new WorkerHttpError('Valid quiz attempt not found for this user and session.', 404);
    }

    if (ctx.attempt_status !== 'IN_PROGRESS') {
      throw new WorkerHttpError('This quiz attempt has already been finalized.', 409);
    }

    if (ctx.session_status === 'ENDED') {
      throw new WorkerHttpError('This quiz session has ended.', 409);
    }

    if (ctx.session_status === 'PAUSED') {
      throw new WorkerHttpError('This quiz session is currently paused.', 409);
    }

    if (ctx.session_mode === 'SYNCHRONIZED' && ctx.responses_locked === 1) {
      throw new WorkerHttpError('Responses are currently locked for this question.', 409);
    }

    if (ctx.attempt_deadline_at !== null && now > ctx.attempt_deadline_at + graceMs) {
      throw new WorkerHttpError('Attempt deadline has expired.', 409);
    }

    if (
      ctx.session_mode === 'SYNCHRONIZED' &&
      ctx.question_deadline_at !== null &&
      now > ctx.question_deadline_at + graceMs
    ) {
      throw new WorkerHttpError('Question timer has expired.', 409);
    }

    // Check existing row for idempotency
    const existing = await db
      .prepare(
        `SELECT response_id, idempotency_key, response_time_ms, submitted_at
         FROM quiz_responses
         WHERE session_id = ? AND user_id = ? AND question_id = ?`
      )
      .bind(sessionId, userId, questionId)
      .first<{
        response_id: string;
        idempotency_key: string;
        response_time_ms: number;
        submitted_at: number;
      }>();

    if (existing) {
      // Exact replay — idempotent no-op preserving original server timestamp
      if (existing.idempotency_key === idempotencyKey || ctx.session_mode === 'SYNCHRONIZED') {
        return {
          responseId: existing.response_id,
          accepted: true,
          duplicate: true,
          responseTimeMs: existing.response_time_ms,
          submittedAt: existing.submitted_at,
        };
      }

      // Individual mode allows changing an answer before finalizing
      const baseTime = ctx.started_at;
      const responseTimeMs = Math.max(0, now - baseTime);
      await db
        .prepare(
          `UPDATE quiz_responses
           SET selected_option_index = ?, idempotency_key = ?, response_time_ms = ?, updated_at = ?
           WHERE response_id = ? AND user_id = ?`
        )
        .bind(params.selectedOptionIndex, idempotencyKey, responseTimeMs, now, existing.response_id, userId)
        .run();

      return {
        responseId: existing.response_id,
        accepted: true,
        duplicate: false,
        responseTimeMs,
        submittedAt: existing.submitted_at,
      };
    }

    const baseTime =
      ctx.session_mode === 'SYNCHRONIZED' && ctx.question_released_at !== null
        ? ctx.question_released_at
        : ctx.started_at;
    const responseTimeMs = Math.max(0, now - baseTime);
    const responseId = genId('rsp');

    try {
      await db
        .prepare(
          `INSERT INTO quiz_responses
             (response_id, attempt_id, quiz_id, session_id, user_id, question_id,
              selected_option_index, is_correct, awarded_marks, max_marks,
              response_time_ms, idempotency_key, submitted_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?)`
        )
        .bind(
          responseId,
          attemptId,
          quizId,
          sessionId,
          userId,
          questionId,
          params.selectedOptionIndex,
          responseTimeMs,
          idempotencyKey,
          now,
          now
        )
        .run();
    } catch (insertErr) {
      if (isUniqueConstraintError(insertErr)) {
        const winner = await db
          .prepare(
            `SELECT response_id, response_time_ms, submitted_at
             FROM quiz_responses
             WHERE session_id = ? AND user_id = ? AND question_id = ?`
          )
          .bind(sessionId, userId, questionId)
          .first<{ response_id: string; response_time_ms: number; submitted_at: number }>();
        if (winner) {
          return {
            responseId: winner.response_id,
            accepted: true,
            duplicate: true,
            responseTimeMs: winner.response_time_ms,
            submittedAt: winner.submitted_at,
          };
        }
      }
      throw insertErr;
    }

    return {
      responseId,
      accepted: true,
      duplicate: false,
      responseTimeMs,
      submittedAt: now,
    };
  } catch (err) {
    sanitizeD1Error(err, 'Failed to record quiz response.');
  }
}

// ============================================================================
// FINALIZATION
// ============================================================================

export async function finalizeAttemptD1(
  db: D1DatabaseLike,
  params: {
    quizId: string;
    sessionId: string;
    attemptId: string;
    userId: string;
    autoSubmitted?: boolean;
    now: number;
  }
): Promise<{ attemptId: string; status: D1AttemptStatus; submittedAt: number; alreadyFinalized: boolean }> {
  const quizId = assertValidKey(params.quizId, 'Quiz ID');
  const sessionId = assertValidKey(params.sessionId, 'Session ID');
  const attemptId = assertValidKey(params.attemptId, 'Attempt ID');
  const userId = assertValidKey(params.userId, 'User ID');
  const now = Math.floor(params.now);

  try {
    const existing = await db
      .prepare(
        `SELECT attempt_id, status, submitted_at
         FROM quiz_attempts
         WHERE attempt_id = ? AND session_id = ? AND quiz_id = ? AND user_id = ?`
      )
      .bind(attemptId, sessionId, quizId, userId)
      .first<{ attempt_id: string; status: D1AttemptStatus; submitted_at: number | null }>();

    if (!existing) {
      throw new WorkerHttpError('Quiz attempt not found.', 404);
    }

    if (existing.status !== 'IN_PROGRESS') {
      return {
        attemptId: existing.attempt_id,
        status: existing.status,
        submittedAt: existing.submitted_at ?? now,
        alreadyFinalized: true,
      };
    }

    const nextStatus: D1AttemptStatus = params.autoSubmitted ? 'AUTO_SUBMITTED' : 'SUBMITTED';
    await db
      .prepare(
        `UPDATE quiz_attempts
         SET status = ?, submitted_at = ?, auto_submitted = ?, last_active_at = ?, version = version + 1
         WHERE attempt_id = ? AND user_id = ? AND status = 'IN_PROGRESS'`
      )
      .bind(nextStatus, now, params.autoSubmitted ? 1 : 0, now, attemptId, userId)
      .run();

    return {
      attemptId,
      status: nextStatus,
      submittedAt: now,
      alreadyFinalized: false,
    };
  } catch (err) {
    sanitizeD1Error(err, 'Failed to finalize quiz attempt.');
  }
}

// ============================================================================
// AUTHORITATIVE SCORING, RANKING, LEADERBOARD & EXPORT
// ============================================================================

export async function calculateAndSaveResultsD1(
  db: D1DatabaseLike,
  params: {
    quizId: string;
    questions: QuestionPublic[];
    answerKeys: AnswerKeyRecord[];
    scoring: ScoringConfig;
    defaultQuestionTimerSeconds: number;
    tieBreakers?: TieBreakerCriterion[];
    approvalStatus?: D1ApprovalStatus;
    now: number;
  }
): Promise<{ results: D1ResultRow[]; gradedResponseCount: number }> {
  const quizId = assertValidKey(params.quizId, 'Quiz ID');
  const now = Math.floor(params.now);
  const approvalStatus: D1ApprovalStatus = params.approvalStatus ?? 'AWAITING_APPROVAL';
  const tieBreakers: TieBreakerCriterion[] =
    params.tieBreakers && params.tieBreakers.length > 0
      ? params.tieBreakers
      : ['TOTAL_RESPONSE_TIME_ASC', 'CORRECT_COUNT_DESC', 'EARLIER_SUBMISSION_ASC'];

  try {
    const [attemptsRes, responsesRes] = await Promise.all([
      db
        .prepare(
          `SELECT attempt_id, user_id, started_at, submitted_at, last_active_at
           FROM quiz_attempts
           WHERE quiz_id = ?`
        )
        .bind(quizId)
        .all<{
          attempt_id: string;
          user_id: string;
          started_at: number;
          submitted_at: number | null;
          last_active_at: number;
        }>(),
      db
        .prepare(
          `SELECT response_id, attempt_id, user_id, question_id,
                  selected_option_index, response_time_ms, updated_at
           FROM quiz_responses
           WHERE quiz_id = ?`
        )
        .bind(quizId)
        .all<{
          response_id: string;
          attempt_id: string;
          user_id: string;
          question_id: string;
          selected_option_index: number | null;
          response_time_ms: number;
          updated_at: number;
        }>(),
    ]);

    const keyByQ = new Map<string, AnswerKeyRecord>(params.answerKeys.map((k) => [k.questionId, k]));
    const responsesByAttempt = new Map<string, Map<string, (typeof responsesRes.results)[number]>>();

    for (const r of responsesRes.results ?? []) {
      let map = responsesByAttempt.get(r.attempt_id);
      if (!map) {
        map = new Map();
        responsesByAttempt.set(r.attempt_id, map);
      }
      const prev = map.get(r.question_id);
      if (!prev || r.updated_at >= prev.updated_at) {
        map.set(r.question_id, r);
      }
    }

    const computed: Array<Omit<D1ResultRow, 'rank'>> = [];
    const responseUpdates = [];

    for (const attempt of attemptsRes.results ?? []) {
      const respMap = responsesByAttempt.get(attempt.attempt_id) ?? new Map();
      let rawTotal = 0;
      let maxPossibleScore = 0;
      let correctCount = 0;
      let incorrectCount = 0;
      let unansweredCount = 0;
      let totalResponseTimeMs = 0;

      for (const q of params.questions) {
        const resp = respMap.get(q.id);
        if (q.isDisregarded === true) {
          if (resp) {
            responseUpdates.push(
              db
                .prepare(
                  `UPDATE quiz_responses
                   SET is_correct = 0, awarded_marks = 0, max_marks = 0, updated_at = ?
                   WHERE response_id = ?`
                )
                .bind(now, resp.response_id)
            );
          }
          continue;
        }

        const qMaxMarks = q.marks > 0 ? q.marks : params.scoring.defaultCorrectMarks;
        maxPossibleScore += qMaxMarks;
        const key = keyByQ.get(q.id);

        if (!resp || resp.selected_option_index === null || !key) {
          unansweredCount += 1;
          continue;
        }

        const effectiveTimerSec =
          q.timerSeconds > 0 ? q.timerSeconds : params.defaultQuestionTimerSeconds;
        const safeResponseTimeMs = Math.max(0, resp.response_time_ms);

        const graded = scoreSingleResponse({
          selectedOriginalOptionIndex: resp.selected_option_index,
          correctOptionIndex: key.correctOptionIndex,
          questionMaxMarks: qMaxMarks,
          questionMaxTimeSeconds: effectiveTimerSec,
          responseTimeMs: safeResponseTimeMs,
          scoring: params.scoring,
        });

        rawTotal += graded.awardedMarks;
        totalResponseTimeMs += safeResponseTimeMs;

        if (graded.isCorrect) {
          correctCount += 1;
        } else if (graded.isAnswered) {
          incorrectCount += 1;
        } else {
          unansweredCount += 1;
        }

        responseUpdates.push(
          db
            .prepare(
              `UPDATE quiz_responses
               SET is_correct = ?, awarded_marks = ?, max_marks = ?, updated_at = ?
               WHERE response_id = ?`
            )
            .bind(graded.isCorrect ? 1 : 0, graded.awardedMarks, qMaxMarks, now, resp.response_id)
        );
      }

      let totalScore = roundScore(rawTotal);
      if (params.scoring.minScoreLimit !== null && params.scoring.minScoreLimit !== undefined) {
        totalScore = Math.max(params.scoring.minScoreLimit, totalScore);
      }
      if (params.scoring.maxScoreLimit !== null && params.scoring.maxScoreLimit !== undefined) {
        totalScore = Math.min(params.scoring.maxScoreLimit, totalScore);
      }

      computed.push({
        result_id: `res_${quizId}_${attempt.user_id}`,
        quiz_id: quizId,
        attempt_id: attempt.attempt_id,
        user_id: attempt.user_id,
        total_score: roundScore(totalScore),
        max_possible_score: roundScore(maxPossibleScore),
        correct_count: correctCount,
        incorrect_count: incorrectCount,
        unanswered_count: unansweredCount,
        total_response_time_ms: totalResponseTimeMs,
        approval_status: approvalStatus,
        finalized_at: attempt.submitted_at ?? attempt.last_active_at ?? now,
        updated_at: now,
      });
    }

    // Deterministic tie-breaking matching shared/scoring.ts buildRankedLeaderboard
    computed.sort((a, b) => {
      if (b.total_score !== a.total_score) return b.total_score - a.total_score;
      for (const criterion of tieBreakers) {
        if (
          criterion === 'TOTAL_RESPONSE_TIME_ASC' &&
          a.total_response_time_ms !== b.total_response_time_ms
        ) {
          return a.total_response_time_ms - b.total_response_time_ms;
        }
        if (criterion === 'CORRECT_COUNT_DESC' && a.correct_count !== b.correct_count) {
          return b.correct_count - a.correct_count;
        }
        if (criterion === 'FEWER_INCORRECT_ASC' && a.incorrect_count !== b.incorrect_count) {
          return a.incorrect_count - b.incorrect_count;
        }
        if (criterion === 'EARLIER_SUBMISSION_ASC' && a.finalized_at !== b.finalized_at) {
          return a.finalized_at - b.finalized_at;
        }
      }
      return a.user_id.localeCompare(b.user_id);
    });

    const ranked: D1ResultRow[] = computed.map((item, idx) => ({
      ...item,
      rank: idx + 1,
    }));

    const resultStatements = ranked.map((r) =>
      db
        .prepare(
          `INSERT INTO quiz_results
             (result_id, quiz_id, attempt_id, user_id, total_score, max_possible_score,
              correct_count, incorrect_count, unanswered_count, total_response_time_ms,
              rank, approval_status, finalized_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (quiz_id, user_id) DO UPDATE SET
             attempt_id = excluded.attempt_id,
             total_score = excluded.total_score,
             max_possible_score = excluded.max_possible_score,
             correct_count = excluded.correct_count,
             incorrect_count = excluded.incorrect_count,
             unanswered_count = excluded.unanswered_count,
             total_response_time_ms = excluded.total_response_time_ms,
             rank = excluded.rank,
             approval_status = excluded.approval_status,
             finalized_at = excluded.finalized_at,
             updated_at = excluded.updated_at`
        )
        .bind(
          r.result_id,
          r.quiz_id,
          r.attempt_id,
          r.user_id,
          r.total_score,
          r.max_possible_score,
          r.correct_count,
          r.incorrect_count,
          r.unanswered_count,
          r.total_response_time_ms,
          r.rank,
          r.approval_status,
          r.finalized_at,
          r.updated_at
        )
    );

    const versionBump = db
      .prepare(
        `UPDATE quiz_sessions
         SET leaderboard_version = leaderboard_version + 1, updated_at = ?
         WHERE quiz_id = ?`
      )
      .bind(now, quizId);

    // Chunk batch writes to remain well under D1 per-batch statement limits
    const allStatements = [...responseUpdates, ...resultStatements, versionBump];
    const CHUNK_SIZE = 100;
    for (let i = 0; i < allStatements.length; i += CHUNK_SIZE) {
      await db.batch(allStatements.slice(i, i + CHUNK_SIZE));
    }

    return {
      results: ranked,
      gradedResponseCount: responseUpdates.length,
    };
  } catch (err) {
    sanitizeD1Error(err, 'Failed to calculate and store quiz results.');
  }
}

export async function getLeaderboardD1(
  db: D1DatabaseLike,
  params: { quizId: string; limit?: number; offset?: number; approvedOnly?: boolean }
): Promise<D1ResultRow[]> {
  const quizId = assertValidKey(params.quizId, 'Quiz ID');
  const limit = Math.max(1, Math.min(200, Math.floor(params.limit ?? 50)));
  const offset = Math.max(0, Math.floor(params.offset ?? 0));

  try {
    if (params.approvedOnly) {
      const res = await db
        .prepare(
          `SELECT result_id, quiz_id, attempt_id, user_id, total_score, max_possible_score,
                  correct_count, incorrect_count, unanswered_count, total_response_time_ms,
                  rank, approval_status, finalized_at, updated_at
           FROM quiz_results
           WHERE quiz_id = ? AND approval_status = 'APPROVED_PUBLISHED'
           ORDER BY rank ASC, total_score DESC, total_response_time_ms ASC
           LIMIT ? OFFSET ?`
        )
        .bind(quizId, limit, offset)
        .all<D1ResultRow>();
      return res.results ?? [];
    }

    const res = await db
      .prepare(
        `SELECT result_id, quiz_id, attempt_id, user_id, total_score, max_possible_score,
                correct_count, incorrect_count, unanswered_count, total_response_time_ms,
                rank, approval_status, finalized_at, updated_at
         FROM quiz_results
         WHERE quiz_id = ?
         ORDER BY total_score DESC, total_response_time_ms ASC, correct_count DESC, finalized_at ASC
         LIMIT ? OFFSET ?`
      )
      .bind(quizId, limit, offset)
      .all<D1ResultRow>();
    return res.results ?? [];
  } catch (err) {
    sanitizeD1Error(err, 'Failed to load quiz leaderboard.');
  }
}

export async function getParticipantResultD1(
  db: D1DatabaseLike,
  params: { quizId: string; userId: string }
): Promise<D1ResultRow | null> {
  const quizId = assertValidKey(params.quizId, 'Quiz ID');
  const userId = assertValidKey(params.userId, 'User ID');

  try {
    return await db
      .prepare(
        `SELECT result_id, quiz_id, attempt_id, user_id, total_score, max_possible_score,
                correct_count, incorrect_count, unanswered_count, total_response_time_ms,
                rank, approval_status, finalized_at, updated_at
         FROM quiz_results
         WHERE quiz_id = ? AND user_id = ?`
      )
      .bind(quizId, userId)
      .first<D1ResultRow>();
  } catch (err) {
    sanitizeD1Error(err, 'Failed to load participant result.');
  }
}

export async function exportQuizResultsRowsD1(
  db: D1DatabaseLike,
  params: { quizId: string }
): Promise<D1ResultRow[]> {
  const quizId = assertValidKey(params.quizId, 'Quiz ID');
  try {
    const res = await db
      .prepare(
        `SELECT result_id, quiz_id, attempt_id, user_id, total_score, max_possible_score,
                correct_count, incorrect_count, unanswered_count, total_response_time_ms,
                rank, approval_status, finalized_at, updated_at
         FROM quiz_results
         WHERE quiz_id = ?
         ORDER BY COALESCE(rank, 999999) ASC, total_score DESC, total_response_time_ms ASC`
      )
      .bind(quizId)
      .all<D1ResultRow>();
    return res.results ?? [];
  } catch (err) {
    sanitizeD1Error(err, 'Failed to export quiz results.');
  }
}
