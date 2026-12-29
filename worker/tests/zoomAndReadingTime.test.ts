// ============================================================================
// INTEGRATION & SECURITY TESTS: QUESTION READING TIME + ZOOM MEDIA CONTROLLER
// Verifies server-authoritative reading phase sync, pause/resume invariants,
// premature submission rejection (409), concurrent submits, Zoom HS256 JWT
// endpoint security & role capping, and honest Zoom adapter behavior.
// ============================================================================

import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';
import { DEFAULT_INTEGRITY_POLICY } from '../../shared/integrity';
import type {
  AnswerKeyRecord,
  ExaminationConfig,
  LiveQuizSessionState,
  LiveResponseRecord,
  PublicUser,
  QuestionPublic,
  QuizEvent,
  RegistrationRecord,
} from '../../shared/types';
import {
  createZoomMediaController,
  createZoomMeetingSdkComponentAdapter,
  createZoomVideoSdkAdapter,
  getZoomMinimizedLabel,
  type ZoomMeetingComponentClientLike,
  type ZoomVideoClientLike,
} from '../../src/lib/zoomMediaController';
import { bytesToBase64Url, decodeJwtPart } from '../src/auth/firebaseAuth';
import { handleLiveHostAction, handleSubmitLiveAnswer } from '../src/handlers/liveHandlers';
import { createWorkerFetchHandler } from '../src/router';
import type { AuthenticatedActor, WorkerEnv } from '../src/types';
import { WorkerHttpError } from '../src/utils/errors';
import { MockFirestoreStore } from './mockStore';

const PROJECT_ID = 'ima-msn-national';
const DATABASE_ID = 'test-db';
const ALLOWED_ORIGIN = 'https://ima-msn-national.web.app';
const TEST_KID = 'zoom-rt-kid-1';

const BASE_ENV: WorkerEnv = {
  FIREBASE_PROJECT_ID: PROJECT_ID,
  FIREBASE_DATABASE_ID: DATABASE_ID,
  ALLOWED_ORIGINS: `${ALLOWED_ORIGIN},http://localhost:3000`,
};

async function createEphemeralRsaKeys() {
  const pair = await webcrypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );
  return {
    privateKey: pair.privateKey,
    resolvePublicKey: async (kid: string) => (kid === TEST_KID ? pair.publicKey : null),
  };
}

