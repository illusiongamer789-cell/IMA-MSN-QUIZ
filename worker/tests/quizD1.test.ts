// ============================================================================
// CLOUDFLARE D1 SCHEMA, RBAC, ERROR-HANDLING & 100-PARTICIPANT LOAD TESTS
// Executes the REAL SQLite migration (`worker/migrations/0001_initial_quiz_db.sql`)
// via Node 22 built-in `node:sqlite` (`DatabaseSync(':memory:')`).
// ============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_INTEGRITY_POLICY } from '../../shared/integrity';
import type { AnswerKeyRecord, ExaminationConfig, QuestionPublic, QuizEvent } from '../../shared/types';
import {
  REQUIRED_D1_TABLES,
  adjustSessionTimerD1,
  calculateAndSaveResultsD1,
  cancelEnrollmentD1,
  checkQuizD1Health,
  enrollParticipantD1,
  exportQuizResultsRowsD1,
  finalizeAttemptD1,
  getLeaderboardD1,
  joinSessionParticipantD1,
  startOrRecoverAttemptD1,
  submitResponseD1,
  upsertQuizSessionD1,
} from '../src/db/quizD1';
import {
  handleAdminD1Status,
  handleD1Enroll,
  handleD1ExportResults,
  handleD1Leaderboard,
  handleD1MyResult,
  handleD1SubmitResponse,
} from '../src/handlers/d1Handlers';
import { createWorkerFetchHandler } from '../src/router';
import type {
  AuthenticatedActor,
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
  WorkerEnv,
} from '../src/types';
import { MockFirestoreStore } from './mockStore';

interface SqliteStatementLike {
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

interface SqliteDbLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (filename: string) => SqliteDbLike;
};

const MIGRATION_SQL = fs.readFileSync(
  path.resolve('worker/migrations/0001_initial_quiz_db.sql'),
  'utf8'
);
const VERIFY_SQL = fs.readFileSync(
  path.resolve('worker/migrations/verify_schema.sql'),
  'utf8'
);

function createSqliteD1Adapter(applyMigration = true): {
  db: D1DatabaseLike;
  raw: SqliteDbLike;
} {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');
  if (applyMigration) {
    raw.exec(MIGRATION_SQL);
  }

  function makeStatement(query: string, boundValues: unknown[] = []): D1PreparedStatementLike {
    return {
      bind(...values: unknown[]) {
        return makeStatement(query, values);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const stmt = raw.prepare(query);
        const row = stmt.get(...boundValues);
        if (!row) return null;
        if (colName) {
          return (row[colName] ?? null) as T | null;
        }
        return row as T;
      },
      async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
        const stmt = raw.prepare(query);
        const rows = stmt.all(...boundValues) as T[];
        return {
          results: rows,
          success: true,
          meta: { rows_read: rows.length },
        };
      },
      async run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
        const stmt = raw.prepare(query);
        const res = stmt.run(...boundValues);
        return {
          results: [],
          success: true,
          meta: {
            changes: Number(res.changes ?? 0),
            last_row_id: Number(res.lastInsertRowid ?? 0),
          },
        };
      },
    };
  }

  const db: D1DatabaseLike = {
    prepare(query: string) {
      return makeStatement(query);
    },
    async batch<T = Record<string, unknown>>(
      statements: D1PreparedStatementLike[]
    ): Promise<Array<D1ResultLike<T>>> {
      raw.exec('BEGIN IMMEDIATE;');
      try {
        const results: Array<D1ResultLike<T>> = [];
        for (const stmt of statements) {
          results.push(await stmt.run<T>());
        }
        raw.exec('COMMIT;');
        return results;
      } catch (err) {
        raw.exec('ROLLBACK;');
        throw err;
      }
    },
    async exec(query: string) {
      raw.exec(query);
      return { count: 1, duration: 0 };
    },
  };

  return { db, raw };
}

function makeConfig(overrides: Partial<ExaminationConfig> = {}): ExaminationConfig {
  return {
    mode: 'INDIVIDUAL',
    totalDurationSeconds: 1800,
    defaultQuestionTimerSeconds: 30,
    randomizeQuestions: false,
    randomizeOptions: false,
    allowRevisiting: true,
    autoSubmitOnDeadline: true,
    answerDisclosurePolicy: 'AFTER_RESULT_APPROVAL',
    showScoreAfterApproval: true,
    showLiveLeaderboard: true,
    leaderboardEnabled: true,
    tieBreakers: ['TOTAL_RESPONSE_TIME_ASC', 'CORRECT_COUNT_DESC', 'EARLIER_SUBMISSION_ASC'],
    scoring: {
      defaultCorrectMarks: 4,
      defaultIncorrectMarks: 0,
      negativeMarkingEnabled: true,
      negativeMarkValue: 1,
      timeBonusEnabled: false,
      timeBonusFormula: 'LINEAR_DECAY',
      minScoreLimit: 0,
      maxScoreLimit: null,
    },
    integrityPolicy: { ...DEFAULT_INTEGRITY_POLICY },
    synchronizedCurrentQuestionIndex: 0,
    synchronizedQuestionStartedAt: null,
    ...overrides,
  };
}

