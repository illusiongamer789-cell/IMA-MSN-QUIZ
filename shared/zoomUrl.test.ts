import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveEventAvailabilityBadge,
  deriveZoomAvailabilityBadge,
  formatIstDateTime,
  formatZoomLifecycleLabel,
  isZoomEnabledForEvent,
  isZoomMeetingConfiguredForEvent,
  parseZoomMeetingUrl,
  sanitizeZoomMeetingDigits,
} from './zoomUrl';
import { buildRegistrationsWorkbook, buildWebinarAttendanceWorkbook } from './excelReports';
import type { EventAttendanceRecord, QuizEvent, RegistrationRecord } from './types';

test('parseZoomMeetingUrl extracts meeting ID and optional passcode safely', () => {
  const withPwd = parseZoomMeetingUrl('https://zoom.us/j/81234567890?pwd=AbC123.xyz');
  assert.equal(withPwd.isValid, true);
  assert.equal(withPwd.meetingNumber, '81234567890');
  assert.equal(withPwd.passcode, 'AbC123.xyz');
  assert.equal(withPwd.meetingType, 'MEETING');
  assert.equal(withPwd.canonicalUrl, 'https://zoom.us/j/81234567890?pwd=AbC123.xyz');

  // Never assumes passcode is always present
  const noPwd = parseZoomMeetingUrl('https://us02web.zoom.us/j/81234567891');
  assert.equal(noPwd.isValid, true);
  assert.equal(noPwd.meetingNumber, '81234567891');
  assert.equal(noPwd.passcode, undefined);
  assert.equal(noPwd.canonicalUrl, 'https://us02web.zoom.us/j/81234567891');

  // Webinar /w/ link and zoomgov.com link
  const webinar = parseZoomMeetingUrl('https://zoom.us/w/98765432109?tk=secret&pwd=pass');
  assert.equal(webinar.isValid, true);
  assert.equal(webinar.meetingNumber, '98765432109');
  assert.equal(webinar.meetingType, 'WEBINAR');
  assert.equal(webinar.passcode, 'pass');
  assert.equal(webinar.canonicalUrl?.includes('tk='), false);

  const gov = parseZoomMeetingUrl('https://ima.zoomgov.com/j/123456789012');
  assert.equal(gov.isValid, true);
  assert.equal(gov.meetingNumber, '123456789012');

  // Strips host-only ZAK from /s/ links
  const startLink = parseZoomMeetingUrl('https://zoom.us/s/81234567890?zak=super_secret_zak');
  assert.equal(startLink.isValid, true);
  assert.equal(startLink.canonicalUrl?.includes('zak='), false);

  // Web client /wc/join/ format
  const wcJoin = parseZoomMeetingUrl('https://zoom.us/wc/join/81234567892');
  assert.equal(wcJoin.isValid, true);
  assert.equal(wcJoin.meetingNumber, '81234567892');
});

test('parseZoomMeetingUrl rejects non-HTTPS, unrelated, credential-bearing, and malformed links', () => {
  assert.equal(parseZoomMeetingUrl('').isValid, false);
  assert.equal(parseZoomMeetingUrl('http://zoom.us/j/81234567890').isValid, false);
  assert.equal(parseZoomMeetingUrl('javascript:alert(1)').isValid, false);
  assert.equal(parseZoomMeetingUrl('https://evil-zoom.us.attacker.com/j/81234567890').isValid, false);
  assert.equal(parseZoomMeetingUrl('https://user:pass@zoom.us/j/81234567890').isValid, false);
  assert.equal(parseZoomMeetingUrl('https://youtube.com/live/abcdef').isValid, false);
  assert.equal(parseZoomMeetingUrl('https://zoom.us/j/12345').isValid, false);
  assert.equal(parseZoomMeetingUrl('https://zoom.us/account/profile').isValid, false);
});

test('sanitizeZoomMeetingDigits cleans spaces/hyphens and validates 9-12 digits', () => {
  assert.equal(sanitizeZoomMeetingDigits('812 3456-7890'), '81234567890');
  assert.equal(sanitizeZoomMeetingDigits('12345678'), null);
  assert.equal(sanitizeZoomMeetingDigits('1234567890123'), null);
  assert.equal(sanitizeZoomMeetingDigits('abc'), null);
});