async function mintFirebaseToken(
  privateKey: CryptoKey,
  uid: string,
  email: string,
  nowSec: number
): Promise<string> {
  const enc = new TextEncoder();
  const h = bytesToBase64Url(
    enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: TEST_KID }))
  );
  const p = bytesToBase64Url(
    enc.encode(
      JSON.stringify({
        iss: `https://securetoken.google.com/${PROJECT_ID}`,
        aud: PROJECT_ID,
        sub: uid,
        user_id: uid,
        email,
        email_verified: true,
        iat: nowSec - 10,
        auth_time: nowSec - 10,
        exp: nowSec + 3600,
        firebase: { sign_in_provider: 'google.com' },
      })
    )
  );
  const input = `${h}.${p}`;
  const sig = await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, enc.encode(input));
  return `${input}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

function makeConfig(overrides: Partial<ExaminationConfig> = {}): ExaminationConfig {
  return {
    mode: 'SYNCHRONIZED',
    totalDurationSeconds: 180,
    defaultQuestionTimerSeconds: 30,
    readingTimeSeconds: 0,
    randomizeQuestions: false,
    randomizeOptions: false,
    allowRevisiting: true,
    autoSubmitOnDeadline: true,
    answerDisclosurePolicy: 'AFTER_RESULT_APPROVAL',
    showScoreAfterApproval: true,
    showLiveLeaderboard: false,
    leaderboardEnabled: true,
    tieBreakers: ['TOTAL_RESPONSE_TIME_ASC'],
    scoring: {
      defaultCorrectMarks: 10,
      defaultIncorrectMarks: 0,
      negativeMarkingEnabled: false,
      negativeMarkValue: 0,
      timeBonusEnabled: true,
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

function seedFixture(readingTimeSeconds: 0 | 3 | 5, now: number) {
  const store = new MockFirestoreStore();
  const qmUser: PublicUser = {
    id: 'qm_1',
    uid: 'qm_1',
    email: 'qm@imamsn.org',
    fullName: 'Dr. Host',
    role: 'QUIZ_MASTER',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  const adminUser: PublicUser = {
    id: 'admin_1',
    uid: 'admin_1',
    email: 'admin@imamsn.org',
    fullName: 'National Admin',
    role: 'ADMIN',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
  const p1User: PublicUser = {
    id: 'p1',
    uid: 'p1',
    email: 'p1@med.edu',
    fullName: 'Participant One',
    role: 'PARTICIPANT',
    isActive: true,
    participantId: 'MSN-2026-0001',
    createdAt: now,
    updatedAt: now,
  };
  const p2User: PublicUser = {
    ...p1User,
    id: 'p2',
    uid: 'p2',
    email: 'p2@med.edu',
    fullName: 'Participant Two',
    participantId: 'MSN-2026-0002',
  };
  const outsiderUser: PublicUser = {
    ...p1User,
    id: 'p_out',
    uid: 'p_out',
    email: 'out@med.edu',
    fullName: 'Unregistered Student',
    participantId: 'MSN-2026-0099',
  };

  for (const u of [qmUser, adminUser, p1User, p2User, outsiderUser]) {
    store.seedDoc(`users/${u.uid}`, u as unknown as Record<string, unknown>);
  }

  const quiz: QuizEvent = {
    id: 'quiz_rt',
    title: 'Live Reading Time Quiz',
    shortDescription: 'Test',
    organizingCommittee: 'IMA MSN',
    category: 'Cardiology',
    competitionScope: 'NATIONAL_COUNCIL',
    eligibilityCriteria: 'MBBS',
    targetAudience: 'MBBS',
    collegeRestrictions: 'All',
    yearRestrictions: 'All',
    registrationOpensAt: '',
    registrationClosesAt: '',
    registrationOpen: true,
    quizStartsAt: '',
    durationMinutes: 10,
    participantCapacity: 100,
    registeredCount: 2,
    questionCount: 1,
    activeSessionCount: 0,
    submittedSessionCount: 0,
    contactName: 'Host',
    contactEmail: 'host@imamsn.org',
    contactPhone: '',
    instructions: 'Follow rules',
    termsAndConditions: 'Standard',
    flyer: null,
    status: 'LIVE',
    resultApprovalStatus: 'NOT_PREPARED',
    assignedQuizMasterIds: ['qm_1'],
    config: makeConfig({ readingTimeSeconds }),
    startedAt: now - 10_000,
    pausedAt: null,
    endedAt: null,
    createdBy: 'admin_1',
    createdAt: now - 20_000,
    updatedAt: now - 10_000,
  };
  store.seedDoc(`quizzes/${quiz.id}`, quiz as unknown as Record<string, unknown>);

  const q1: QuestionPublic = {
    id: 'q_rt_1',
    quizId: quiz.id,
    orderIndex: 0,
    stem: 'Which artery supplies the SA node in most people?',
    options: ['Right coronary artery', 'LCX', 'LAD', 'PDA'],
    marks: 10,
    timerSeconds: 30,
    createdBy: 'qm_1',
    createdAt: now - 20_000,
    updatedAt: now - 20_000,
  };
  const key1: AnswerKeyRecord = {
    id: 'q_rt_1',
    questionId: 'q_rt_1',
    quizId: quiz.id,
    correctOptionIndex: 0,
    explanation: 'RCA supplies the SA node in ~60% of individuals.',
    updatedBy: 'qm_1',
    updatedAt: now - 20_000,
  };
  store.seedDoc(`questions/${q1.id}`, q1 as unknown as Record<string, unknown>);
  store.seedDoc(`answer_keys/${key1.id}`, key1 as unknown as Record<string, unknown>);

  for (const p of [p1User, p2User]) {
    const reg: RegistrationRecord = {
      id: `${quiz.id}_${p.uid}`,
      quizId: quiz.id,
      userId: p.uid,
      participantId: p.participantId ?? p.uid,
      fullName: p.fullName,
      email: p.email,
      college: 'AIIMS',
      batchYear: '2023',
      state: 'Delhi',
      status: 'REGISTERED',
      registeredAt: now - 15_000,
    };
    store.seedDoc(`registrations/${reg.id}`, reg as unknown as Record<string, unknown>);
  }

  const actor = (u: PublicUser): AuthenticatedActor => ({
    uid: u.uid,
    email: u.email,
    emailVerified: true,
    role: u.role,
    isSuperAdmin: u.role === 'ADMIN',
    user: u,
  });

  return {
    store,
    quiz,
    qmActor: actor(qmUser),
    adminActor: actor(adminUser),
    p1Actor: actor(p1User),
    p2Actor: actor(p2User),
    outsiderActor: actor(outsiderUser),
  };
}

test('Reading time 3s & 5s: release sets server timestamps, rejects premature submit with 409, and records answering duration excluding reading phase', async () => {
  const t0 = 1_750_000_000_000;
  const { store, quiz, qmActor, p1Actor, p2Actor } = seedFixture(5, t0);

  // Host releases question at t0
  const released = await handleLiveHostAction({
    store,
    actor: qmActor,
    quizId: quiz.id,
    body: { action: 'RELEASE_QUESTION', questionIndex: 0 },
    now: t0,
  });
  assert.equal(released.liveState.readingDurationSeconds, 5);
  assert.equal(released.liveState.readingStartedAt, t0);
  assert.equal(released.liveState.readingEndsAt, t0 + 5_000);
  assert.equal(released.liveState.answeringStartedAt, t0 + 5_000);
  assert.equal(released.liveState.questionDeadlineAt, t0 + 5_000 + 30_000);

  // Premature submit during reading phase must reject with 409 and NOT lock or save
  await assert.rejects(
    () =>
      handleSubmitLiveAnswer({
        store,
        actor: p1Actor,
        quizId: quiz.id,
        body: { questionId: 'q_rt_1', selectedOptionIndex: 0 },
        now: t0 + 4_999,
      }),
    (err: unknown) => err instanceof WorkerHttpError && err.status === 409
  );
  const afterRejectState = store.rawGet<LiveQuizSessionState>(`live_sessions/${quiz.id}`);
  assert.equal(afterRejectState?.responsesLocked, false);
  assert.equal(store.rawGet(`live_responses/${quiz.id}_q_rt_1_p1`), null);

  // Concurrent valid submissions right after readingEndsAt succeed cleanly & exclude reading phase
  const [r1, r2] = await Promise.all([
    handleSubmitLiveAnswer({
      store,
      actor: p1Actor,
      quizId: quiz.id,
      body: { questionId: 'q_rt_1', selectedOptionIndex: 0, idempotencyKey: 'k1' },
      now: t0 + 9_000, // 4s into answering phase (9s after release)
    }),
    handleSubmitLiveAnswer({
      store,
      actor: p2Actor,
      quizId: quiz.id,
      body: { questionId: 'q_rt_1', selectedOptionIndex: 1, idempotencyKey: 'k2' },
      now: t0 + 11_000, // 6s into answering phase
    }),
  ]);
  assert.equal(r1.saved, true);
  assert.equal(r1.responseTimeMs, 4_000);
  assert.equal(r2.saved, true);
  assert.equal(r2.responseTimeMs, 6_000);

  const savedP1 = store.rawGet<LiveResponseRecord>(`live_responses/${quiz.id}_q_rt_1_p1`);
  assert.equal(savedP1?.readingDurationSeconds, 5);
  assert.equal(savedP1?.readingStartedAt, t0);
  assert.equal(savedP1?.readingEndsAt, t0 + 5_000);
  assert.equal(savedP1?.answeringStartedAt, t0 + 5_000);
  assert.equal(savedP1?.responseTimeMs, 4_000);
});

test('Reading time Off (0s) preserves immediate answering behavior', async () => {
  const t0 = 1_750_000_000_000;
  const { store, quiz, qmActor, p1Actor } = seedFixture(0, t0);

  const released = await handleLiveHostAction({
    store,
    actor: qmActor,
    quizId: quiz.id,
    body: { action: 'RELEASE_QUESTION', questionIndex: 0 },
    now: t0,
  });
  assert.equal(released.liveState.readingDurationSeconds, 0);
  assert.equal(released.liveState.readingEndsAt, null);
  assert.equal(released.liveState.answeringStartedAt, t0);
  assert.equal(released.liveState.questionDeadlineAt, t0 + 30_000);

  const res = await handleSubmitLiveAnswer({
    store,
    actor: p1Actor,
    quizId: quiz.id,
    body: { questionId: 'q_rt_1', selectedOptionIndex: 0 },
    now: t0 + 500,
  });
  assert.equal(res.saved, true);
  assert.equal(res.responseTimeMs, 500);
});

test('Pause/Resume during reading vs answering and SET_QUESTION_TIME_LIMIT preserve exact durations without inflating timerTotalPausedMs', async () => {
  const t0 = 1_750_000_000_000;
  const { store, quiz, qmActor } = seedFixture(5, t0);

  await handleLiveHostAction({
    store,
    actor: qmActor,
    quizId: quiz.id,
    body: { action: 'RELEASE_QUESTION', questionIndex: 0 },
    now: t0,
  });

  // Pause 2s into 5s reading phase (3s reading remaining, full 30s answering)
  const pausedRead = await handleLiveHostAction({
    store,
    actor: qmActor,
    quizId: quiz.id,
    body: { action: 'PAUSE_TIMER' },
    now: t0 + 2_000,
  });
  assert.equal(pausedRead.liveState.pausedDuringReading, true);
  assert.equal(pausedRead.liveState.readingPausedRemainingMs, 3_000);
  assert.equal(pausedRead.liveState.timerPausedRemainingMs, 30_000);

  // Resume 10s later -> reading ends at t0+15s, answering deadline at t0+45s, timerTotalPausedMs remains 0
  const resumedRead = await handleLiveHostAction({
    store,
    actor: qmActor,
    quizId: quiz.id,
    body: { action: 'RESUME_TIMER' },
    now: t0 + 12_000,
  });
  assert.equal(resumedRead.liveState.pausedDuringReading, false);
  assert.equal(resumedRead.liveState.readingEndsAt, t0 + 15_000);
  assert.equal(resumedRead.liveState.answeringStartedAt, t0 + 15_000);
  assert.equal(resumedRead.liveState.questionDeadlineAt, t0 + 45_000);
  assert.equal(resumedRead.liveState.timerTotalPausedMs, 0);

  // Update time limit during reading phase -> keeps readingEndsAt, anchors deadline to readingEndsAt
  const updatedLimit = await handleLiveHostAction({
    store,
    actor: qmActor,
    quizId: quiz.id,
    body: { action: 'SET_QUESTION_TIME_LIMIT', timeLimitSeconds: 45 },
    now: t0 + 13_000,
  });
  assert.equal(updatedLimit.liveState.readingEndsAt, t0 + 15_000);
  assert.equal(updatedLimit.liveState.questionDeadlineAt, t0 + 15_000 + 45_000);

  // Now PAUSE_SESSION / RESUME_SESSION during reading phase
  const pausedSession = await handleLiveHostAction({
    store,
    actor: qmActor,
    quizId: quiz.id,
    body: { action: 'PAUSE_SESSION' },
    now: t0 + 14_000,
  });
  assert.equal(pausedSession.liveState.pausedDuringReading, true);
  assert.equal(pausedSession.liveState.readingPausedRemainingMs, 1_000);

  const resumedSession = await handleLiveHostAction({
    store,
    actor: qmActor,
    quizId: quiz.id,
    body: { action: 'RESUME_SESSION' },
    now: t0 + 24_000,
  });
  assert.equal(resumedSession.liveState.readingEndsAt, t0 + 25_000);
  assert.equal(resumedSession.liveState.questionDeadlineAt, t0 + 25_000 + 45_000);
  assert.equal(resumedSession.liveState.timerTotalPausedMs, 0);
});

test('POST /api/live/:quizId/zoom-signature enforces auth, RBAC, role capping, validation, 503 unconfigured, and secret confidentiality', async () => {
  const nowSec = Math.floor(1_750_000_000);
  const nowMs = nowSec * 1000;
  const { store, quiz } = seedFixture(0, nowMs);
  const rsa = await createEphemeralRsaKeys();

  const p1Token = await mintFirebaseToken(rsa.privateKey, 'p1', 'p1@med.edu', nowSec);
  const outToken = await mintFirebaseToken(rsa.privateKey, 'p_out', 'out@med.edu', nowSec);
  const qmToken = await mintFirebaseToken(rsa.privateKey, 'qm_1', 'qm@imamsn.org', nowSec);

  const configuredEnv: WorkerEnv = {
    ...BASE_ENV,
    ZOOM_VIDEO_SDK_KEY: 'vsdk_key_test',
    ZOOM_VIDEO_SDK_SECRET: 'vsdk_super_secret_do_not_leak',
    ZOOM_MEETING_SDK_CLIENT_ID: 'msdk_client_id_test',
    ZOOM_MEETING_SDK_CLIENT_SECRET: 'msdk_client_secret_do_not_leak',
  };

  const makeHandler = (env: WorkerEnv) =>
    createWorkerFetchHandler({
      envOverride: env,
      storeFactory: () => store,
      resolvePublicKey: rsa.resolvePublicKey,
      nowFn: () => nowMs,
    });

  const post = (env: WorkerEnv, body: Record<string, unknown>, token?: string) =>
    makeHandler(env)(
      new Request(`https://api.example.com/api/live/${quiz.id}/zoom-signature`, {
        method: 'POST',
        headers: {
          Origin: ALLOWED_ORIGIN,
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      }),
      env
    );

  // 1) Unauthenticated -> 401
  assert.equal((await post(configuredEnv, { mode: 'VIDEO_SDK' })).status, 401);

  // 2) Unregistered participant -> 403
  assert.equal((await post(configuredEnv, { mode: 'VIDEO_SDK' }, outToken)).status, 403);

  // 3) Unconfigured secrets -> 503 ZOOM_NOT_CONFIGURED
  const unconf = await post(BASE_ENV, { mode: 'VIDEO_SDK' }, p1Token);
  assert.equal(unconf.status, 503);

  // 4) Registered participant requesting role=1 is capped to role=0 & no secret leaked
  const pRes = await post(
    configuredEnv,
    { mode: 'VIDEO_SDK', topic: 'ima_msn_live_quiz_rt', role: 1 },
    p1Token
  );
  assert.equal(pRes.status, 200);
  assert.equal(pRes.headers.get('Cache-Control'), 'no-store');
  const pText = await pRes.text();
  assert.equal(pText.includes('vsdk_super_secret_do_not_leak'), false);
  const pJson = JSON.parse(pText) as { signature: string; role: number };
  assert.equal(pJson.role, 0);
  const pParts = pJson.signature.split('.');
  assert.equal(pParts.length, 3);
  const pPayload = decodeJwtPart<{ role_type: number; tpc: string }>(pParts[1]);
  assert.equal(pPayload.role_type, 0);
  assert.equal(pPayload.tpc, 'ima_msn_live_quiz_rt');

  // 5) Assigned Quiz Master may receive host role=1
  const qmRes = await post(
    configuredEnv,
    { mode: 'VIDEO_SDK', topic: 'ima_msn_live_quiz_rt', role: 1 },
    qmToken
  );
  assert.equal(qmRes.status, 200);
  const qmJson = (await qmRes.json()) as { signature: string; role: number };
  assert.equal(qmJson.role, 1);

  // 6) Validation rejects invalid meeting numbers and topics
  const badMeeting = await post(
    configuredEnv,
    { mode: 'MEETING_SDK', meetingNumber: '123-bad' },
    p1Token
  );
  assert.equal(badMeeting.status, 400);

  const badTopic = await post(
    configuredEnv,
    { mode: 'VIDEO_SDK', topic: 'invalid topic!@#' },
    p1Token
  );
  assert.equal(badTopic.status, 400);
});