function makeQuiz(quizId: string, qmIds: string[] = ['qm_1'], capacity = 100): QuizEvent {
  const now = 1_760_000_000_000;
  return {
    id: quizId,
    eventType: 'QUIZ',
    title: 'IMA National D1 Test Quiz',
    shortDescription: 'Operational test quiz',
    detailedDescription: 'Operational test quiz',
    organizingCommittee: 'IMA MSN',
    category: 'Medicine',
    competitionScope: 'NATIONAL_COUNCIL',
    eligibilityCriteria: 'Medical students',
    targetAudience: 'MBBS',
    collegeRestrictions: 'All',
    yearRestrictions: 'All',
    registrationOpensAt: new Date(now - 3600_000).toISOString(),
    registrationClosesAt: new Date(now + 3600_000).toISOString(),
    registrationOpen: true,
    quizStartsAt: new Date(now).toISOString(),
    durationMinutes: 30,
    participantCapacity: capacity,
    contactName: 'Admin',
    contactEmail: 'admin@imamsn.org',
    contactPhone: '',
    instructions: 'Follow rules',
    termsAndConditions: 'Standard',
    flyer: null,
    status: 'LIVE',
    resultApprovalStatus: 'AWAITING_APPROVAL',
    assignedQuizMasterIds: qmIds,
    config: makeConfig(),
    startedAt: now,
    pausedAt: null,
    endedAt: null,
    createdBy: 'admin_1',
    createdAt: now,
    updatedAt: now,
  };
}

