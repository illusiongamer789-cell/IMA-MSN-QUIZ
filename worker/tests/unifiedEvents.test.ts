import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CURRENT_INTEGRITY_POLICY_VERSION,
  computePolicyContentHash,
} from '../../shared/integrityPolicy';
import { checkRegistrationWindow } from '../../shared/events';
import type { PublicUser, QuizEvent } from '../../shared/types';
import {
  handleCancelEventRegistration,
  handleGetWebinarJoinLink,
  handleImportWebinarAttendance,
  handleMarkWebinarAttendance,
  handleSaveWebinarJoinLink,
  handleValidateEventCoordinators,
} from '../src/handlers/eventHandlers';
import { handleRegisterForQuiz } from '../src/handlers/resultsAndCatalogHandlers';
import type { AuthenticatedActor } from '../src/types';
import { MockFirestoreStore } from './mockStore';

test('registration windows interpret legacy datetime-local timestamps as India Standard Time', () => {
  const now = Date.parse('2026-12-29T09:00:00.000Z'); // 14:30 IST
  const result = checkRegistrationWindow(
    {
      status: 'PUBLISHED',
      registrationOpen: true,
      registrationOpensAt: '2026-12-29T10:00',
      registrationClosesAt: '2026-12-29T16:00',
    },
    now
  );
  assert.deepEqual(result, { open: true });
});

function makeActor(overrides: Partial<AuthenticatedActor> & { role?: PublicUser['role'] } = {}): AuthenticatedActor {
  const uid = overrides.uid ?? 'user_1';
  const role = overrides.role ?? 'PARTICIPANT';
  const user: PublicUser = overrides.user ?? {
    id: uid,
    email: `${uid}@example.com`,
    fullName: `User ${uid}`,
    role,
    participantId: `MSN-${uid.toUpperCase()}`,
    college: 'BJ Medical College',
    state: 'Gujarat',
    batchYear: '2023',
    accountStatus: 'ACTIVE',
    isActive: true,
    createdAt: 1,
    updatedAt: 1,
  };
  return {
    uid,
    email: user.email,
    emailVerified: true,
    role,
    isSuperAdmin: overrides.isSuperAdmin ?? false,
    user,
  };
}