test('Zoom Video SDK adapter stops outgoing + incoming video on minimize, preserves audio, restores without rejoin, and leaves cleanly on disconnect', async () => {
  const calls: string[] = [];
  const fakeEl = {
    firstChild: null as unknown,
    appendChild() {},
    removeChild() {},
  } as unknown as HTMLElement;

  const client: ZoomVideoClientLike = {
    async init() {
      calls.push('init');
    },
    async join() {
      calls.push('join');
    },
    async leave() {
      calls.push('leave');
    },
    getCurrentUserInfo: () => ({ userId: 1, bVideoOn: true }),
    getAllUser: () => [
      { userId: 2, bVideoOn: true },
      { userId: 3, bVideoOn: true },
    ],
    getMediaStream: () => ({
      async startAudio() {
        calls.push('startAudio');
      },
      async muteAudio() {
        calls.push('muteAudio');
      },
      async unmuteAudio() {
        calls.push('unmuteAudio');
      },
      async stopAudio() {
        calls.push('stopAudio');
      },
      async startVideo() {
        calls.push('startVideo');
      },
      async stopVideo() {
        calls.push('stopVideo');
      },
      async attachVideo(userId: number) {
        calls.push(`attachVideo:${userId}`);
        return {} as HTMLElement;
      },
      async detachVideo(userId: number) {
        calls.push(`detachVideo:${userId}`);
      },
    }),
  };

  const controller = createZoomMediaController(createZoomVideoSdkAdapter(() => client));
  const connected = await controller.connect({
    mode: 'VIDEO_SDK',
    signature: 'sig',
    topic: 'ima_msn_live_q1',
    userName: 'Dr. One',
    containerElement: fakeEl,
  });
  assert.equal(connected.status, 'CONNECTED');
  assert.equal(connected.audioConnected, true);

  calls.length = 0;
  const minimized = await controller.minimize();
  assert.equal(minimized.status, 'MINIMIZED');
  assert.equal(minimized.audioConnected, true);
  assert.equal(minimized.incomingVideoSuspendedOnMinimize, true);
  assert.equal(getZoomMinimizedLabel(minimized), 'Zoom audio connected — video paused');
  assert.ok(calls.includes('stopVideo'));
  assert.ok(calls.includes('detachVideo:2'));
  assert.ok(calls.includes('detachVideo:3'));
  assert.equal(calls.includes('stopAudio'), false);
  assert.equal(calls.includes('muteAudio'), false);
  assert.equal(calls.includes('leave'), false);

  calls.length = 0;
  const restored = await controller.restore();
  assert.equal(restored.status, 'CONNECTED');
  assert.equal(restored.audioConnected, true);
  assert.ok(calls.includes('startVideo'));
  assert.ok(calls.includes('attachVideo:2'));
  assert.ok(calls.includes('attachVideo:3'));
  assert.equal(calls.includes('leave'), false);
  assert.equal(calls.includes('join'), false);

  calls.length = 0;
  const disconnected = await controller.disconnect();
  assert.equal(disconnected.status, 'DISCONNECTED');
  assert.equal(disconnected.audioConnected, false);
  assert.ok(calls.includes('stopVideo'));
  assert.ok(calls.includes('stopAudio'));
  assert.ok(calls.includes('leave'));

  // Reconnect independently works after disconnect
  const reconnected = await controller.connect({
    mode: 'VIDEO_SDK',
    signature: 'sig2',
    topic: 'ima_msn_live_q1',
    userName: 'Dr. One',
    containerElement: fakeEl,
  });
  assert.equal(reconnected.status, 'CONNECTED');
});