function makeActor(
  uid: string,
  role: 'ADMIN' | 'QUIZ_MASTER' | 'PARTICIPANT',
  now = 1_760_000_000_000
): AuthenticatedActor {
  return {
    uid,
    email: `${uid}@imamsn.org`,
    emailVerified: true,
    role,
    isSuperAdmin: role === 'ADMIN',
    user: {
      id: uid,
      uid,
      email: `${uid}@imamsn.org`,
      fullName: `User ${uid}`,
      role,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
  };
}

function makeQuestionsAndKeys(count: number, quizId: string) {
  const now = 1_760_000_000_000;
  const questions: QuestionPublic[] = [];
  const answerKeys: AnswerKeyRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = `q_${i + 1}`;
    questions.push({
      id,
      quizId,
      orderIndex: i,
      stem: `Question ${i + 1}`,
      options: ['A', 'B', 'C', 'D'],
      marks: 4,
      timerSeconds: 30,
      createdBy: 'admin_1',
      createdAt: now,
      updatedAt: now,
    });
    answerKeys.push({
      id,
      quizId,
      questionId: id,
      correctOptionIndex: i % 4,
      explanation: `Option ${i % 4}`,
      updatedBy: 'admin_1',
      updatedAt: now,
    });
  }
  return { questions, answerKeys };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

test('D1 migration applies cleanly, verifies schema/indexes, and stores zero participant PII columns', async () => {
  const { db, raw } = createSqliteD1Adapter(true);
  try {
    // Re-running idempotent migration succeeds cleanly
    raw.exec(MIGRATION_SQL);

    const health = await checkQuizD1Health(db, { includeCounts: true, mode: 'd1' });
    assert.equal(health.ok, true);
    assert.equal(health.missingTables.length, 0);
    for (const table of REQUIRED_D1_TABLES) {
      assert.equal(health.tableCounts?.[table], 0);
    }

    const objects = await db.prepare(VERIFY_SQL).all<{ type: string; name: string; tbl_name: string }>();
    const tableNames = objects.results.filter((r) => r.type === 'table').map((r) => r.name);
    const indexNames = objects.results.filter((r) => r.type === 'index').map((r) => r.name);
    for (const table of REQUIRED_D1_TABLES) {
      assert.ok(tableNames.includes(table), `Missing table ${table}`);
    }
    assert.ok(indexNames.includes('idx_results_leaderboard'));
    assert.ok(indexNames.includes('idx_responses_attempt_question'));

    // Verify ZERO PII columns exist in any operational table
    const forbidden = new Set(['email', 'mobile', 'phone', 'password', 'full_name', 'fullname', 'college']);
    for (const table of REQUIRED_D1_TABLES) {
      const cols = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      for (const col of cols) {
        assert.ok(
          !forbidden.has(col.name.toLowerCase()),
          `Unexpected PII column "${col.name}" found in table "${table}"`
        );
      }
    }
  } finally {
    raw.close();
  }
});

test('D1 enrollments enforce atomic uniqueness, capacity waitlisting, and cancellation/re-enrollment', async () => {
  const { db, raw } = createSqliteD1Adapter(true);
  const now = 1_760_000_000_000;
  try {
    const first = await enrollParticipantD1(db, { quizId: 'qz_1', userId: 'u_1', capacity: 1, now });
    assert.equal(first.alreadyEnrolled, false);
    assert.equal(first.enrollment.status, 'REGISTERED');

    const dup = await enrollParticipantD1(db, { quizId: 'qz_1', userId: 'u_1', capacity: 1, now: now + 100 });
    assert.equal(dup.alreadyEnrolled, true);
    assert.equal(dup.enrollment.enrollment_id, first.enrollment.enrollment_id);

    const waitlisted = await enrollParticipantD1(db, { quizId: 'qz_1', userId: 'u_2', capacity: 1, now: now + 200 });
    assert.equal(waitlisted.enrollment.status, 'WAITLISTED');
    assert.equal(waitlisted.enrollment.waitlist_position, 1);

    const cancelled = await cancelEnrollmentD1(db, { quizId: 'qz_1', userId: 'u_1', now: now + 300 });
    assert.equal(cancelled.status, 'CANCELLED');

    const reEnrolled = await enrollParticipantD1(db, { quizId: 'qz_1', userId: 'u_1', capacity: 1, now: now + 400 });
    assert.equal(reEnrolled.alreadyEnrolled, false);
    assert.equal(reEnrolled.enrollment.status, 'REGISTERED');
  } finally {
    raw.close();
  }
});

test('D1 attempt recovery preserves state without exposing option maps and enforces response idempotency/deadlines', async () => {
  const { db, raw } = createSqliteD1Adapter(true);
  const now = 1_760_000_000_000;
  try {
    await upsertQuizSessionD1(db, {
      sessionId: 'sess_sync',
      quizId: 'qz_sync',
      mode: 'SYNCHRONIZED',
      status: 'LIVE',
      questionTimeLimitSec: 30,
      questionReleasedAt: now,
      questionDeadlineAt: now + 30_000,
      timerStatus: 'RUNNING',
      createdBy: 'qm_1',
      now,
    });

    const start = await startOrRecoverAttemptD1(db, {
      quizId: 'qz_sync',
      sessionId: 'sess_sync',
      userId: 'u_1',
      questionOrder: ['q_1', 'q_2'],
      optionMaps: { q_1: [2, 0, 3, 1] },
      durationMinutes: 10,
      now,
    });
    assert.equal(start.recovered, false);
    assert.ok(!('option_maps_json' in start.attempt));
    assert.ok(!('optionMaps' in start.attempt));

    const ans1 = await submitResponseD1(db, {
      quizId: 'qz_sync',
      sessionId: 'sess_sync',
      attemptId: start.attempt.attemptId,
      userId: 'u_1',
      questionId: 'q_1',
      selectedOptionIndex: 1,
      idempotencyKey: 'idem_q1_u1',
      now: now + 4_000,
    });
    assert.equal(ans1.accepted, true);
    assert.equal(ans1.duplicate, false);

    // Duplicate replay returns original response without inserting a second row
    const replay = await submitResponseD1(db, {
      quizId: 'qz_sync',
      sessionId: 'sess_sync',
      attemptId: start.attempt.attemptId,
      userId: 'u_1',
      questionId: 'q_1',
      selectedOptionIndex: 2,
      idempotencyKey: 'idem_q1_u1',
      now: now + 5_000,
    });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.responseId, ans1.responseId);

    // Reconnect recovers saved answers & preserves deadline
    const recovered = await startOrRecoverAttemptD1(db, {
      quizId: 'qz_sync',
      sessionId: 'sess_sync',
      userId: 'u_1',
      questionOrder: ['q_2', 'q_1'],
      optionMaps: {},
      durationMinutes: 10,
      now: now + 10_000,
    });
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.attempt.attemptId, start.attempt.attemptId);
    assert.equal(recovered.attempt.deadlineAt, start.attempt.deadlineAt);
    assert.equal(recovered.savedResponses.length, 1);
    assert.equal(recovered.savedResponses[0].questionId, 'q_1');

    // Late submission after question deadline rejected
    await assert.rejects(
      () =>
        submitResponseD1(db, {
          quizId: 'qz_sync',
          sessionId: 'sess_sync',
          attemptId: start.attempt.attemptId,
          userId: 'u_1',
          questionId: 'q_2',
          selectedOptionIndex: 0,
          now: now + 40_000,
        }),
      /expired/i
    );

    // Invalid attempt rejected
    await assert.rejects(
      () =>
        submitResponseD1(db, {
          quizId: 'qz_sync',
          sessionId: 'sess_sync',
          attemptId: 'att_does_not_exist',
          userId: 'u_1',
          questionId: 'q_2',
          selectedOptionIndex: 0,
          now: now + 5_000,
        }),
      /not found/i
    );
  } finally {
    raw.close();
  }
});

