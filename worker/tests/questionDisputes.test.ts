// ============================================================================
// QUESTION DISPUTE RESOLUTION TESTS (DISREGARD, RESTORE, UPDATE_KEY & RBAC)
// ============================================================================

import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_INTEGRITY_POLICY } from '../../shared/integrity';
import type {
  AnswerKeyRecord,
  LiveLeaderboardEntry,
  LiveQuizSessionState,
  ParticipantProfile,
  QuestionPublic,
  QuizEvent,
  RegistrationRecord,
} from '../../shared/types';
import {
  handleJoinLiveQuiz,
  handleLiveHostAction,
  handleSubmitLiveAnswer,
} from '../src/handlers/liveHandlers';
import type { AuthenticatedActor } from '../src/types';
import { MockFirestoreStore } from './mockStore';

function makeActor(
  uid: string,
  role: 'ADMIN' | 'QUIZ_MASTER' | 'PARTICIPANT',
  now: number,
  name?: string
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
      fullName: name ?? `Actor ${uid}`,
      role,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
  };
}

function seedLiveDisputeFixture(store: MockFirestoreStore, now: number) {
  const quizId = 'quiz_dispute_1';
  const quiz: QuizEvent = {
    id: quizId,
    title: 'Dispute Resolution Live Quiz',
    shortDescription: 'Test',
    detailedDescription: 'Test',
    organizingCommittee: 'IMA MSN',
    category: 'General Medicine',
    competitionScope: 'NATIONAL_COUNCIL',
    eligibilityCriteria: 'MBBS',
    targetAudience: 'Students',
    collegeRestrictions: '',
    yearRestrictions: '',
    registrationOpensAt: '',
    registrationClosesAt: '',
    registrationOpen: true,
    quizStartsAt: new Date(now).toISOString(),
    durationMinutes: 10,
    participantCapacity: 100,
    contactName: 'Coord',
    contactEmail: 'coord@imamsn.org',
    contactPhone: '9999999999',
    instructions: 'Follow rules.',
    termsAndConditions: 'Terms.',
    flyer: null,
    status: 'READY',
    resultApprovalStatus: 'NOT_PREPARED',
    assignedQuizMasterIds: ['qm_1'],
    registeredCount: 2,
    questionCount: 2,
    activeSessionCount: 0,
    submittedSessionCount: 0,
    config: {
      mode: 'SYNCHRONIZED',
      totalDurationSeconds: 600,
      defaultQuestionTimerSeconds: 45,
      randomizeQuestions: false,
      randomizeOptions: false,
      allowRevisiting: true,
      autoSubmitOnDeadline: true,
      answerDisclosurePolicy: 'AFTER_RESULT_APPROVAL',
      showScoreAfterApproval: true,
      showLiveLeaderboard: true,
      leaderboardEnabled: true,
      tieBreakers: ['TOTAL_RESPONSE_TIME_ASC', 'CORRECT_COUNT_DESC'],
      scoring: {
        defaultCorrectMarks: 4,
        defaultIncorrectMarks: 0,
        negativeMarkingEnabled: true,
        negativeMarkValue: 1,
        timeBonusEnabled: false,
        timeBonusFormula: 'LINEAR_DECAY',
        minScoreLimit: -5,
        maxScoreLimit: null,
      },
      integrityPolicy: { ...DEFAULT_INTEGRITY_POLICY },
      synchronizedCurrentQuestionIndex: 0,
      synchronizedQuestionStartedAt: null,
    },
    startedAt: null,
    pausedAt: null,
    endedAt: null,
    createdBy: 'admin_1',
    createdAt: now,
    updatedAt: now,
  };

  store.seedDoc(`quizzes/${quizId}`, quiz as unknown as Record<string, unknown>);

  const q1: QuestionPublic = {
    id: 'q_1',
    quizId,
    orderIndex: 0,
    stem: 'Which vitamin prevents scurvy?',
    options: ['Vitamin A', 'Vitamin C', 'Vitamin D', 'Vitamin K'],
    marks: 4,
    timerSeconds: 45,
    createdBy: 'qm_1',
    createdAt: now,
    updatedAt: now,
  };
  const k1: AnswerKeyRecord = {
    id: 'q_1',
    quizId,
    questionId: 'q_1',
    correctOptionIndex: 1,
    explanation: 'Vitamin C prevents scurvy.',
    updatedBy: 'qm_1',
    updatedAt: now,
  };

  const q2: QuestionPublic = {
    id: 'q_2',
    quizId,
    orderIndex: 1,
    stem: 'Disputed key question?',
    options: ['Option A', 'Option B', 'Option C', 'Option D'],
    marks: 4,
    timerSeconds: 45,
    createdBy: 'qm_1',
    createdAt: now,
    updatedAt: now,
  };
  const k2: AnswerKeyRecord = {
    id: 'q_2',
    quizId,
    questionId: 'q_2',
    correctOptionIndex: 0,
    explanation: 'Initial key A.',
    updatedBy: 'qm_1',
    updatedAt: now,
  };

  store.seedDoc('questions/q_1', q1 as unknown as Record<string, unknown>);
  store.seedDoc('answer_keys/q_1', k1 as unknown as Record<string, unknown>);
  store.seedDoc('questions/q_2', q2 as unknown as Record<string, unknown>);
  store.seedDoc('answer_keys/q_2', k2 as unknown as Record<string, unknown>);

  for (const [uid, name] of [
    ['p1', 'Dr. Alice'],
    ['p2', 'Dr. Bob'],
  ]) {
    const profile: ParticipantProfile = {
      id: uid,
      uid,
      participantId: `IMAMSN-2026-${uid.toUpperCase()}`,
      fullName: name,
      email: `${uid}@imamsn.org`,
      mobileNumber: '9876543210',
      college: 'GMC',
      batchYear: '2024',
      state: 'Gujarat',
      phoneVerified: false,
      registrationCount: 1,
      sessionCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    const reg: RegistrationRecord = {
      id: `${quizId}_${uid}`,
      quizId,
      userId: uid,
      participantId: profile.participantId,
      fullName: name,
      email: profile.email,
      mobileNumber: profile.mobileNumber,
      college: profile.college,
      batchYear: profile.batchYear,
      state: profile.state,
      status: 'REGISTERED',
      registeredAt: now,
    };
    store.seedDoc(`participants/${uid}`, profile as unknown as Record<string, unknown>);
    store.seedDoc(`registrations/${reg.id}`, reg as unknown as Record<string, unknown>);
  }

  return { quizId };
}

test('RESOLVE_QUESTION_DISPUTE supports UPDATE_KEY re-grading, DISREGARD, RESTORE, and published-result RBAC', async () => {
  const now = 1_700_000_000_000;
  const store = new MockFirestoreStore();
  const { quizId } = seedLiveDisputeFixture(store, now);

  const qm = makeActor('qm_1', 'QUIZ_MASTER', now, 'Prof. Host');
  const admin = makeActor('admin_1', 'ADMIN', now, 'National Admin');
  const p1 = makeActor('p1', 'PARTICIPANT', now, 'Dr. Alice');
  const p2 = makeActor('p2', 'PARTICIPANT', now, 'Dr. Bob');

  await handleLiveHostAction({
    store,
    actor: qm,
    quizId,
    body: { action: 'START_LIVE_QUIZ' },
    now,
  });

  const join1 = await handleJoinLiveQuiz({ store, actor: p1, quizId, body: {}, now: now + 100 });
  const join2 = await handleJoinLiveQuiz({ store, actor: p2, quizId, body: {}, now: now + 150 });

  // Release Q1 -> both answer correctly (+4)
  await handleLiveHostAction({
    store,
    actor: qm,
    quizId,
    body: { action: 'RELEASE_QUESTION', questionIndex: 0 },
    now: now + 1000,
  });
  await handleSubmitLiveAnswer({
    store,
    actor: p1,
    quizId,
    body: { questionId: 'q_1', selectedOptionIndex: 1, sessionId: join1.sessionId },
    now: now + 3000,
  });
  await handleSubmitLiveAnswer({
    store,
    actor: p2,
    quizId,
    body: { questionId: 'q_1', selectedOptionIndex: 1, sessionId: join2.sessionId },
    now: now + 4000,
  });

  // Release Q2 (initial key A=0) -> p1 picks B (1), p2 picks A (0)
  await handleLiveHostAction({
    store,
    actor: qm,
    quizId,
    body: { action: 'RELEASE_QUESTION', questionIndex: 1 },
    now: now + 5000,
  });
  await handleSubmitLiveAnswer({
    store,
    actor: p1,
    quizId,
    body: { questionId: 'q_2', selectedOptionIndex: 1, sessionId: join1.sessionId },
    now: now + 7000,
  });
  await handleSubmitLiveAnswer({
    store,
    actor: p2,
    quizId,
    body: { questionId: 'q_2', selectedOptionIndex: 0, sessionId: join2.sessionId },
    now: now + 8000,
  });

  await handleLiveHostAction({
    store,
    actor: qm,
    quizId,
    body: { action: 'REVEAL_ANSWER', showExplanation: true },
    now: now + 9000,
  });

  const beforeBoard = (
    await store.getDoc<{ entries: LiveLeaderboardEntry[] }>(`live_leaderboards/${quizId}`)
  )?.data.entries;
  assert.equal(beforeBoard?.find((e) => e.userId === 'p2')?.totalScore, 8);
  assert.equal(beforeBoard?.find((e) => e.userId === 'p1')?.totalScore, 3);

  // 1. UPDATE_KEY: change Q2 key from A(0) -> B(1), re-grade existing responses & update revealed answer
  await handleLiveHostAction({
    store,
    actor: qm,
    quizId,
    body: {
      action: 'RESOLVE_QUESTION_DISPUTE',
      questionId: 'q_2',
      mode: 'UPDATE_KEY',
      correctOptionIndex: 1,
      explanation: 'Updated key B after review.',
      disputeNote: 'Typo in key.',
    },
    now: now + 10_000,
  });

  const liveAfterKey = (
    await store.getDoc<LiveQuizSessionState>(`live_sessions/${quizId}`)
  )?.data;
  assert.equal(liveAfterKey?.revealedAnswerData?.correctOptionIndex, 1);

  const afterKeyBoard = (
    await store.getDoc<{ entries: LiveLeaderboardEntry[] }>(`live_leaderboards/${quizId}`)
  )?.data.entries;
  assert.equal(afterKeyBoard?.find((e) => e.userId === 'p1')?.totalScore, 8);
  assert.equal(afterKeyBoard?.find((e) => e.userId === 'p2')?.totalScore, 3);

  // 2. DISREGARD Q2 -> both players revert to Q1-only (+4 each, maxPossibleScore = 4)
  await handleLiveHostAction({
    store,
    actor: qm,
    quizId,
    body: {
      action: 'RESOLVE_QUESTION_DISPUTE',
      questionId: 'q_2',
      mode: 'DISREGARD',
      disputeNote: 'Dropped due to ambiguity.',
    },
    now: now + 11_000,
  });

  const afterDisregardBoard = (
    await store.getDoc<{ entries: LiveLeaderboardEntry[] }>(`live_leaderboards/${quizId}`)
  )?.data.entries;
  assert.equal(afterDisregardBoard?.find((e) => e.userId === 'p1')?.totalScore, 4);
  assert.equal(afterDisregardBoard?.find((e) => e.userId === 'p2')?.totalScore, 4);
  assert.equal(afterDisregardBoard?.find((e) => e.userId === 'p1')?.maxPossibleScore, 4);

  // 3. RESTORE Q2 -> re-graded scores with key B return losslessly
  await handleLiveHostAction({
    store,
    actor: qm,
    quizId,
    body: {
      action: 'RESOLVE_QUESTION_DISPUTE',
      questionId: 'q_2',
      mode: 'RESTORE',
    },
    now: now + 12_000,
  });

  const afterRestoreBoard = (
    await store.getDoc<{ entries: LiveLeaderboardEntry[] }>(`live_leaderboards/${quizId}`)
  )?.data.entries;
  assert.equal(afterRestoreBoard?.find((e) => e.userId === 'p1')?.totalScore, 8);
  assert.equal(afterRestoreBoard?.find((e) => e.userId === 'p2')?.totalScore, 3);
  assert.equal(afterRestoreBoard?.find((e) => e.userId === 'p1')?.maxPossibleScore, 8);

  // 4. Published results lock out non-Admin Quiz Master, Admin remains permitted
  const existingQuiz = (await store.getDoc<QuizEvent>(`quizzes/${quizId}`))!.data;
  store.seedDoc(`quizzes/${quizId}`, {
    ...existingQuiz,
    resultApprovalStatus: 'APPROVED_PUBLISHED',
  } as unknown as Record<string, unknown>);

  await assert.rejects(
    () =>
      handleLiveHostAction({
        store,
        actor: qm,
        quizId,
        body: {
          action: 'RESOLVE_QUESTION_DISPUTE',
          questionId: 'q_2',
          mode: 'DISREGARD',
        },
        now: now + 13_000,
      }),
    /already published/i
  );

  await handleLiveHostAction({
    store,
    actor: admin,
    quizId,
    body: {
      action: 'RESOLVE_QUESTION_DISPUTE',
      questionId: 'q_2',
      mode: 'DISREGARD',
      disputeNote: 'Final admin override.',
    },
    now: now + 14_000,
  });

  const finalQ2 = (await store.getDoc<QuestionPublic>('questions/q_2'))?.data;
  assert.equal(finalQ2?.isDisregarded, true);
});