test('Zoom Meeting SDK Component View adapter reports limitation honestly and never claims incoming video stopped', async () => {
  const calls: string[] = [];
  const fakeEl = {} as HTMLElement;
  const client: ZoomMeetingComponentClientLike = {
    async init() {
      calls.push('init');
    },
    async join() {
      calls.push('join');
    },
    async stopVideo() {
      calls.push('stopVideo');
    },
    async startVideo() {
      calls.push('startVideo');
    },
    async leaveMeeting() {
      calls.push('leaveMeeting');
    },
  };

  const controller = createZoomMediaController(createZoomMeetingSdkComponentAdapter(() => client));
  await controller.connect({
    mode: 'MEETING_SDK',
    signature: 'sig',
    sdkKey: 'key',
    meetingNumber: '12345678901',
    userName: 'Dr. Two',
    containerElement: fakeEl,
  });

  const minimized = await controller.minimize();
  assert.equal(minimized.status, 'MINIMIZED');
  assert.equal(minimized.audioConnected, true);
  assert.equal(minimized.incomingVideoSuspendedOnMinimize, false);
  assert.equal(getZoomMinimizedLabel(minimized), 'Zoom audio connected — outgoing camera paused');
  assert.match(minimized.limitationNotice ?? '', /incoming video/i);
  assert.ok(calls.includes('stopVideo'));
});

test('Zoom controller preserves audio if adapter suspendVideoPreserveAudio throws', async () => {
  const controller = createZoomMediaController({
    mode: 'VIDEO_SDK',
    async connect() {
      return {
        audioConnected: true,
        outgoingVideoActive: true,
        incomingVideoActive: true,
        micMuted: false,
      };
    },
    async suspendVideoPreserveAudio() {
      throw new Error('SDK camera busy');
    },
    async restoreVideo() {
      return {
        outgoingVideoRestored: true,
        incomingVideoRestored: true,
        audioConnected: true,
      };
    },
    async disconnect() {},
  });

  await controller.connect({
    mode: 'VIDEO_SDK',
    signature: 'sig',
    topic: 'ima_msn_live_q1',
    userName: 'Dr. Three',
  });
  const afterFail = await controller.minimize();
  assert.equal(afterFail.status, 'CONNECTED');
  assert.equal(afterFail.audioConnected, true);
  assert.match(afterFail.errorMessage ?? '', /audio remained connected/i);
});