test('D1 scoring matches shared/scoring.ts rules including negative marking, disregarded questions, and RBAC guards', async () => {
  const { db, raw } = createSqliteD1Adapter(true);
  const store = new MockFirestoreStore();
  const now = 1_760_000_000_000;
  try {
    const quiz = makeQuiz('qz_score', ['qm_1']);
    await store.setDoc('quizzes/qz_score', quiz as unknown as Record<string, unknown>);

    const { questions, answerKeys } = makeQuestionsAndKeys(3, 'qz_score');
    // Disregard Q3 — should not affect score or maxPossibleScore
    questions[2].isDisregarded = true;

    await upsertQuizSessionD1(db, {
      sessionId: 'sess_score',
      quizId: 'qz_score',
      mode: 'INDIVIDUAL',
      status: 'LIVE',
      createdBy: 'qm_1',
      now,
    });

    const a1 = await startOrRecoverAttemptD1(db, {
      quizId: 'qz_score',
      sessionId: 'sess_score',
      userId: 'u_alice',
      questionOrder: ['q_1', 'q_2', 'q_3'],
      optionMaps: {},
      durationMinutes: 30,
      now,
    });
    const a2 = await startOrRecoverAttemptD1(db, {
      quizId: 'qz_score',
      sessionId: 'sess_score',
      userId: 'u_bob',
      questionOrder: ['q_1', 'q_2', 'q_3'],
      optionMaps: {},
      durationMinutes: 30,
      now,
    });

    // Alice: Q1 correct (+4), Q2 wrong (-1), Q3 disregarded (0) => 3 / 8
    await submitResponseD1(db, {
      quizId: 'qz_score',
      sessionId: 'sess_score',
      attemptId: a1.attempt.attemptId,
      userId: 'u_alice',
      questionId: 'q_1',
      selectedOptionIndex: 0,
      now: now + 2000,
    });
    await submitResponseD1(db, {
      quizId: 'qz_score',
      sessionId: 'sess_score',
      attemptId: a1.attempt.attemptId,
      userId: 'u_alice',
      questionId: 'q_2',
      selectedOptionIndex: 0,
      now: now + 4000,
    });
    await submitResponseD1(db, {
      quizId: 'qz_score',
      sessionId: 'sess_score',
      attemptId: a1.attempt.attemptId,
      userId: 'u_alice',
      questionId: 'q_3',
      selectedOptionIndex: 1,
      now: now + 5000,
    });

    // Bob: Q1 correct (+4), Q2 correct (+4) => 8 / 8
    await submitResponseD1(db, {
      quizId: 'qz_score',
      sessionId: 'sess_score',
      attemptId: a2.attempt.attemptId,
      userId: 'u_bob',
      questionId: 'q_1',
      selectedOptionIndex: 0,
      now: now + 3000,
    });
    await submitResponseD1(db, {
      quizId: 'qz_score',
      sessionId: 'sess_score',
      attemptId: a2.attempt.attemptId,
      userId: 'u_bob',
      questionId: 'q_2',
      selectedOptionIndex: 1,
      now: now + 6000,
    });

    // Client-supplied score/userId fields are strictly ignored
    await handleD1SubmitResponse({
      env: { FIREBASE_PROJECT_ID: 'p', FIREBASE_DATABASE_ID: 'd', QUIZ_DB: db },
      actor: makeActor('u_alice', 'PARTICIPANT', now),
      quizId: 'qz_score',
      sessionId: 'sess_score',
      body: {
        attemptId: a1.attempt.attemptId,
        questionId: 'q_1',
        selectedOptionIndex: 0,
        userId: 'u_bob',
        score: 999,
        awardedMarks: 999,
      },
      now: now + 7000,
    });

    const calc = await calculateAndSaveResultsD1(db, {
      quizId: 'qz_score',
      questions,
      answerKeys,
      scoring: quiz.config.scoring,
      defaultQuestionTimerSeconds: 30,
      tieBreakers: quiz.config.tieBreakers,
      approvalStatus: 'AWAITING_APPROVAL',
      now: now + 10_000,
    });
    assert.equal(calc.results.length, 2);
    assert.equal(calc.results[0].user_id, 'u_bob');
    assert.equal(calc.results[0].total_score, 8);
    assert.equal(calc.results[0].max_possible_score, 8);
    assert.equal(calc.results[1].user_id, 'u_alice');
    assert.equal(calc.results[1].total_score, 3);
    assert.equal(calc.results[1].max_possible_score, 8);

    // RBAC: Participant cannot call admin status or export results
    const envWithDb: WorkerEnv = { FIREBASE_PROJECT_ID: 'p', FIREBASE_DATABASE_ID: 'd', QUIZ_DB: db };
    await assert.rejects(
      () => handleAdminD1Status({ env: envWithDb, actor: makeActor('u_alice', 'PARTICIPANT', now) }),
      /Global Administrator/i
    );
    await assert.rejects(
      () =>
        handleD1ExportResults({
          env: envWithDb,
          store,
          actor: makeActor('u_alice', 'PARTICIPANT', now),
          quizId: 'qz_score',
        }),
      /not assigned/i
    );

    // Participant only sees approved leaderboard (empty while AWAITING_APPROVAL)
    const partLb = await handleD1Leaderboard({
      env: envWithDb,
      store,
      actor: makeActor('u_alice', 'PARTICIPANT', now),
      quizId: 'qz_score',
      url: new URL('https://worker.test/api/d1/quizzes/qz_score/leaderboard'),
    });
    assert.equal((partLb.leaderboard as unknown[]).length, 0);

    // Assigned Quiz Master can inspect & export
    const exported = await handleD1ExportResults({
      env: envWithDb,
      store,
      actor: makeActor('qm_1', 'QUIZ_MASTER', now),
      quizId: 'qz_score',
    });
    assert.equal(exported.rowCount, 2);

    // Router returns clean 503 when QUIZ_DB binding is absent & never leaks SQL internals
    const handler = createWorkerFetchHandler({
      storeFactory: () => store,
    });
    const res = await handler(
      new Request('https://worker.test/api/d1/health', {
        headers: { 'X-Health-Check-Secret': 'secret-123' },
      }),
      {
        FIREBASE_PROJECT_ID: 'p',
        FIREBASE_DATABASE_ID: 'd',
        WORKER_HEALTH_CHECK_SECRET: 'secret-123',
      }
    );
    assert.equal(res.status, 503);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, 'D1_NOT_BOUND');

    // Also verify database error sanitization when table is missing
    const broken = createSqliteD1Adapter(false);
    try {
      const brokenHealth = await checkQuizD1Health(broken.db, { mode: 'd1' });
      assert.equal(brokenHealth.ok, false);
      assert.equal(brokenHealth.missingTables.length, REQUIRED_D1_TABLES.length);
    } finally {
      broken.raw.close();
    }
  } finally {
    raw.close();
  }
});