function seedEvent(store: MockFirestoreStore, overrides: Partial<QuizEvent> = {}): QuizEvent {
  const evt: QuizEvent = {
    id: overrides.id ?? 'evt_1',
    eventType: overrides.eventType ?? 'QUIZ',
    title: overrides.title ?? 'Test Event',
    shortDescription: '',
    organizingCommittee: 'IMA MSN',
    category: 'General Medicine',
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
    participantCapacity: 1,
    registeredCount: 0,
    waitlistEnabled: false,
    waitlistedCount: 0,
    questionCount: 0,
    activeSessionCount: 0,
    submittedSessionCount: 0,
    contactName: '',
    contactEmail: '',
    contactPhone: '',
    instructions: '',
    termsAndConditions: 'Fair play terms.',
    flyer: null,
    status: 'PUBLISHED',
    resultApprovalStatus: 'NOT_PREPARED',
    assignedQuizMasterIds: [],
    config: {
      mode: 'INDIVIDUAL',
      securityMode: 'ENHANCED',
      totalDurationSeconds: 3600,
      defaultQuestionTimerSeconds: 45,
      randomizeQuestions: false,
      randomizeOptions: false,
      allowRevisiting: true,
      allowMultipleAttempts: false,
      autoSubmitOnDeadline: true,
      answerDisclosurePolicy: 'AFTER_RESULT_APPROVAL',
      showScoreAfterApproval: true,
      showLiveLeaderboard: false,
      leaderboardEnabled: true,
      tieBreakers: ['TOTAL_RESPONSE_TIME_ASC'],
      scoring: {
        defaultCorrectMarks: 4,
        defaultIncorrectMarks: 0,
        negativeMarkingEnabled: false,
        negativeMarkValue: 0,
        timeBonusEnabled: false,
        timeBonusFormula: 'LINEAR_DECAY',
        minScoreLimit: 0,
        maxScoreLimit: null,
      },
      integrityPolicy: {
        securityMode: 'ENHANCED',
        requireFullscreen: true,
        warningThreshold: 2,
        suspiciousThreshold: 4,
        criticalThreshold: 6,
        debounceWindowMs: 2500,
        correlationWindowMs: 1500,
        restrictCopyPaste: true,
        enableDynamicWatermark: true,
      },
      synchronizedCurrentQuestionIndex: 0,
      synchronizedQuestionStartedAt: null,
    },
    startedAt: null,
    pausedAt: null,
    endedAt: null,
    createdBy: 'admin_1',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
  store.seedDoc(`quizzes/${evt.id}`, evt as unknown as Record<string, unknown>);
  return evt;
}

function seedProfile(store: MockFirestoreStore, uid: string): void {
  store.seedDoc(`participants/${uid}`, {
    userId: uid,
    participantId: `MSN-${uid.toUpperCase()}`,
    fullName: `Participant ${uid}`,
    email: `${uid}@example.com`,
    college: 'BJ Medical College',
    batchYear: '2023',
    state: 'Gujarat',
    registrationCount: 0,
    updatedAt: 1,
  });
}

test('Quiz registration requires consent; Webinar & Offline succeed WITHOUT exam consent', async () => {
  const store = new MockFirestoreStore();
  const student = makeActor({ uid: 'p1', role: 'PARTICIPANT' });
  seedProfile(store, 'p1');

  const quiz = seedEvent(store, { id: 'q_consent', eventType: 'QUIZ', participantCapacity: 10 });
  const web = seedEvent(store, { id: 'w_free', eventType: 'WEBINAR', participantCapacity: 10 });
  const off = seedEvent(store, { id: 'o_free', eventType: 'OFFLINE', participantCapacity: 10 });

  // Quiz without consent -> 400
  await assert.rejects(
    () => handleRegisterForQuiz({ store, actor: student, quizId: quiz.id, body: {} }),
    /Examination Integrity/i
  );

  // Quiz with valid consent -> succeeds and records enrollment_consents
  const hash = await computePolicyContentHash(quiz.termsAndConditions);
  const qRes = await handleRegisterForQuiz({
    store,
    actor: student,
    quizId: quiz.id,
    body: {
      consent: {
        accepted: true,
        policyVersion: CURRENT_INTEGRITY_POLICY_VERSION,
        policyContentHash: hash,
      },
    },
  });
  assert.equal(qRes.registration.status, 'REGISTERED');
  assert.ok(qRes.consent);

  // Webinar without consent -> succeeds, NO consent record
  const wRes = await handleRegisterForQuiz({ store, actor: student, quizId: web.id, body: {} });
  assert.equal(wRes.registration.status, 'REGISTERED');
  assert.equal(wRes.consent, null);
  assert.equal(store.rawGet(`enrollment_consents/${web.id}_p1`), null);

  // Offline without consent -> succeeds, NO consent record
  const oRes = await handleRegisterForQuiz({ store, actor: student, quizId: off.id, body: {} });
  assert.equal(oRes.registration.status, 'REGISTERED');
  assert.equal(oRes.consent, null);
  assert.equal(store.rawGet(`enrollment_consents/${off.id}_p1`), null);
});

test('Capacity enforcement, duplicate rejection, waitlist enrollment, and cancellation promotion', async () => {
  const store = new MockFirestoreStore();
  const u1 = makeActor({ uid: 'u1' });
  const u2 = makeActor({ uid: 'u2' });
  seedProfile(store, 'u1');
  seedProfile(store, 'u2');

  seedEvent(store, {
    id: 'off_wl',
    eventType: 'OFFLINE',
    participantCapacity: 1,
    waitlistEnabled: true,
  });

  const r1 = await handleRegisterForQuiz({ store, actor: u1, quizId: 'off_wl', now: 1000 });
  assert.equal(r1.registration.status, 'REGISTERED');

  // Duplicate rejected
  await assert.rejects(
    () => handleRegisterForQuiz({ store, actor: u1, quizId: 'off_wl', now: 1001 }),
    /already registered/i
  );

  // Second user -> WAITLISTED position 1
  const r2 = await handleRegisterForQuiz({ store, actor: u2, quizId: 'off_wl', now: 1002 });
  assert.equal(r2.registration.status, 'WAITLISTED');
  assert.equal(r2.waitlisted, true);
  assert.equal(r2.registration.waitlistPosition, 1);

  // Cancel u1 -> u2 automatically promoted to REGISTERED
  const cancelRes = await handleCancelEventRegistration({
    store,
    actor: u1,
    eventId: 'off_wl',
    now: 2000,
  });
  assert.equal(cancelRes.registration.status, 'CANCELLED');
  assert.equal(cancelRes.promotedUserId, 'u2');
  const u2Fresh = store.rawGet<{ status: string }>('registrations/off_wl_u2');
  assert.equal(u2Fresh?.status, 'REGISTERED');
});

test('Protected webinar join link is strictly gated to authorized users and REGISTERED participants', async () => {
  const store = new MockFirestoreStore();
  const admin = makeActor({ uid: 'admin_1', role: 'ADMIN', isSuperAdmin: true });
  const regStudent = makeActor({ uid: 's_reg' });
  const wlStudent = makeActor({ uid: 's_wl' });
  const stranger = makeActor({ uid: 's_out' });
  seedProfile(store, 's_reg');
  seedProfile(store, 's_wl');

  seedEvent(store, {
    id: 'web_sec',
    eventType: 'WEBINAR',
    participantCapacity: 1,
    waitlistEnabled: true,
    webinarConfig: {
      platform: 'ZOOM',
      date: '2026-08-01',
      startTime: '10:00',
      endTime: '11:00',
      hostIds: [],
      speakerIds: [],
      coordinatorIds: [],
    },
  });

  await handleSaveWebinarJoinLink({
    store,
    actor: admin,
    eventId: 'web_sec',
    body: { joinUrl: 'https://zoom.us/j/1234567890' },
  });

  await handleRegisterForQuiz({ store, actor: regStudent, quizId: 'web_sec' });
  await handleRegisterForQuiz({ store, actor: wlStudent, quizId: 'web_sec' }); // WAITLISTED

  // Admin and REGISTERED participant succeed
  const aLink = await handleGetWebinarJoinLink({ store, actor: admin, eventId: 'web_sec' });
  assert.equal(aLink.joinUrl, 'https://zoom.us/j/1234567890');
  const sLink = await handleGetWebinarJoinLink({ store, actor: regStudent, eventId: 'web_sec' });
  assert.equal(sLink.joinUrl, 'https://zoom.us/j/1234567890');

  // WAITLISTED and unregistered participants rejected
  await assert.rejects(
    () => handleGetWebinarJoinLink({ store, actor: wlStudent, eventId: 'web_sec' }),
    /restricted/i
  );
  await assert.rejects(
    () => handleGetWebinarJoinLink({ store, actor: stranger, eventId: 'web_sec' }),
    /restricted/i
  );
});

test('Webinar attendance supports manual marking, multi-session import aggregation, and blocks YouTube automated Zoom import', async () => {
  const store = new MockFirestoreStore();
  const admin = makeActor({ uid: 'admin_1', role: 'ADMIN', isSuperAdmin: true });
  const p1 = makeActor({ uid: 'p1' });
  seedProfile(store, 'p1');

  seedEvent(store, {
    id: 'web_att',
    eventType: 'WEBINAR',
    participantCapacity: 10,
    webinarConfig: {
      platform: 'ZOOM',
      date: '2026-08-01',
      startTime: '10:00',
      endTime: '11:00',
      hostIds: [],
      speakerIds: [],
      coordinatorIds: [],
    },
  });
  await handleRegisterForQuiz({ store, actor: p1, quizId: 'web_att' });

  // Import two join/rejoin sessions for p1 (total 1200s -> ATTENDED)
  const imp = await handleImportWebinarAttendance({
    store,
    actor: admin,
    eventId: 'web_att',
    body: {
      source: 'ZOOM_WEBHOOK',
      rows: [
        { email: 'p1@example.com', joinTime: '2026-08-01T10:00:00Z', leaveTime: '2026-08-01T10:10:00Z' },
        { email: 'p1@example.com', joinTime: '2026-08-01T10:15:00Z', leaveTime: '2026-08-01T10:25:00Z' },
        { email: 'missing@example.com', durationMinutes: 30 },
      ],
    },
  });
  assert.equal(imp.importedCount, 1);
  assert.equal(imp.unmatchedCount, 1);
  const rec = store.rawGet<{ status: string; totalDurationSeconds: number; joinCount: number }>(
    'event_attendance/web_att_p1'
  );
  assert.equal(rec?.status, 'ATTENDED');
  assert.equal(rec?.totalDurationSeconds, 1200);
  assert.equal(rec?.joinCount, 2);

  // Manual override
  const m = await handleMarkWebinarAttendance({
    store,
    actor: admin,
    eventId: 'web_att',
    body: { userId: 'p1', status: 'PARTIALLY_ATTENDED', durationMinutes: 15 },
  });
  assert.equal(m.record.status, 'PARTIALLY_ATTENDED');
  assert.equal(m.record.source, 'MANUAL');

  // Unrelated participant cannot mark attendance
  await assert.rejects(
    () =>
      handleMarkWebinarAttendance({
        store,
        actor: p1,
        eventId: 'web_att',
        body: { userId: 'p1', status: 'ATTENDED' },
      }),
    /not authorized/i
  );

  // YouTube Live rejects ZOOM_WEBHOOK source
  seedEvent(store, {
    id: 'web_yt',
    eventType: 'WEBINAR',
    webinarConfig: {
      platform: 'YOUTUBE_LIVE',
      date: '2026-08-01',
      startTime: '10:00',
      endTime: '11:00',
      hostIds: [],
      speakerIds: [],
      coordinatorIds: [],
    },
  });
  await assert.rejects(
    () =>
      handleImportWebinarAttendance({
        store,
        actor: admin,
        eventId: 'web_yt',
        body: { source: 'ZOOM_WEBHOOK', rows: [{ email: 'p1@example.com', durationMinutes: 20 }] },
      }),
    /YouTube Live/i
  );
});

test('Backend coordinator validation enforces state scope matching', async () => {
  const store = new MockFirestoreStore();
  const admin = makeActor({ uid: 'admin_1', role: 'ADMIN', isSuperAdmin: true });
  store.seedDoc('users/u_gj', { id: 'u_gj', fullName: 'Gujarat Coord', role: 'QUIZ_MASTER', state: 'Gujarat' });
  store.seedDoc('users/u_mh', { id: 'u_mh', fullName: 'MH Coord', role: 'QUIZ_MASTER', state: 'Maharashtra' });

  const check = await handleValidateEventCoordinators({
    store,
    actor: admin,
    body: {
      competitionScope: 'STATE_LEVEL',
      stateScope: 'Gujarat',
      quizCoordinatorIds: ['u_gj', 'u_mh'],
    },
  });
  assert.equal(check.valid, false);
  assert.equal(check.rejected.length, 1);
  assert.equal(check.rejected[0].userId, 'u_mh');
});

test('Zoom SDK attendance import deduplicates externalSessionId and chunks batchWrite under 500 ops', async () => {
  const store = new MockFirestoreStore();
  const batchSizes: number[] = [];
  const wrappedStore = {
    getDoc: store.getDoc.bind(store),
    setDoc: store.setDoc.bind(store),
    patchDoc: store.patchDoc.bind(store),
    deleteDoc: store.deleteDoc.bind(store),
    queryCollection: store.queryCollection.bind(store),
    runTransaction: store.runTransaction.bind(store),
    async batchWrite(ops: Parameters<typeof store.batchWrite>[0]) {
      batchSizes.push(ops.length);
      return store.batchWrite(ops);
    },
  };

  const admin = makeActor({ uid: 'admin_1', role: 'ADMIN', isSuperAdmin: true });
  seedEvent(store, {
    id: 'web_zoom_scale',
    eventType: 'WEBINAR',
    participantCapacity: 1000,
    webinarConfig: {
      platform: 'ZOOM',
      date: '2026-08-01',
      startTime: '10:00',
      endTime: '11:00',
      hostIds: [],
      speakerIds: [],
      coordinatorIds: [],
      sdkEnabled: true,
      externalProvider: 'ZOOM_SDK',
      externalMeetingId: '9876543210',
    },
  });

  // Seed 450 registered participants to confirm chunked batchWrite (<= 400 per batch)
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 450; i += 1) {
    const uid = `z_${i}`;
    seedProfile(store, uid);
    store.seedDoc(`registrations/web_zoom_scale_${uid}`, {
      id: `web_zoom_scale_${uid}`,
      quizId: 'web_zoom_scale',
      userId: uid,
      participantId: `MSN-Z-${i}`,
      fullName: `Zoom User ${i}`,
      email: `z_${i}@example.com`,
      college: 'BJMC',
      batchYear: '2023',
      state: 'Gujarat',
      status: 'REGISTERED',
      registeredAt: 100 + i,
    });
    rows.push({
      email: `z_${i}@example.com`,
      joinTime: '2026-08-01T10:00:00Z',
      leaveTime: '2026-08-01T10:20:00Z',
      externalSessionId: `zsess_${i}_1`,
      externalParticipantId: `zoom_reg_${i}`,
      externalEventId: 'zoom_uuid_abc',
    });
  }
  // Inject a duplicate webhook delivery for z_0 with same externalSessionId
  rows.push({
    email: 'z_0@example.com',
    joinTime: '2026-08-01T10:00:00Z',
    leaveTime: '2026-08-01T10:20:00Z',
    externalSessionId: 'zsess_0_1',
    externalParticipantId: 'zoom_reg_0',
    externalEventId: 'zoom_uuid_abc',
  });

  const res = await handleImportWebinarAttendance({
    store: wrappedStore,
    actor: admin,
    eventId: 'web_zoom_scale',
    body: { source: 'ZOOM_WEBHOOK', rows },
  });
  assert.equal(res.importedCount, 450);
  assert.equal(batchSizes.length, 2);
  assert.ok(batchSizes.every((size) => size <= 400));

  const z0 = store.rawGet<{
    totalDurationSeconds: number;
    joinCount: number;
    externalParticipantId?: string;
    externalEventId?: string;
  }>('event_attendance/web_zoom_scale_z_0');
  assert.equal(z0?.totalDurationSeconds, 1200);
  assert.equal(z0?.joinCount, 1);
  assert.equal(z0?.externalParticipantId, 'zoom_reg_0');
  assert.equal(z0?.externalEventId, 'zoom_uuid_abc');
});