test('deriveEventAvailabilityBadge, deriveZoomAvailabilityBadge and IST formatting work accurately', () => {
  const now = Date.parse('2026-06-01T10:00:00+05:30');

  assert.equal(
    deriveEventAvailabilityBadge(
      { status: 'PUBLISHED', registrationOpen: true, quizStartsAt: '2026-06-01T10:30' },
      now
    ),
    'Starting soon'
  );
  assert.equal(
    deriveEventAvailabilityBadge(
      { status: 'PUBLISHED', registrationOpen: true, quizStartsAt: '2026-06-05T10:00' },
      now
    ),
    'Registration open'
  );
  assert.equal(
    deriveEventAvailabilityBadge(
      { status: 'LIVE', registrationOpen: false, quizStartsAt: '2026-06-01T10:00' },
      now
    ),
    'Live now'
  );
  assert.equal(
    deriveEventAvailabilityBadge(
      { status: 'COMPLETED', registrationOpen: false, quizStartsAt: '2026-06-01T10:00' },
      now
    ),
    'Completed'
  );
  assert.equal(
    deriveEventAvailabilityBadge(
      { status: 'ARCHIVED', registrationOpen: false, quizStartsAt: '2026-06-01T10:00' },
      now
    ),
    'Cancelled'
  );

  assert.equal(
    deriveZoomAvailabilityBadge({
      webinarConfig: {
        platform: 'ZOOM',
        date: '',
        startTime: '',
        endTime: '',
        hostIds: [],
        speakerIds: [],
        coordinatorIds: [],
        zoomMeetingStatus: 'NOT_CONFIGURED',
      },
    }),
    'Zoom not configured'
  );
  assert.equal(
    deriveZoomAvailabilityBadge({
      webinarConfig: {
        platform: 'ZOOM',
        date: '',
        startTime: '',
        endTime: '',
        hostIds: [],
        speakerIds: [],
        coordinatorIds: [],
        zoomMeetingStatus: 'FAILED',
      },
    }),
    'Zoom unavailable'
  );
  assert.equal(
    deriveZoomAvailabilityBadge({
      webinarConfig: {
        platform: 'ZOOM',
        date: '',
        startTime: '',
        endTime: '',
        hostIds: [],
        speakerIds: [],
        coordinatorIds: [],
        externalMeetingId: '81234567890',
        sdkEnabled: true,
        zoomMeetingStatus: 'LIVE',
      },
    }),
    'Zoom live now'
  );
  assert.equal(deriveZoomAvailabilityBadge({}), null);
  assert.equal(
    isZoomEnabledForEvent({
      webinarConfig: {
        platform: 'ZOOM',
        date: '',
        startTime: '',
        endTime: '',
        hostIds: [],
        speakerIds: [],
        coordinatorIds: [],
      },
    }),
    true
  );
  assert.equal(
    isZoomMeetingConfiguredForEvent({
      webinarConfig: {
        platform: 'ZOOM',
        date: '',
        startTime: '',
        endTime: '',
        hostIds: [],
        speakerIds: [],
        coordinatorIds: [],
      },
    }),
    false
  );
  assert.equal(formatZoomLifecycleLabel('RECONNECTING'), 'Reconnecting');
  assert.ok(formatIstDateTime('2026-06-01T14:30').endsWith('IST'));
});

test('Excel registrations and attendance exports remain compatible with Zoom-enabled quizzes', async () => {
  const quiz = {
    id: 'quiz_zoom_1',
    eventType: 'QUIZ',
    title: 'Cardiology Zoom Quiz',
    competitionScope: 'NATIONAL_COUNCIL',
    webinarConfig: {
      platform: 'ZOOM',
      date: '2026-06-01',
      startTime: '18:00',
      endTime: '19:00',
      hostIds: [],
      speakerIds: [],
      coordinatorIds: [],
      externalMeetingId: '81234567890',
      sdkEnabled: true,
      zoomMeetingStatus: 'ENDED',
    },
  } as unknown as QuizEvent;

  const reg = {
    id: 'quiz_zoom_1_u1',
    quizId: 'quiz_zoom_1',
    userId: 'u1',
    participantId: 'IMAMSN-2026-000101',
    fullName: 'Dr. Test',
    email: 'test@imamsn.org',
    college: 'AIIMS',
    state: 'Delhi',
    batchYear: '2023',
    registeredAt: 1_756_000_000_000,
    status: 'REGISTERED',
    mobileLast4: '1234',
  } as unknown as RegistrationRecord;

  const att = {
    id: 'quiz_zoom_1_u1',
    eventId: 'quiz_zoom_1',
    userId: 'u1',
    participantId: 'IMAMSN-2026-000101',
    fullName: 'Dr. Test',
    email: 'test@imamsn.org',
    college: 'AIIMS',
    state: 'Delhi',
    batchYear: '2023',
    registrationStatus: 'REGISTERED',
    status: 'ATTENDED',
    totalDurationSeconds: 1800,
    joinCount: 1,
    sessions: [],
    source: 'ZOOM_MEETING_SDK',
    createdAt: 1_756_000_000_000,
    updatedAt: 1_756_001_800_000,
  } as unknown as EventAttendanceRecord;

  const regWb = await buildRegistrationsWorkbook({
    titleLabel: 'Zoom Quiz Registrations',
    registrations: [reg],
    eventById: new Map([[quiz.id, quiz]]),
    attendanceByKey: new Map([[`${quiz.id}_${reg.userId}`, att]]),
    includeFullMobile: false,
    decryptedMobileByRegId: {},
  });
  const regSheet = regWb.getWorksheet('Registrations');
  assert.ok(regSheet);
  assert.equal(regSheet!.rowCount, 2);

  const attWb = await buildWebinarAttendanceWorkbook({
    event: quiz,
    registrations: [reg],
    attendanceRecords: [att],
  });
  assert.ok(attWb.worksheets.length >= 1);
});