test('100-participant × 30-question concurrent load test measures latency, zero duplicates, zero lost writes, and exact scores', async () => {
  const { db, raw } = createSqliteD1Adapter(true);
  const PARTICIPANTS = 100;
  const QUESTIONS = 30;
  const quizId = 'qz_load_100';
  const sessionId = 'sess_load_100';
  const now = 1_760_000_000_000;

  try {
    const { questions, answerKeys } = makeQuestionsAndKeys(QUESTIONS, quizId);
    const questionIds = questions.map((q) => q.id);

    await upsertQuizSessionD1(db, {
      sessionId,
      quizId,
      mode: 'INDIVIDUAL',
      status: 'LIVE',
      questionTimeLimitSec: 30,
      createdBy: 'qm_1',
      now,
    });

    // 1. Concurrent enrollment + attempt starts for 100 participants
    const startLatencies: number[] = [];
    const attempts = await Promise.all(
      Array.from({ length: PARTICIPANTS }, async (_, idx) => {
        const userId = `p_${String(idx + 1).padStart(3, '0')}`;
        const t0 = performance.now();
        await enrollParticipantD1(db, { quizId, userId, capacity: PARTICIPANTS, now });
        const attempt = await startOrRecoverAttemptD1(db, {
          quizId,
          sessionId,
          userId,
          questionOrder: questionIds,
          optionMaps: {},
          durationMinutes: 60,
          now,
        });
        startLatencies.push(performance.now() - t0);
        return { idx, userId, attemptId: attempt.attempt.attemptId };
      })
    );

    // 2. Simulate 20 concurrent reconnects/refreshes
    const reconnects = await Promise.all(
      attempts.slice(0, 20).map((a) =>
        startOrRecoverAttemptD1(db, {
          quizId,
          sessionId,
          userId: a.userId,
          questionOrder: questionIds,
          optionMaps: {},
          durationMinutes: 60,
          now: now + 6_000,
        })
      )
    );
    assert.ok(reconnects.every((r) => r.recovered));

    // 3. Quiz Master timer adjustment during active session
    const extended = await adjustSessionTimerD1(db, {
      sessionId,
      quizId,
      action: 'EXTEND',
      extendSeconds: 30,
      now: now + 10_000,
    });
    assert.equal(extended.timer_status, 'RUNNING');

    // 4. Concurrent submission of 3,000 answers + 100 duplicate replays
    const submitLatencies: number[] = [];
    let failedCount = 0;
    let duplicateCount = 0;

    const submitJobs: Array<Promise<void>> = [];
    for (const a of attempts) {
      for (let q = 0; q < QUESTIONS; q += 1) {
        const isCorrect = (a.idx + q) % 3 !== 0; // deterministic expected score check
        const selectedOptionIndex = isCorrect ? q % 4 : (q + 1) % 4;
        const idemKey = `idem_${a.userId}_${q + 1}`;
        submitJobs.push(
          (async () => {
            const t0 = performance.now();
            try {
              const res = await submitResponseD1(db, {
                quizId,
                sessionId,
                attemptId: a.attemptId,
                userId: a.userId,
                questionId: `q_${q + 1}`,
                selectedOptionIndex,
                idempotencyKey: idemKey,
                now: now + 1000 + q * 500 + a.idx * 5,
              });
              if (res.duplicate) duplicateCount += 1;
            } catch {
              failedCount += 1;
            } finally {
              submitLatencies.push(performance.now() - t0);
            }
          })()
        );
      }
      // Inject 1 duplicate replay per participant (100 total replays)
      submitJobs.push(
        (async () => {
          const res = await submitResponseD1(db, {
            quizId,
            sessionId,
            attemptId: a.attemptId,
            userId: a.userId,
            questionId: 'q_1',
            selectedOptionIndex: 0,
            idempotencyKey: `idem_${a.userId}_1`,
            now: now + 2000,
          });
          if (res.duplicate) duplicateCount += 1;
        })()
      );
    }

    await Promise.all(submitJobs);
    assert.equal(failedCount, 0);

    // 5. Simultaneous finalization of all 100 attempts
    const finalizeLatencies: number[] = [];
    await Promise.all(
      attempts.map(async (a) => {
        const t0 = performance.now();
        await finalizeAttemptD1(db, {
          quizId,
          sessionId,
          attemptId: a.attemptId,
          userId: a.userId,
          now: now + 60_000,
        });
        finalizeLatencies.push(performance.now() - t0);
      })
    );

    // 6. Verify zero lost responses and zero duplicate rows in SQLite
    const countRow = await db
      .prepare('SELECT COUNT(*) AS cnt FROM quiz_responses WHERE quiz_id = ?')
      .bind(quizId)
      .first<{ cnt: number }>();
    assert.equal(Number(countRow?.cnt), PARTICIPANTS * QUESTIONS);

    // 7. Calculate authoritative results + verify scoring math & leaderboard reads
    const scoringStart = performance.now();
    const calc = await calculateAndSaveResultsD1(db, {
      quizId,
      questions,
      answerKeys,
      scoring: makeConfig().scoring,
      defaultQuestionTimerSeconds: 30,
      now: now + 65_000,
    });
    const scoringMs = performance.now() - scoringStart;
    assert.equal(calc.results.length, PARTICIPANTS);

    // Check participant 1 exact score: correct when (0 + q) % 3 !== 0 => 20 correct (+80), 10 wrong (-10) => 70
    const p1 = calc.results.find((r) => r.user_id === 'p_001');
    assert.equal(p1?.correct_count, 20);
    assert.equal(p1?.incorrect_count, 10);
    assert.equal(p1?.total_score, 70);

    const lbLatencies: number[] = [];
    const lbReads = await Promise.all(
      Array.from({ length: 50 }, async () => {
        const t0 = performance.now();
        const rows = await getLeaderboardD1(db, { quizId, limit: 25, offset: 0 });
        lbLatencies.push(performance.now() - t0);
        return rows;
      })
    );
    assert.ok(lbReads.every((rows) => rows.length === 25));

    const exported = await exportQuizResultsRowsD1(db, { quizId });
    assert.equal(exported.length, PARTICIPANTS);

    startLatencies.sort((a, b) => a - b);
    submitLatencies.sort((a, b) => a - b);
    finalizeLatencies.sort((a, b) => a - b);
    lbLatencies.sort((a, b) => a - b);

    console.log(
      '[D1_LOAD_TEST_SUMMARY]',
      JSON.stringify({
        runtime: 'node:sqlite in-memory (local SQLite engine, NOT remote Cloudflare D1 edge)',
        participants: PARTICIPANTS,
        questionsPerParticipant: QUESTIONS,
        totalUniqueResponses: Number(countRow?.cnt),
        duplicateReplaysHandled: duplicateCount,
        failedRequests: failedCount,
        startMs: { p50: percentile(startLatencies, 50), p95: percentile(startLatencies, 95), p99: percentile(startLatencies, 99) },
        submitMs: { p50: percentile(submitLatencies, 50), p95: percentile(submitLatencies, 95), p99: percentile(submitLatencies, 99) },
        finalizeMs: { p50: percentile(finalizeLatencies, 50), p95: percentile(finalizeLatencies, 95), p99: percentile(finalizeLatencies, 99) },
        leaderboardReadMs: { p50: percentile(lbLatencies, 50), p95: percentile(lbLatencies, 95), p99: percentile(lbLatencies, 99) },
        calculateAllResultsMs: Number(scoringMs.toFixed(3)),
      })
    );
  } finally {
    raw.close();
  }
});

