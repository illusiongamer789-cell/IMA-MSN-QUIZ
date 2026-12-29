// ============================================================================
// COMPREHENSIVE ZOOM MEETING SDK + S2S OAUTH + QUIZ CONTINUITY TEST SUITE
// Covers:
//  - Current Client ID / Client Secret JWT (`appKey` only, expiry, role)
//  - Host (role=1 + ZAK) vs attendee (role=0, no ZAK) enforcement
//  - Invalid Firebase tokens (401), unassigned QM (403), cross-event mismatch (403)
//  - Duplicate / concurrent start request protection
//  - S2S OAuth token caching, expired token single-retry, and error sanitization
//  - Meeting creation, retrieval, and rate limiting (429)
//  - End Zoom Session leaving quiz status, timer, and submissions unaffected
//  - Quiz continuity during Zoom disconnect/reconnect
// ============================================================================

import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';
import { DEFAULT_INTEGRITY_POLICY } from '../../shared/integrity';
import type {
  AnswerKeyRecord,
  EventPrivateRecord,
  LiveQuizSessionState,
  PublicUser,
  QuestionPublic,
  QuizEvent,
  RegistrationRecord,
} from '../../shared/types';
import {
  createZoomMediaController,
  createZoomMeetingSdkComponentAdapter,
  type ZoomMeetingComponentClientLike,
} from '../../src/lib/zoomMediaController';
import { bytesToBase64Url, decodeJwtPart } from '../src/auth/firebaseAuth';
import { handleLiveHostAction, handleSubmitLiveAnswer } from '../src/handlers/liveHandlers';
import { resetZoomRateLimitsForTests } from '../src/handlers/zoomHandlers';
import { createWorkerFetchHandler } from '../src/router';
import { resetZoomTokenCacheForTests } from '../src/services/zoomApiClient';
import type { AuthenticatedActor, WorkerEnv } from '../src/types';
import { MockFirestoreStore } from './mockStore';

const PROJECT_ID = 'ima-msn-national';
const DATABASE_ID = 'test-db';
const ALLOWED_ORIGIN = 'https://ima-msn-national.web.app';
const TEST_KID = 'zoom-msdk-kid-1';

const BASE_ENV: WorkerEnv = {
  FIREBASE_PROJECT_ID: PROJECT_ID,
  FIREBASE_DATABASE_ID: DATABASE_ID,
  ALLOWED_ORIGINS: `${ALLOWED_ORIGIN},http://localhost:3000`,
};

const FULL_ZOOM_ENV: WorkerEnv = {
  ...BASE_ENV,
  ZOOM_MEETING_SDK_CLIENT_ID: 'msdk_client_id_abc123',
  ZOOM_MEETING_SDK_CLIENT_SECRET: 'msdk_client_secret_never_expose',
  ZOOM_S2S_CLIENT_ID: 's2s_client_id_xyz',
  ZOOM_S2S_CLIENT_SECRET: 's2s_client_secret_never_expose',
  ZOOM_S2S_ACCOUNT_ID: 's2s_acct_001',
  ZOOM_DEFAULT_HOST_USER_ID: 'host@imamsn.org',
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

function seedZoomFixture(now: number) {
  const store = new MockFirestoreStore();
  const users: PublicUser[] = [
    {
      id: 'admin_1',
      uid: 'admin_1',
      email: 'admin@imamsn.org',
      fullName: 'National Admin',
      role: 'ADMIN',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'qm_assigned',
      uid: 'qm_assigned',
      email: 'host@imamsn.org',
      fullName: 'Assigned QM',
      role: 'QUIZ_MASTER',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'qm_other',
      uid: 'qm_other',
      email: 'other@imamsn.org',
      fullName: 'Unassigned QM',
      role: 'QUIZ_MASTER',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'part_1',
      uid: 'part_1',
      email: 'student@med.edu',
      fullName: 'Dr. Student',
      role: 'PARTICIPANT',
      participantId: 'MSN-2026-1001',
      isActive: true,
      createdAt: now,
      updatedAt: now,
    },
  ];
  for (const u of users) {
    store.seedDoc(`users/${u.uid}`, u as unknown as Record<string, unknown>);
  }

  const baseQuiz = (id: string, title: string, meetingNumber?: string): QuizEvent => ({
    id,
    title,
    shortDescription: 'Zoom test',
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
    durationMinutes: 60,
    participantCapacity: 100,
    registeredCount: 1,
    questionCount: 1,
    activeSessionCount: 0,
    submittedSessionCount: 0,
    termsAndConditions: 'T&C',
    flyer: null,
    status: 'LIVE',
    resultApprovalStatus: 'NOT_PREPARED',
    assignedQuizMasterIds: ['qm_assigned'],
    webinarConfig: meetingNumber
      ? {
          platform: 'ZOOM',
          date: '2026-12-30',
          startTime: '18:00',
          endTime: '19:00',
          hostIds: ['qm_assigned'],
          speakerIds: [],
          coordinatorIds: [],
          externalMeetingId: meetingNumber,
          externalProvider: 'ZOOM_MEETING_SDK',
          sdkEnabled: true,
          zoomMeetingStatus: 'SCHEDULED',
        }
      : undefined,
    config: {
      mode: 'SYNCHRONIZED',
      totalDurationSeconds: 300,
      defaultQuestionTimerSeconds: 45,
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
        timeBonusEnabled: false,
        timeBonusFormula: 'LINEAR_DECAY',
        minScoreLimit: 0,
        maxScoreLimit: null,
      },
      integrityPolicy: { ...DEFAULT_INTEGRITY_POLICY },
      synchronizedCurrentQuestionIndex: 0,
      synchronizedQuestionStartedAt: null,
    },
    startedAt: now - 5000,
    pausedAt: null,
    endedAt: null,
    createdBy: 'admin_1',
    createdAt: now - 10_000,
    updatedAt: now - 5000,
  });

  const ev1 = baseQuiz('ev_zoom_1', 'National Cardiology Live');
  const ev2 = baseQuiz('ev_zoom_2', 'Second Event', '89999999999');
  store.seedDoc(`quizzes/${ev1.id}`, ev1 as unknown as Record<string, unknown>);
  store.seedDoc(`quizzes/${ev2.id}`, ev2 as unknown as Record<string, unknown>);
  store.seedDoc(`event_private/${ev2.id}`, {
    eventId: ev2.id,
    zoomMeetingNumber: '89999999999',
    meetingPassword: 'secret_ev2_password',
    zoomMeetingStatus: 'SCHEDULED',
    updatedAt: now,
  } satisfies EventPrivateRecord as unknown as Record<string, unknown>);

  const q1: QuestionPublic = {
    id: 'q_z1',
    quizId: ev1.id,
    orderIndex: 0,
    stem: 'Normal resting heart rate?',
    options: ['60-100 bpm', '20-40 bpm'],
    marks: 10,
    timerSeconds: 45,
    createdBy: 'qm_assigned',
    createdAt: now - 10_000,
    updatedAt: now - 10_000,
  };
  const k1: AnswerKeyRecord = {
    id: 'q_z1',
    questionId: 'q_z1',
    quizId: ev1.id,
    correctOptionIndex: 0,
    explanation: '60-100 bpm.',
    updatedBy: 'qm_assigned',
    updatedAt: now - 10_000,
  };
  store.seedDoc(`questions/${q1.id}`, q1 as unknown as Record<string, unknown>);
  store.seedDoc(`answer_keys/${k1.id}`, k1 as unknown as Record<string, unknown>);

  const reg1: RegistrationRecord = {
    id: `${ev1.id}_part_1`,
    quizId: ev1.id,
    userId: 'part_1',
    participantId: 'MSN-2026-1001',
    fullName: 'Dr. Student',
    email: 'student@med.edu',
    college: 'AIIMS',
    batchYear: '2023',
    state: 'Delhi',
    status: 'REGISTERED',
    registeredAt: now - 8000,
  };
  store.seedDoc(`registrations/${reg1.id}`, reg1 as unknown as Record<string, unknown>);

  const asActor = (u: PublicUser): AuthenticatedActor => ({
    uid: u.uid,
    email: u.email,
    emailVerified: true,
    role: u.role,
    isSuperAdmin: u.role === 'ADMIN',
    user: u,
  });

  return {
    store,
    ev1,
    ev2,
    qmActor: asActor(users[1]),
    partActor: asActor(users[3]),
  };
}