test('D1 security hardening blocks cross-quiz session joins, paused submissions, invalid option types, closed enrollments, and unapproved my-result access', async () => {
  const { db, raw } = createSqliteD1Adapter(true);
  const store = new MockFirestoreStore();
  const now = 1_760_000_000_000;
  try {
    const draftQuiz = makeQuiz('qz_draft', ['qm_1']);
    draftQuiz.status = 'DRAFT';
    draftQuiz.registrationOpen = false;
    await store.setDoc('quizzes/qz_draft', draftQuiz as unknown as Record<string, unknown>);

    const liveQuiz = makeQuiz('qz_live', ['qm_1']);
    liveQuiz.config.leaderboardEnabled = false;
    await store.setDoc('quizzes/qz_live', liveQuiz as unknown as Record<string, unknown>);

    const envWithDb: WorkerEnv = { FIREBASE_PROJECT_ID: 'p', FIREBASE_DATABASE_ID: 'd', QUIZ_DB: db };
    const participant = makeActor('u_part', 'PARTICIPANT', now);
    const qm = makeActor('qm_1', 'QUIZ_MASTER', now);

    // Closed/draft enrollment rejected
    await assert.rejects(
      () =>
        handleD1Enroll({
          env: envWithDb,
          store,
          actor: participant,
          quizId: 'qz_draft',
          body: {},
          now,
        }),
      /not currently open/i
    );

    // Cross-quiz session join rejected
    await upsertQuizSessionD1(db, {
      sessionId: 'sess_live_only',
      quizId: 'qz_live',
      mode: 'INDIVIDUAL',
      status: 'PAUSED',
      createdBy: 'qm_1',
      now,
    });
    await assert.rejects(
      () =>
        joinSessionParticipantD1(db, {
          quizId: 'qz_draft',
          sessionId: 'sess_live_only',
          userId: 'u_part',
          role: 'PARTICIPANT',
          now,
        }),
      /not found for this quiz/i
    );

    const attempt = await startOrRecoverAttemptD1(db, {
      quizId: 'qz_live',
      sessionId: 'sess_live_only',
      userId: 'u_part',
      questionOrder: ['q_1'],
      optionMaps: {},
      durationMinutes: 15,
      now,
    });

    // Empty string / string / float option indices rejected (never coerced to 0)
    await assert.rejects(
      () =>
        handleD1SubmitResponse({
          env: envWithDb,
          actor: participant,
          quizId: 'qz_live',
          sessionId: 'sess_live_only',
          body: { attemptId: attempt.attempt.attemptId, questionId: 'q_1', selectedOptionIndex: '' },
          now,
        }),
      /non-negative integer/i
    );
    await assert.rejects(
      () =>
        handleD1SubmitResponse({
          env: envWithDb,
          actor: participant,
          quizId: 'qz_live',
          sessionId: 'sess_live_only',
          body: { attemptId: attempt.attempt.attemptId, questionId: 'q_1', selectedOptionIndex: 1.5 },
          now,
        }),
      /non-negative integer/i
    );

    // Paused INDIVIDUAL session rejects submissions
    await assert.rejects(
      () =>
        submitResponseD1(db, {
          quizId: 'qz_live',
          sessionId: 'sess_live_only',
          attemptId: attempt.attempt.attemptId,
          userId: 'u_part',
          questionId: 'q_1',
          selectedOptionIndex: 0,
          now: now + 1000,
        }),
      /paused/i
    );

    // Leaderboard disabled blocks participants
    await assert.rejects(
      () =>
        handleD1Leaderboard({
          env: envWithDb,
          store,
          actor: participant,
          quizId: 'qz_live',
          url: new URL('https://worker.test/api/d1/quizzes/qz_live/leaderboard'),
        }),
      /disabled/i
    );

    // Unapproved result cannot be viewed by participant, CAN be viewed by assigned QM
    const { questions, answerKeys } = makeQuestionsAndKeys(1, 'qz_live');
    await calculateAndSaveResultsD1(db, {
      quizId: 'qz_live',
      questions,
      answerKeys,
      scoring: liveQuiz.config.scoring,
      defaultQuestionTimerSeconds: 30,
      approvalStatus: 'AWAITING_APPROVAL',
      now: now + 2000,
    });
    await assert.rejects(
      () =>
        handleD1MyResult({
          env: envWithDb,
          store,
          actor: participant,
          quizId: 'qz_live',
        }),
      /not been published/i
    );
    const qmLb = await handleD1Leaderboard({
      env: envWithDb,
      store,
      actor: qm,
      quizId: 'qz_live',
      url: new URL('https://worker.test/api/d1/quizzes/qz_live/leaderboard'),
    });
    assert.equal((qmLb.leaderboard as unknown[]).length, 1);
  } finally {
    raw.close();
  }
});

test('provision-d1.mjs generates isolated ephemeral staging Wrangler config, validates UUIDs, and blocks unapproved production runs', async () => {
  const mod = (await import('../scripts/provision-d1.mjs')) as {
    generateEphemeralWranglerConfig: (opts: {
      env: string;
      databaseId: string;
      baseTomlText: string;
      mainPath?: string;
      migrationsDir?: string;
    }) => string;
    hasRealProductionD1Binding: (tomlText: string) => boolean;
    parseArgs: (argv: string[]) => { env: string; operation: string; deployWorker: boolean };
    validateUuid: (uuid: string) => string;
  };

  const baseToml = fs.readFileSync(path.resolve('worker/wrangler.toml'), 'utf8');
  assert.equal(mod.hasRealProductionD1Binding(baseToml), false);

  assert.throws(() => mod.validateUuid('not-a-uuid'));
  assert.throws(() => mod.validateUuid('<REAL_STAGING_D1_UUID>'));
  assert.throws(() => mod.parseArgs(['--env', 'production', '--operation', 'migrate-and-verify']));

  const testUuid = '12345678-1234-4234-8234-123456789abc';
  const stagingToml = mod.generateEphemeralWranglerConfig({
    env: 'staging',
    databaseId: testUuid,
    baseTomlText: baseToml,
    mainPath: '/abs/worker/src/index.ts',
    migrationsDir: '/abs/worker/migrations',
  });
  assert.ok(stagingToml.includes('name = "ima-msn-quiz-api-staging"'));
  assert.ok(stagingToml.includes('QUIZ_DB_MODE = "d1"'));
  assert.ok(stagingToml.includes('binding = "QUIZ_DB"'));
  assert.ok(stagingToml.includes('database_name = "ima-msn-quiz-db-staging"'));
  assert.ok(stagingToml.includes(`database_id = "${testUuid}"`));
  assert.ok(stagingToml.includes('migrations_dir = "/abs/worker/migrations"'));
  assert.equal(mod.hasRealProductionD1Binding(stagingToml), true); // top-level ephemeral config has real UUID
});