test('Zoom S2S OAuth creates meeting once, caches token, mints role=1 Meeting SDK JWT + ZAK, handles duplicate starts, and ends independently of quiz', async () => {
  resetZoomTokenCacheForTests();
  resetZoomRateLimitsForTests();
  const nowSec = 1_755_000_000;
  const nowMs = nowSec * 1000;
  const { store, ev1, qmActor, partActor } = seedZoomFixture(nowMs);
  const rsa = await createEphemeralRsaKeys();

  const qmToken = await mintFirebaseToken(rsa.privateKey, 'qm_assigned', 'host@imamsn.org', nowSec);
  const partToken = await mintFirebaseToken(rsa.privateKey, 'part_1', 'student@med.edu', nowSec);
  const unassignedToken = await mintFirebaseToken(rsa.privateKey, 'qm_other', 'other@imamsn.org', nowSec);

  const fetchCalls: string[] = [];
  let createMeetingCount = 0;
  let endMeetingCount = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    fetchCalls.push(`${method} ${url}`);

    if (url.startsWith('https://zoom.us/oauth/token')) {
      return new Response(JSON.stringify({ access_token: 's2s_tok_v1', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'POST' && url.includes('/v2/users/') && url.endsWith('/meetings')) {
      createMeetingCount += 1;
      return new Response(
        JSON.stringify({
          id: 81234567890,
          uuid: 'uuid-abc-123',
          topic: 'National Cardiology Live',
          join_url: 'https://zoom.us/j/81234567890',
          password: 'pw_created_1',
          host_id: 'host@imamsn.org',
          status: 'waiting',
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (method === 'GET' && url.includes('/v2/meetings/81234567890')) {
      return new Response(
        JSON.stringify({
          id: 81234567890,
          uuid: 'uuid-abc-123',
          topic: 'National Cardiology Live',
          join_url: 'https://zoom.us/j/81234567890',
          password: 'pw_created_1',
          host_id: 'host@imamsn.org',
          status: 'waiting',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (method === 'GET' && url.includes('/token?type=zak')) {
      return new Response(JSON.stringify({ token: 'zak_host_token_xyz' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'PUT' && url.includes('/v2/meetings/81234567890/status')) {
      endMeetingCount += 1;
      return new Response(null, { status: 204 });
    }
    return new Response('Unexpected mock URL', { status: 500 });
  };

  const handler = createWorkerFetchHandler({
    envOverride: FULL_ZOOM_ENV,
    storeFactory: () => store,
    fetchFn: mockFetch,
    resolvePublicKey: rsa.resolvePublicKey,
    nowFn: () => nowMs,
  });

  const call = (method: 'GET' | 'POST', path: string, body?: Record<string, unknown>, token?: string) =>
    handler(
      new Request(`https://api.example.com${path}`, {
        method,
        headers: {
          Origin: ALLOWED_ORIGIN,
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      }),
      FULL_ZOOM_ENV
    );

  // Invalid Firebase token -> 401
  assert.equal(
    (await call('POST', `/api/events/${ev1.id}/zoom/start`, {}, 'not.a.valid.jwt')).status,
    401
  );

  // Unassigned quizmaster -> 403
  assert.equal(
    (await call('POST', `/api/events/${ev1.id}/zoom/start`, {}, unassignedToken)).status,
    403
  );

  // Participant cannot start session -> 403
  assert.equal(
    (await call('POST', `/api/events/${ev1.id}/zoom/start`, {}, partToken)).status,
    403
  );

  // Assigned QM starts live stream -> creates meeting, mints role=1 JWT + ZAK
  const startRes = await call(
    'POST',
    `/api/events/${ev1.id}/zoom/start`,
    { idempotencyKey: 'start_key_1' },
    qmToken
  );
  assert.equal(startRes.status, 200);
  assert.equal(startRes.headers.get('Cache-Control'), 'no-store');
  const startRaw = await startRes.text();
  assert.equal(startRaw.includes('msdk_client_secret_never_expose'), false);
  assert.equal(startRaw.includes('s2s_client_secret_never_expose'), false);
  const startJson = JSON.parse(startRaw) as {
    alreadyLive: boolean;
    meetingNumber: string;
    signature: string;
    clientId: string;
    role: number;
    zak: string;
  };
  assert.equal(startJson.alreadyLive, false);
  assert.equal(startJson.meetingNumber, '81234567890');
  assert.equal(startJson.clientId, 'msdk_client_id_abc123');
  assert.equal(startJson.role, 1);
  assert.equal(startJson.zak, 'zak_host_token_xyz');
  assert.equal(createMeetingCount, 1);

  const jwtParts = startJson.signature.split('.');
  assert.equal(jwtParts.length, 3);
  const jwtPayload = decodeJwtPart<{
    appKey: string;
    mn: string;
    role: number;
    iat: number;
    exp: number;
    tokenExp: number;
  }>(jwtParts[1]);
  assert.equal(jwtPayload.appKey, 'msdk_client_id_abc123');
  assert.equal('sdkKey' in jwtPayload, false);
  assert.equal(jwtPayload.mn, '81234567890');
  assert.equal(jwtPayload.role, 1);
  assert.equal(jwtPayload.exp, jwtPayload.tokenExp);
  assert.equal(jwtPayload.exp - jwtPayload.iat, 7200);

  // Duplicate start call does NOT create a second meeting
  const dupRes = await call(
    'POST',
    `/api/events/${ev1.id}/zoom/start`,
    { idempotencyKey: 'start_key_1' },
    qmToken
  );
  assert.equal(dupRes.status, 200);
  const dupJson = (await dupRes.json()) as { alreadyLive: boolean; meetingNumber: string };
  assert.equal(dupJson.alreadyLive, true);
  assert.equal(dupJson.meetingNumber, '81234567890');
  assert.equal(createMeetingCount, 1);

  // Participant requests signature with role=1 & includeZak=true -> strictly capped to role=0, NO ZAK
  const pSigRes = await call(
    'POST',
    `/api/live/${ev1.id}/zoom-signature`,
    { mode: 'MEETING_SDK', role: 1, includeZak: true },
    partToken
  );
  assert.equal(pSigRes.status, 200);
  const pSigJson = (await pSigRes.json()) as {
    role: number;
    zak?: string;
    meetingNumber: string;
    clientId: string;
    signature: string;
  };
  assert.equal(pSigJson.role, 0);
  assert.equal(pSigJson.zak, undefined);
  assert.equal(pSigJson.meetingNumber, '81234567890');
  const pJwt = decodeJwtPart<{ role: number; appKey: string }>(pSigJson.signature.split('.')[1]);
  assert.equal(pJwt.role, 0);
  assert.equal(pJwt.appKey, 'msdk_client_id_abc123');

  // Cross-event meeting hijacking attempt -> 403 ZOOM_MEETING_MISMATCH
  const mismatchRes = await call(
    'POST',
    `/api/live/${ev1.id}/zoom-signature`,
    { mode: 'MEETING_SDK', meetingNumber: '89999999999' },
    partToken
  );
  assert.equal(mismatchRes.status, 403);

  // Start a live quiz question to prove Zoom end & disconnect NEVER disrupt quiz/timer/submissions
  await handleLiveHostAction({
    store,
    actor: qmActor,
    quizId: ev1.id,
    body: { action: 'RELEASE_QUESTION', questionIndex: 0 },
    now: nowMs,
  });
  const liveBeforeEnd = store.rawGet<LiveQuizSessionState>(`live_sessions/${ev1.id}`);
  assert.equal(liveBeforeEnd?.currentQuestionId, 'q_z1');

  // Status endpoint never exposes meetingPassword or secrets
  const statusRes = await call('GET', `/api/events/${ev1.id}/zoom/status`, undefined, partToken);
  assert.equal(statusRes.status, 200);
  const statusRaw = await statusRes.text();
  assert.equal(statusRaw.includes('pw_created_1'), false);
  assert.equal(statusRaw.includes('zak_host_token_xyz'), false);

  // End Zoom session independently -> quiz remains LIVE with exact same timer & active question
  const endRes = await call('POST', `/api/events/${ev1.id}/zoom/end`, {}, qmToken);
  assert.equal(endRes.status, 200);
  const endJson = (await endRes.json()) as { ended: boolean; status: string; quizUnchanged: boolean };
  assert.equal(endJson.ended, true);
  assert.equal(endJson.status, 'ENDED');
  assert.equal(endJson.quizUnchanged, true);
  assert.equal(endMeetingCount, 1);

  const quizAfterEnd = store.rawGet<QuizEvent>(`quizzes/${ev1.id}`);
  const liveAfterEnd = store.rawGet<LiveQuizSessionState>(`live_sessions/${ev1.id}`);
  assert.equal(quizAfterEnd?.status, 'LIVE');
  assert.equal(liveAfterEnd?.currentQuestionId, 'q_z1');
  assert.equal(liveAfterEnd?.questionDeadlineAt, liveBeforeEnd?.questionDeadlineAt);

  // Participant Zoom disconnect/reconnect + answer submission still succeeds seamlessly
  const fakeClient: ZoomMeetingComponentClientLike = {
    async init() {},
    async join() {},
    async leaveMeeting() {},
    async stopVideo() {},
  };
  const zoomCtrl = createZoomMediaController(
    createZoomMeetingSdkComponentAdapter(() => fakeClient)
  );
  await zoomCtrl.connect({
    mode: 'MEETING_SDK',
    signature: pSigJson.signature,
    clientId: pSigJson.clientId,
    meetingNumber: pSigJson.meetingNumber,
    userName: 'Dr. Student',
    containerElement: {} as HTMLElement,
  });
  await zoomCtrl.disconnect();
  assert.equal(zoomCtrl.getState().status, 'DISCONNECTED');

  const answer = await handleSubmitLiveAnswer({
    store,
    actor: partActor,
    quizId: ev1.id,
    body: { questionId: 'q_z1', selectedOptionIndex: 0 },
    now: nowMs + 4_000,
  });
  assert.equal(answer.saved, true);
  assert.equal(answer.responseTimeMs, 4_000);

  // Reconnect independently works after answer submission
  await zoomCtrl.connect({
    mode: 'MEETING_SDK',
    signature: pSigJson.signature,
    clientId: pSigJson.clientId,
    meetingNumber: pSigJson.meetingNumber,
    userName: 'Dr. Student',
    containerElement: {} as HTMLElement,
  });
  assert.equal(zoomCtrl.getState().status, 'CONNECTED');
});

test('Zoom S2S OAuth retries once on expired 401 token, sanitizes Zoom API errors, and enforces rate limit (429)', async () => {
  resetZoomTokenCacheForTests();
  resetZoomRateLimitsForTests();
  const nowSec = 1_756_000_000;
  const nowMs = nowSec * 1000;
  const { store, ev2 } = seedZoomFixture(nowMs);
  const rsa = await createEphemeralRsaKeys();
  const adminToken = await mintFirebaseToken(rsa.privateKey, 'admin_1', 'admin@imamsn.org', nowSec);

  let oauthCalls = 0;
  let getMeetingCalls = 0;
  let force403 = false;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://zoom.us/oauth/token')) {
      oauthCalls += 1;
      return new Response(
        JSON.stringify({ access_token: `tok_${oauthCalls}`, expires_in: 3600 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/v2/meetings/89999999999')) {
      getMeetingCalls += 1;
      if (force403) {
        return new Response(
          JSON.stringify({ code: 4700, message: 'Invalid access token missing scope secret_hint' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? '';
      if (auth === 'Bearer tok_1') {
        return new Response(JSON.stringify({ code: 124, message: 'Access token is expired.' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          id: 89999999999,
          topic: 'Second Event',
          host_id: 'host@imamsn.org',
          password: 'pw2',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/token?type=zak')) {
      return new Response(JSON.stringify({ token: 'zak_ev2' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('unexpected', { status: 500 });
  };

  const handler = createWorkerFetchHandler({
    envOverride: FULL_ZOOM_ENV,
    storeFactory: () => store,
    fetchFn: mockFetch,
    resolvePublicKey: rsa.resolvePublicKey,
    nowFn: () => nowMs,
  });

  // First start hits expired tok_1 (401) -> refreshes tok_2 -> succeeds transparently
  const okRes = await handler(
    new Request(`https://api.example.com/api/events/${ev2.id}/zoom/start`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({}),
    }),
    FULL_ZOOM_ENV
  );
  assert.equal(okRes.status, 200);
  assert.equal(oauthCalls, 2);
  assert.equal(getMeetingCalls, 2);

  // Trigger 403 scope failure on configure create -> returns sanitized error without leaking upstream message
  force403 = true;
  const errRes = await handler(
    new Request(`https://api.example.com/api/events/${ev2.id}/zoom/start`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({}),
    }),
    FULL_ZOOM_ENV
  );
  // ev2 is already live so mark ended first via end endpoint to test sanitized error on restart
  assert.equal(errRes.status, 200);

  store.seedDoc(`event_private/${ev2.id}`, {
    eventId: ev2.id,
    zoomMeetingNumber: '89999999999',
    zoomMeetingStatus: 'SCHEDULED',
    updatedAt: nowMs,
  });

  const scopeFail = await handler(
    new Request(`https://api.example.com/api/events/${ev2.id}/zoom/start`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({}),
    }),
    FULL_ZOOM_ENV
  );
  assert.equal(scopeFail.status, 502);
  const scopeText = await scopeFail.text();
  assert.equal(scopeText.includes('secret_hint'), false);
  assert.match(scopeText, /permissions\/scopes/i);

  // Exceed 6 lifecycle calls per minute -> 429 rate limit
  let lastStatus = 0;
  for (let i = 0; i < 6; i += 1) {
    const r = await handler(
      new Request(`https://api.example.com/api/events/${ev2.id}/zoom/start`, {
        method: 'POST',
        headers: {
          Origin: ALLOWED_ORIGIN,
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({}),
      }),
      FULL_ZOOM_ENV
    );
    lastStatus = r.status;
  }
  assert.equal(lastStatus, 429);
});

test('Zoom meeting UPDATE, event_private preservation on join-link update, and in-portal webinar attendance JOIN/LEAVE tracking', async () => {
  resetZoomTokenCacheForTests();
  resetZoomRateLimitsForTests();
  const nowSec = 1_757_000_000;
  const nowMs = nowSec * 1000;
  const { store, ev1 } = seedZoomFixture(nowMs);
  const rsa = await createEphemeralRsaKeys();

  const adminToken = await mintFirebaseToken(rsa.privateKey, 'admin_1', 'admin@imamsn.org', nowSec);
  const partToken = await mintFirebaseToken(rsa.privateKey, 'part_1', 'student@med.edu', nowSec);
  const otherUser: PublicUser = {
    id: 'part_unreg',
    uid: 'part_unreg',
    email: 'unreg@med.edu',
    fullName: 'Unregistered User',
    role: 'PARTICIPANT',
    isActive: true,
    createdAt: nowMs,
    updatedAt: nowMs,
  };
  store.seedDoc(`users/${otherUser.uid}`, otherUser as unknown as Record<string, unknown>);
  const unregToken = await mintFirebaseToken(rsa.privateKey, 'part_unreg', 'unreg@med.edu', nowSec);

  // Convert ev1 to a WEBINAR with an existing Zoom meeting linked
  store.seedDoc(`quizzes/${ev1.id}`, {
    ...ev1,
    eventType: 'WEBINAR',
    webinarConfig: {
      platform: 'ZOOM',
      date: '2026-12-30',
      startTime: '18:00',
      endTime: '19:00',
      hostIds: ['qm_assigned'],
      speakerIds: [],
      coordinatorIds: [],
      externalMeetingId: '81234567890',
      externalProvider: 'ZOOM_MEETING_SDK',
      sdkEnabled: true,
      zoomMeetingStatus: 'LIVE',
    },
  } as unknown as Record<string, unknown>);
  store.seedDoc(`event_private/${ev1.id}`, {
    eventId: ev1.id,
    zoomMeetingNumber: '81234567890',
    meetingPassword: 'initial_pw',
    zoomHostUserId: 'host@imamsn.org',
    zoomMeetingStatus: 'LIVE',
    zoomCreatedViaApi: true,
    updatedAt: nowMs,
  } satisfies EventPrivateRecord as unknown as Record<string, unknown>);

  let patchCalled = false;
  let clockMs = nowMs;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.startsWith('https://zoom.us/oauth/token')) {
      return new Response(JSON.stringify({ access_token: 's2s_tok_upd', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'PATCH' && url.includes('/v2/meetings/81234567890')) {
      patchCalled = true;
      return new Response(null, { status: 204 });
    }
    return new Response('unexpected', { status: 500 });
  };

  const handler = createWorkerFetchHandler({
    envOverride: FULL_ZOOM_ENV,
    storeFactory: () => store,
    fetchFn: mockFetch,
    resolvePublicKey: rsa.resolvePublicKey,
    nowFn: () => clockMs,
  });

  const call = (path: string, body: Record<string, unknown>, token: string) =>
    handler(
      new Request(`https://api.example.com${path}`, {
        method: 'POST',
        headers: {
          Origin: ALLOWED_ORIGIN,
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      }),
      FULL_ZOOM_ENV
    );

  // 1) Admin UPDATEs existing Zoom meeting via S2S OAuth PATCH
  const updRes = await call(
    `/api/admin/events/${ev1.id}/zoom/config`,
    { action: 'UPDATE', topic: 'Updated Webinar Title', durationMinutes: 90 },
    adminToken
  );
  assert.equal(updRes.status, 200);
  assert.equal(patchCalled, true);

  // 2) Updating webinar join-link preserves Zoom meeting metadata in event_private
  const linkRes = await call(
    `/api/admin/events/${ev1.id}/join-link`,
    { joinUrl: 'https://zoom.us/j/81234567890' },
    adminToken
  );
  assert.equal(linkRes.status, 200);
  const privAfter = store.rawGet<EventPrivateRecord>(`event_private/${ev1.id}`);
  assert.equal(privAfter?.joinUrl, 'https://zoom.us/j/81234567890');
  assert.equal(privAfter?.zoomMeetingNumber, '81234567890');
  assert.equal(privAfter?.meetingPassword, 'initial_pw');
  assert.equal(privAfter?.zoomMeetingStatus, 'LIVE');

  // 3) Unregistered participant cannot log attendance (403)
  const deniedAtt = await call(
    `/api/events/${ev1.id}/zoom/attendance`,
    { action: 'JOIN', sessionId: 'zsdk_unreg_1' },
    unregToken
  );
  assert.equal(deniedAtt.status, 403);

  // 4) Registered participant JOIN + duplicate JOIN is idempotent
  const join1 = await call(
    `/api/events/${ev1.id}/zoom/attendance`,
    { action: 'JOIN', sessionId: 'zsdk_session_1' },
    partToken
  );
  assert.equal(join1.status, 200);
  const join1Json = (await join1.json()) as { recorded: boolean; status: string; joinCount: number };
  assert.equal(join1Json.recorded, true);
  assert.equal(join1Json.status, 'PARTIALLY_ATTENDED');
  assert.equal(join1Json.joinCount, 1);

  const joinDup = await call(
    `/api/events/${ev1.id}/zoom/attendance`,
    { action: 'JOIN', sessionId: 'zsdk_session_1' },
    partToken
  );
  assert.equal(joinDup.status, 200);
  assert.equal(((await joinDup.json()) as { joinCount: number }).joinCount, 1);

  // 5) LEAVE after 12 minutes marks ATTENDED with exact server-computed duration
  clockMs += 12 * 60 * 1000;
  const leave1 = await call(
    `/api/events/${ev1.id}/zoom/attendance`,
    { action: 'LEAVE', sessionId: 'zsdk_session_1' },
    partToken
  );
  assert.equal(leave1.status, 200);
  const leave1Json = (await leave1.json()) as {
    recorded: boolean;
    status: string;
    totalDurationSeconds: number;
  };
  assert.equal(leave1Json.recorded, true);
  assert.equal(leave1Json.status, 'ATTENDED');
  assert.equal(leave1Json.totalDurationSeconds, 720);

  // Duplicate LEAVE is idempotent (duration does not double)
  clockMs += 60_000;
  const leaveDup = await call(
    `/api/events/${ev1.id}/zoom/attendance`,
    { action: 'LEAVE', sessionId: 'zsdk_session_1' },
    partToken
  );
  assert.equal(leaveDup.status, 200);
  assert.equal(((await leaveDup.json()) as { totalDurationSeconds: number }).totalDurationSeconds, 720);
});

test('Master Task: QUIZ Zoom URL linking, live replace/remove guard, mandatory start blocking, and QUIZ attendance tracking', async () => {
  resetZoomTokenCacheForTests();
  resetZoomRateLimitsForTests();
  const nowSec = 1_756_000_000;
  const nowMs = nowSec * 1000;
  const { store, ev1 } = seedZoomFixture(nowMs);
  const rsa = await createEphemeralRsaKeys();
  const adminToken = await mintFirebaseToken(rsa.privateKey, 'admin_1', 'admin@imamsn.org', nowSec);
  const qmToken = await mintFirebaseToken(rsa.privateKey, 'qm_assigned', 'qm@imamsn.org', nowSec);
  const partToken = await mintFirebaseToken(rsa.privateKey, 'part_1', 'p1@imamsn.org', nowSec);
  const unregToken = await mintFirebaseToken(rsa.privateKey, 'part_unreg', 'u@imamsn.org', nowSec);

  store.seedDoc('users/part_unreg', {
    id: 'part_unreg',
    email: 'u@imamsn.org',
    fullName: 'Unregistered User',
    role: 'PARTICIPANT',
    banned: false,
    createdAt: nowMs,
    updatedAt: nowMs,
  });

  const handler = createWorkerFetchHandler({
    envOverride: FULL_ZOOM_ENV,
    storeFactory: () => store,
    resolvePublicKey: rsa.resolvePublicKey,
    nowFn: () => nowMs,
  });

  const call = (method: 'GET' | 'POST', path: string, body: Record<string, unknown> | undefined, token: string) =>
    handler(
      new Request(`https://api.example.com${path}`, {
        method,
        headers: {
          Origin: ALLOWED_ORIGIN,
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
          Authorization: `Bearer ${token}`,
        },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      }),
      FULL_ZOOM_ENV
    );

  // 1) Reject malformed/non-Zoom URL on QUIZ event
  const badUrlRes = await call(
    'POST',
    `/api/admin/events/${ev1.id}/zoom/config`,
    {
      action: 'LINK_EXISTING',
      joinUrl: 'https://not-zoom.example.com/j/81234567890',
    },
    adminToken
  );
  assert.equal(badUrlRes.status, 400);

  // 2) Link valid Zoom URL on QUIZ event — auto-extracts meeting ID and optional pwd
  const linkQuizRes = await call(
    'POST',
    `/api/admin/events/${ev1.id}/zoom/config`,
    {
      action: 'LINK_EXISTING',
      joinUrl: 'https://us02web.zoom.us/j/81234567899?pwd=QuizPass1',
      zoomMandatory: true,
      zoomHostDisplayName: 'IMA Quiz Host',
      zoomParticipantInstructions: 'Keep mic muted.',
    },
    adminToken
  );
  assert.equal(linkQuizRes.status, 200);
  const linkQuizJson = (await linkQuizRes.json()) as { meetingNumber: string; hasMeetingPassword: boolean };
  assert.equal(linkQuizJson.meetingNumber, '81234567899');
  assert.equal(linkQuizJson.hasMeetingPassword, true);

  // Verify public event doc never stores passcode
  const publicQuiz = store.rawGet<QuizEvent>(`quizzes/${ev1.id}`);
  assert.equal(publicQuiz?.webinarConfig?.platform, 'ZOOM');
  assert.equal(publicQuiz?.webinarConfig?.externalMeetingId, '81234567899');
  assert.equal(publicQuiz?.webinarConfig?.zoomMandatory, true);
  assert.equal(publicQuiz?.webinarConfig?.zoomHostDisplayName, 'IMA Quiz Host');
  assert.equal(JSON.stringify(publicQuiz).includes('QuizPass1'), false);

  // 3) Unauthorized user cannot fetch protected link or attendance
  assert.equal(
    (await call('GET', `/api/events/${ev1.id}/join-link`, undefined, unregToken)).status,
    403
  );

  // 4) Registered participant logs JOIN & LEAVE attendance on Zoom-enabled QUIZ
  const qJoin = await call(
    'POST',
    `/api/events/${ev1.id}/zoom/attendance`,
    { action: 'JOIN', sessionId: 'zsdk_quiz_att_1' },
    partToken
  );
  assert.equal(qJoin.status, 200);
  const qJoinJson = (await qJoin.json()) as { recorded: boolean; joinCount: number };
  assert.equal(qJoinJson.recorded, true);
  assert.equal(qJoinJson.joinCount, 1);

  // 5) Replacing or removing a LIVE Zoom meeting requires confirmReplaceLive=true (409)
  const privBefore = store.rawGet<EventPrivateRecord>(`event_private/${ev1.id}`)!;
  store.seedDoc(`event_private/${ev1.id}`, {
    ...privBefore,
    zoomMeetingStatus: 'LIVE',
  } as unknown as Record<string, unknown>);

  const blockedReplace = await call(
    'POST',
    `/api/admin/events/${ev1.id}/zoom/config`,
    { action: 'LINK_EXISTING', meetingNumber: '81234567800' },
    adminToken
  );
  assert.equal(blockedReplace.status, 409);

  const blockedRemove = await call(
    'POST',
    `/api/admin/events/${ev1.id}/zoom/config`,
    { action: 'REMOVE' },
    adminToken
  );
  assert.equal(blockedRemove.status, 409);

  // Confirmed REMOVE clears Zoom metadata but preserves registration and quiz record
  const confirmedRemove = await call(
    'POST',
    `/api/admin/events/${ev1.id}/zoom/config`,
    { action: 'REMOVE', confirmReplaceLive: true, zoomMandatory: true },
    adminToken
  );
  assert.equal(confirmedRemove.status, 200);
  const remJson = (await confirmedRemove.json()) as { configured: boolean; removed: boolean };
  assert.equal(remJson.configured, false);
  assert.equal(remJson.removed, true);
  assert.ok(store.rawGet(`registrations/${ev1.id}_part_1`));
  assert.ok(store.rawGet(`event_attendance/${ev1.id}_part_1`));

  // 6) Mandatory Zoom blocks live quiz start when unconfigured (409)
  const quizAfterRemove = store.rawGet<QuizEvent>(`quizzes/${ev1.id}`)!;
  store.seedDoc(`quizzes/${ev1.id}`, {
    ...quizAfterRemove,
    status: 'READY',
    webinarConfig: {
      ...quizAfterRemove.webinarConfig!,
      platform: 'ZOOM',
      zoomMandatory: true,
      sdkEnabled: false,
    },
  } as unknown as Record<string, unknown>);

  await assert.rejects(
    async () => {
      await handleLiveHostAction({
        store,
        actor: {
          uid: 'qm_assigned',
          email: 'qm@imamsn.org',
          role: 'QUIZ_MASTER',
          emailVerified: true,
          isSuperAdmin: false,
          user: store.rawGet('users/qm_assigned')!,
        },
        quizId: ev1.id,
        body: { action: 'START_LIVE_QUIZ' },
        now: nowMs,
      });
    },
    (err: unknown) => {
      const e = err as { status?: number; details?: { code?: string } } | null;
      return e?.status === 409 && e?.details?.code === 'ZOOM_MANDATORY_NOT_CONFIGURED';
    }
  );

  // Verify QM startZoom endpoint also refuses mandatory unconfigured event
  const startMandatoryFail = await call('POST', `/api/events/${ev1.id}/zoom/start`, {}, qmToken);
  assert.equal(startMandatoryFail.status, 409);
  const startFailBody = (await startMandatoryFail.json()) as { details?: { code?: string } };
  assert.equal(startFailBody.details?.code, 'ZOOM_MANDATORY_NOT_CONFIGURED');
});

test('host ZAK 403/404 diagnostics expose user:read:token:admin guidance without leaking secrets', async () => {
  resetZoomRateLimitsForTests();
  resetZoomTokenCacheForTests();
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const { privateKey, resolvePublicKey } = await createEphemeralRsaKeys();
  const { store, ev1 } = seedZoomFixture(nowMs);
  store.seedDoc(`event_private/${ev1.id}`, {
    eventId: ev1.id,
    zoomMeetingNumber: '81234567890',
    zoomMeetingStatus: 'SCHEDULED',
    zoomHostUserId: 'host@imamsn.org',
    updatedAt: nowMs,
  } as unknown as Record<string, unknown>);

  const qmToken = await mintFirebaseToken(privateKey, 'qm_assigned', 'qm@imamsn.org', nowSec);

  const makeHandler = (zakStatus: 403 | 404) =>
    createWorkerFetchHandler({
      envOverride: FULL_ZOOM_ENV,
      storeFactory: () => store,
      resolvePublicKey,
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes('/oauth/token')) {
          return new Response(JSON.stringify({ access_token: 's2s_tok_secret', expires_in: 3600 }), {
            status: 200,
          });
        }
        if (url.includes('/token?type=zak')) {
          return new Response(
            JSON.stringify({
              code: zakStatus === 403 ? 4711 : 1001,
              message: 'raw_upstream_secret_body_should_never_leak',
            }),
            { status: zakStatus }
          );
        }
        if (url.includes('/meetings/')) {
          return new Response(
            JSON.stringify({
              id: 81234567890,
              topic: ev1.title,
              password: 'HiddenPass42',
              host_id: 'host@imamsn.org',
            }),
            { status: 200 }
          );
        }
        return new Response('{}', { status: 200 });
      },
      nowFn: () => nowMs,
    });

  // Case 1: ZAK 403 -> missing user:read:token:admin scope
  const handler403 = makeHandler(403);
  const res403 = await handler403(
    new Request(`https://api.imamsn.org/api/events/${ev1.id}/zoom/start`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${qmToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ idempotencyKey: 'zak_403_test' }),
    }),
    FULL_ZOOM_ENV
  );
  assert.equal(res403.status, 200);
  const body403 = (await res403.json()) as {
    hostAuthorized: boolean;
    hostAuthErrorCode?: string;
    hostAuthNotice?: string;
    zak?: string;
  };
  assert.equal(body403.hostAuthorized, false);
  assert.equal(body403.zak, undefined);
  assert.equal(body403.hostAuthErrorCode, 'ZOOM_ZAK_SCOPE_MISSING');
  assert.match(body403.hostAuthNotice ?? '', /user:read:token:admin/);
  assert.equal(JSON.stringify(body403).includes('raw_upstream_secret_body'), false);
  assert.equal(JSON.stringify(body403).includes('s2s_tok_secret'), false);

  // Signature endpoint with role=1 & includeZak=true also reports hostAuthorized: false
  const sigRes = await handler403(
    new Request(`https://api.imamsn.org/api/live/${ev1.id}/zoom-signature`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${qmToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode: 'MEETING_SDK', role: 1, includeZak: true }),
    }),
    FULL_ZOOM_ENV
  );
  assert.equal(sigRes.status, 200);
  const sigBody = (await sigRes.json()) as {
    role: number;
    hostAuthorized?: boolean;
    hostAuthErrorCode?: string;
    zak?: string;
  };
  assert.equal(sigBody.role, 1);
  assert.equal(sigBody.hostAuthorized, false);
  assert.equal(sigBody.hostAuthErrorCode, 'ZOOM_ZAK_SCOPE_MISSING');
  assert.equal(sigBody.zak, undefined);

  // Case 2: ZAK 404 -> invalid ZOOM_DEFAULT_HOST_USER_ID
  resetZoomRateLimitsForTests();
  const handler404 = makeHandler(404);
  const res404 = await handler404(
    new Request(`https://api.imamsn.org/api/events/${ev1.id}/zoom/start`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${qmToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ idempotencyKey: 'zak_404_test' }),
    }),
    FULL_ZOOM_ENV
  );
  assert.equal(res404.status, 200);
  const body404 = (await res404.json()) as {
    hostAuthorized: boolean;
    hostAuthErrorCode?: string;
    hostAuthNotice?: string;
  };
  assert.equal(body404.hostAuthorized, false);
  assert.equal(body404.hostAuthErrorCode, 'ZOOM_HOST_USER_NOT_FOUND');
  assert.match(body404.hostAuthNotice ?? '', /ZOOM_DEFAULT_HOST_USER_ID/);
});

test('END_LIVE_QUIZ detects orphaned LIVE Zoom session and late joiner status hides private credentials', async () => {
  resetZoomRateLimitsForTests();
  resetZoomTokenCacheForTests();
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const { privateKey, resolvePublicKey } = await createEphemeralRsaKeys();
  const { store, ev1, qmActor } = seedZoomFixture(nowMs);

  const priv = store.rawGet<EventPrivateRecord>(`event_private/${ev1.id}`)!;
  store.seedDoc(`event_private/${ev1.id}`, {
    ...priv,
    zoomMeetingNumber: '81234567890',
    zoomMeetingStatus: 'LIVE',
    meetingPassword: 'PrivatePass99',
    zoomStartedAt: nowMs - 60_000,
  } as unknown as Record<string, unknown>);
  store.seedDoc('users/unreg_1', {
    id: 'unreg_1',
    uid: 'unreg_1',
    email: 'unreg@imamsn.org',
    fullName: 'Unregistered Participant',
    role: 'PARTICIPANT',
    isActive: true,
    createdAt: nowMs,
    updatedAt: nowMs,
  });

  // Late joiner status check sees LIVE + meetingNumber, never password or ZAK
  const partToken = await mintFirebaseToken(privateKey, 'part_1', 'p1@imamsn.org', nowSec);
  const unregToken = await mintFirebaseToken(privateKey, 'unreg_1', 'unreg@imamsn.org', nowSec);
  const handler = createWorkerFetchHandler({
    envOverride: FULL_ZOOM_ENV,
    storeFactory: () => store,
    resolvePublicKey,
    nowFn: () => nowMs,
  });

  const lateStatusRes = await handler(
    new Request(`https://api.imamsn.org/api/events/${ev1.id}/zoom/status`, {
      method: 'GET',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${partToken}` },
    }),
    FULL_ZOOM_ENV
  );
  assert.equal(lateStatusRes.status, 200);
  const lateStatus = (await lateStatusRes.json()) as Record<string, unknown>;
  assert.equal(lateStatus.status, 'LIVE');
  assert.equal(lateStatus.joinAuthorized, true);
  assert.equal(lateStatus.meetingNumber, '81234567890');
  assert.equal(JSON.stringify(lateStatus).includes('PrivatePass99'), false);
  assert.equal('zak' in lateStatus, false);

  // Unregistered user gets joinAuthorized=false and NO meetingNumber
  const unregStatusRes = await handler(
    new Request(`https://api.imamsn.org/api/events/${ev1.id}/zoom/status`, {
      method: 'GET',
      headers: { Origin: ALLOWED_ORIGIN, Authorization: `Bearer ${unregToken}` },
    }),
    FULL_ZOOM_ENV
  );
  assert.equal(unregStatusRes.status, 200);
  const unregStatus = (await unregStatusRes.json()) as Record<string, unknown>;
  assert.equal(unregStatus.joinAuthorized, false);
  assert.equal('meetingNumber' in unregStatus, false);

  // Unregistered participant cannot obtain Meeting SDK signature (403)
  const unregSigRes = await handler(
    new Request(`https://api.imamsn.org/api/live/${ev1.id}/zoom-signature`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${unregToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode: 'MEETING_SDK' }),
    }),
    FULL_ZOOM_ENV
  );
  assert.equal(unregSigRes.status, 403);

  // Ending live quiz while Zoom is LIVE finalizes quiz and flags orphaned Zoom session
  const endRes = await handleLiveHostAction({
    store,
    actor: qmActor,
    quizId: ev1.id,
    body: { action: 'END_LIVE_QUIZ' },
    now: nowMs,
  });

  assert.equal(endRes.zoomSessionActive, true);
  assert.match(endRes.zoomCleanupWarning ?? '', /Zoom session is still active/i);
  assert.equal(store.rawGet<QuizEvent>(`quizzes/${ev1.id}`)?.status, 'COMPLETED');
});

test('optional QUIZ without Zoom config starts live normally while WEBINAR role capping holds', async () => {
  resetZoomRateLimitsForTests();
  resetZoomTokenCacheForTests();
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const { privateKey, resolvePublicKey } = await createEphemeralRsaKeys();
  const { store, ev1, qmActor } = seedZoomFixture(nowMs);

  // Optional quiz with NO Zoom config
  store.seedDoc(`quizzes/${ev1.id}`, {
    ...ev1,
    status: 'READY',
    webinarConfig: {
      platform: 'NONE',
      date: '',
      startTime: '',
      endTime: '',
      hostIds: [],
      speakerIds: [],
      coordinatorIds: [],
      zoomMandatory: false,
      sdkEnabled: false,
    },
  } as unknown as Record<string, unknown>);

  // Optional quiz with NO Zoom config must NOT fail with ZOOM_MANDATORY_NOT_CONFIGURED
  let zoomMandatoryErrorThrown = false;
  try {
    await handleLiveHostAction({
      store,
      actor: qmActor,
      quizId: ev1.id,
      body: { action: 'START_LIVE_QUIZ' },
      now: nowMs,
    });
  } catch (err) {
    const e = err as { details?: { code?: string } } | null;
    if (e?.details?.code === 'ZOOM_MANDATORY_NOT_CONFIGURED') {
      zoomMandatoryErrorThrown = true;
    }
  }
  assert.equal(zoomMandatoryErrorThrown, false);

  // Participant requesting role=1 on a WEBINAR event is strictly capped to role=0 with no ZAK
  const webinarId = 'webinar_cap_test';
  store.seedDoc(`quizzes/${webinarId}`, {
    ...ev1,
    id: webinarId,
    eventType: 'WEBINAR',
    status: 'PUBLISHED',
    webinarConfig: {
      platform: 'ZOOM',
      date: '2026-12-30',
      startTime: '18:00',
      endTime: '19:00',
      hostIds: ['qm_assigned'],
      speakerIds: [],
      coordinatorIds: [],
      externalMeetingId: '89999999999',
      sdkEnabled: true,
      zoomMeetingStatus: 'LIVE',
    },
  } as unknown as Record<string, unknown>);
  store.seedDoc(`registrations/${webinarId}_part_1`, {
    id: `${webinarId}_part_1`,
    quizId: webinarId,
    userId: 'part_1',
    participantId: 'P001',
    fullName: 'Participant One',
    email: 'p1@imamsn.org',
    status: 'REGISTERED',
    registeredAt: nowMs,
  } as unknown as Record<string, unknown>);

  const partToken = await mintFirebaseToken(privateKey, 'part_1', 'p1@imamsn.org', nowSec);
  const handler = createWorkerFetchHandler({
    envOverride: FULL_ZOOM_ENV,
    storeFactory: () => store,
    resolvePublicKey,
    nowFn: () => nowMs,
  });
  const webSig = await handler(
    new Request(`https://api.imamsn.org/api/live/${webinarId}/zoom-signature`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${partToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode: 'MEETING_SDK', role: 1, includeZak: true }),
    }),
    FULL_ZOOM_ENV
  );
  assert.equal(webSig.status, 200);
  const webSigBody = (await webSig.json()) as { role: number; signature: string; zak?: string };
  assert.equal(webSigBody.role, 0);
  assert.equal(webSigBody.zak, undefined);
  const decodedPayload = decodeJwtPart<{ role: number; mn: string }>(webSigBody.signature.split('.')[1]);
  assert.equal(decodedPayload.role, 0);
  assert.equal(decodedPayload.mn, '89999999999');
});

test('zoom-signature resolves meeting host_id instead of falling back to defaultHostUserId when zoomHostUserId is missing', async () => {
  resetZoomRateLimitsForTests();
  resetZoomTokenCacheForTests();
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const { privateKey, resolvePublicKey } = await createEphemeralRsaKeys();
  const { store, ev1 } = seedZoomFixture(nowMs);
  const qmToken = await mintFirebaseToken(privateKey, 'qm_assigned', 'qm@imamsn.org', nowSec);

  store.seedDoc(`event_private/${ev1.id}`, {
    eventId: ev1.id,
    zoomMeetingNumber: '81234567890',
    zoomMeetingStatus: 'SCHEDULED',
    updatedAt: nowMs,
  } as unknown as Record<string, unknown>);

  // Case 1: Meeting details omit host_id -> ZOOM_HOST_ID_UNRESOLVED, never calls defaultHostUserId ZAK
  const calledUrls1: string[] = [];
  const handlerUnresolved = createWorkerFetchHandler({
    envOverride: FULL_ZOOM_ENV,
    storeFactory: () => store,
    resolvePublicKey,
    fetchFn: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      calledUrls1.push(url);
      if (url.includes('/oauth/token')) {
        return new Response(JSON.stringify({ access_token: 's2s_tok_sig', expires_in: 3600 }), {
          status: 200,
        });
      }
      if (url.includes('/meetings/81234567890')) {
        return new Response(JSON.stringify({ id: 81234567890, topic: ev1.title }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    },
    nowFn: () => nowMs,
  });

  const resUnresolved = await handlerUnresolved(
    new Request(`https://api.imamsn.org/api/live/${ev1.id}/zoom-signature`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${qmToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode: 'MEETING_SDK', role: 1, includeZak: true }),
    }),
    FULL_ZOOM_ENV
  );
  assert.equal(resUnresolved.status, 200);
  const bodyUnresolved = (await resUnresolved.json()) as {
    hostAuthorized?: boolean;
    hostAuthErrorCode?: string;
    zak?: string;
  };
  assert.equal(bodyUnresolved.hostAuthorized, false);
  assert.equal(bodyUnresolved.hostAuthErrorCode, 'ZOOM_HOST_ID_UNRESOLVED');
  assert.equal(bodyUnresolved.zak, undefined);
  assert.equal(calledUrls1.some((u) => u.includes('/token?type=zak')), false);

  // Case 2: Meeting details return real host_id -> persists it and requests ZAK for real host_id
  resetZoomRateLimitsForTests();
  const calledUrls2: string[] = [];
  const handlerResolved = createWorkerFetchHandler({
    envOverride: FULL_ZOOM_ENV,
    storeFactory: () => store,
    resolvePublicKey,
    fetchFn: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      calledUrls2.push(url);
      if (url.includes('/oauth/token')) {
        return new Response(JSON.stringify({ access_token: 's2s_tok_sig', expires_in: 3600 }), {
          status: 200,
        });
      }
      if (url.includes('/meetings/81234567890')) {
        return new Response(
          JSON.stringify({ id: 81234567890, topic: ev1.title, host_id: 'actual_host_99' }),
          { status: 200 }
        );
      }
      if (url.includes('/users/actual_host_99/token?type=zak')) {
        return new Response(JSON.stringify({ token: 'zak_actual_host_99' }), { status: 200 });
      }
      return new Response('{}', { status: 500 });
    },
    nowFn: () => nowMs,
  });

  const resResolved = await handlerResolved(
    new Request(`https://api.imamsn.org/api/live/${ev1.id}/zoom-signature`, {
      method: 'POST',
      headers: {
        Origin: ALLOWED_ORIGIN,
        Authorization: `Bearer ${qmToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode: 'MEETING_SDK', role: 1, includeZak: true }),
    }),
    FULL_ZOOM_ENV
  );
  assert.equal(resResolved.status, 200);
  const bodyResolved = (await resResolved.json()) as {
    hostAuthorized?: boolean;
    zak?: string;
  };
  assert.equal(bodyResolved.hostAuthorized, true);
  assert.equal(bodyResolved.zak, 'zak_actual_host_99');
  assert.equal(
    calledUrls2.some((u) => u.includes('/users/actual_host_99/token?type=zak')),
    true
  );
  const updatedPriv = store.rawGet<EventPrivateRecord>(`event_private/${ev1.id}`);
  assert.equal(updatedPriv?.zoomHostUserId, 'actual_host_99');
});