test('provision-d1.mjs enforces validated APAC placement on new DB creation without silent fallback or recreating existing DBs', async () => {
  const mod = (await import('../scripts/provision-d1.mjs')) as {
    DEFAULT_D1_LOCATION: string;
    SUPPORTED_D1_LOCATIONS: string[];
    validateLocation: (location: string) => string;
    parseArgs: (
      argv: string[],
      envVars?: Record<string, string | undefined>
    ) => { env: string; operation: string; location: string; deployWorker: boolean };
    ensureDatabase: (
      databaseName: string,
      allowCreate: boolean,
      options?: {
        location?: string;
        runWranglerFn?: (args: string[], capture?: boolean) => string;
        logFn?: (msg: string) => void;
      }
    ) => {
      uuid: string;
      created: boolean;
      requestedLocation: string;
      placementApplied: boolean;
    };
  };

  assert.equal(mod.DEFAULT_D1_LOCATION, 'apac');
  for (const hint of ['weur', 'eeur', 'apac', 'oc', 'wnam', 'enam']) {
    assert.equal(mod.validateLocation(hint.toUpperCase()), hint);
  }
  for (const bad of ['', 'mumbai', 'india', 'in', 'ap-south-1', 'auto']) {
    assert.throws(() => mod.validateLocation(bad), /Unsupported Cloudflare D1 placement hint/i);
  }

  // parseArgs defaults to apac, respects D1_LOCATION, lets --location override, and rejects bad values
  assert.equal(mod.parseArgs(['--env', 'staging'], {}).location, 'apac');
  assert.equal(mod.parseArgs(['--env', 'staging'], { D1_LOCATION: 'weur' }).location, 'weur');
  assert.equal(
    mod.parseArgs(['--env', 'staging', '--location', 'apac'], { D1_LOCATION: 'weur' }).location,
    'apac'
  );
  assert.throws(() => mod.parseArgs(['--env', 'staging', '--location', 'mumbai'], {}));
  assert.throws(() => mod.parseArgs(['--env', 'staging'], { D1_LOCATION: 'india' }));
  assert.throws(() => mod.parseArgs(['--env', 'staging', '--location'], {}));
  assert.throws(() => mod.parseArgs(['--env', 'production', '--location', 'apac'], {}));

  const newUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const existingUuid = '11111111-2222-4333-8444-555555555555';
  const logs: string[] = [];

  // 1. provision-and-deploy creates missing database WITH --location apac
  const createCalls: string[][] = [];
  let createdFlag = false;
  const createdRes = mod.ensureDatabase('ima-msn-quiz-db-staging', true, {
    location: 'apac',
    logFn: (m) => logs.push(m),
    runWranglerFn: (args) => {
      createCalls.push(args);
      if (args[0] === 'd1' && args[1] === 'list') {
        return JSON.stringify(
          createdFlag ? [{ name: 'ima-msn-quiz-db-staging', uuid: newUuid }] : []
        );
      }
      if (args[0] === 'd1' && args[1] === 'create') {
        createdFlag = true;
        return '';
      }
      throw new Error(`Unexpected wrangler call: ${args.join(' ')}`);
    },
  });
  assert.deepEqual(createCalls[1], ['d1', 'create', 'ima-msn-quiz-db-staging', '--location', 'apac']);
  assert.deepEqual(createdRes, {
    uuid: newUuid,
    created: true,
    requestedLocation: 'apac',
    placementApplied: true,
  });

  // 2. Rejected placement MUST fail clearly and NOT fall back to `d1 create <name>` without --location
  const fallbackCalls: string[][] = [];
  assert.throws(
    () =>
      mod.ensureDatabase('ima-msn-quiz-db-staging', true, {
        location: 'apac',
        logFn: () => {},
        runWranglerFn: (args) => {
          fallbackCalls.push(args);
          if (args[0] === 'd1' && args[1] === 'list') return '[]';
          throw new Error('Cloudflare rejected placement');
        },
      }),
    /Refusing to fall back to automatic placement/i
  );
  assert.equal(fallbackCalls.filter((c) => c[1] === 'create').length, 1);
  assert.ok(fallbackCalls[1].includes('--location'));

  // 3. Existing database is reused and NOT recreated or moved
  const reuseCalls: string[][] = [];
  const reusedRes = mod.ensureDatabase('ima-msn-quiz-db-staging', true, {
    location: 'apac',
    logFn: () => {},
    runWranglerFn: (args) => {
      reuseCalls.push(args);
      if (args[0] === 'd1' && args[1] === 'list') {
        return JSON.stringify([{ name: 'ima-msn-quiz-db-staging', uuid: existingUuid }]);
      }
      throw new Error(`Should not invoke: ${args.join(' ')}`);
    },
  });
  assert.equal(reuseCalls.length, 1);
  assert.deepEqual(reusedRes, {
    uuid: existingUuid,
    created: false,
    requestedLocation: 'apac',
    placementApplied: false,
  });

  // 4. verify-only and migrate-and-verify (allowCreate=false) NEVER create a missing database
  for (const op of ['verify-only', 'migrate-and-verify']) {
    const parsed = mod.parseArgs(['--env', 'staging', '--operation', op], { D1_LOCATION: 'apac' });
    const allowCreate = parsed.operation === 'provision-and-deploy';
    assert.equal(allowCreate, false);
    const guardCalls: string[][] = [];
    assert.throws(
      () =>
        mod.ensureDatabase('ima-msn-quiz-db-staging', allowCreate, {
          location: parsed.location,
          logFn: () => {},
          runWranglerFn: (args) => {
            guardCalls.push(args);
            return '[]';
          },
        }),
      /does not exist yet/i
    );
    assert.equal(guardCalls.filter((c) => c[1] === 'create').length, 0);
  }
});


