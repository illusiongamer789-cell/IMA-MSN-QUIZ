import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';
import {
  MEDICAL_SUBJECTS,
  getEffectiveEventType,
  isUserEligibleForEventLevel,
} from './events';
import {
  buildQuizResultsWorkbook,
  buildRegistrationsWorkbook,
  buildWebinarAttendanceWorkbook,
  workbookToBytes,
} from './excelReports';
import type {
  EventAttendanceRecord,
  LiveQuizSessionState,
  LiveResponseRecord,
  QuestionPublic,
  QuestionResponseRecord,
  QuizEvent,
  QuizReportRecord,
  QuizSessionRecord,
  RegistrationRecord,
} from './types';

function makeBaseEvent(overrides: Partial<QuizEvent> = {}): QuizEvent {
  return {
    id: 'evt_test_1',
    title: 'National Cardiology Quiz 2026',
    shortDescription: 'Test quiz',
    organizingCommittee: 'IMA MSN National Council 2026',
    category: 'General Medicine',
    competitionScope: 'NATIONAL_COUNCIL',
    eligibilityCriteria: 'MBBS',
    targetAudience: 'MBBS Students',
    collegeRestrictions: 'All',
    yearRestrictions: 'All',
    registrationOpensAt: '',
    registrationClosesAt: '',
    registrationOpen: true,
    quizStartsAt: '',
    durationMinutes: 30,
    participantCapacity: 100,
    registeredCount: 2,
    questionCount: 3,
    activeSessionCount: 0,
    submittedSessionCount: 1,
    contactName: 'Dr. Lead',
    contactEmail: 'lead@example.com',
    contactPhone: '',
    instructions: 'Follow rules',
    termsAndConditions: 'Standard T&C',
    flyer: null,
    status: 'COMPLETED',
    resultApprovalStatus: 'APPROVED_PUBLISHED',
    assignedQuizMasterIds: ['qm_1'],
    config: {
      mode: 'INDIVIDUAL',
      securityMode: 'ENHANCED',
      totalDurationSeconds: 1800,
      defaultQuestionTimerSeconds: 45,
      randomizeQuestions: true,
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
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

test('MEDICAL_SUBJECTS has exact 19 required medical subjects', () => {
  assert.equal(MEDICAL_SUBJECTS.length, 19);
  assert.equal(MEDICAL_SUBJECTS[0], 'Anatomy');
  assert.equal(MEDICAL_SUBJECTS[6], 'Forensic Medicine and Toxicology (FMT)');
  assert.equal(MEDICAL_SUBJECTS[11], 'Dermatology, Venereology and Leprosy (DVL)');
  assert.equal(MEDICAL_SUBJECTS[15], 'Otorhinolaryngology (ENT)');
  assert.equal(MEDICAL_SUBJECTS[16], 'Obstetrics and Gynaecology (OBG)');
  assert.equal(MEDICAL_SUBJECTS[18], 'Radiodiagnosis');
  assert.equal(getEffectiveEventType(makeBaseEvent({ eventType: undefined })), 'QUIZ');
  assert.equal(getEffectiveEventType(makeBaseEvent({ eventType: 'WEBINAR' })), 'WEBINAR');
  assert.equal(getEffectiveEventType(makeBaseEvent({ eventType: 'OFFLINE' })), 'OFFLINE');
});

test('isUserEligibleForEventLevel enforces National, State, and College scopes', () => {
  const gujaratUser = {
    role: 'QUIZ_MASTER' as const,
    state: 'Gujarat',
    college: 'BJ Medical College',
  };
  assert.equal(isUserEligibleForEventLevel(gujaratUser, 'NATIONAL_COUNCIL'), true);
  assert.equal(isUserEligibleForEventLevel(gujaratUser, 'STATE_LEVEL', 'Gujarat'), true);
  assert.equal(isUserEligibleForEventLevel(gujaratUser, 'STATE_LEVEL', 'Karnataka'), false);
  assert.equal(isUserEligibleForEventLevel(gujaratUser, 'INTERCOLLEGE', undefined, 'BJ Medical'), true);
  assert.equal(isUserEligibleForEventLevel(gujaratUser, 'INTERCOLLEGE', undefined, 'AIIMS'), false);
});

test('buildRegistrationsWorkbook generates styled multi-sheet Excel with statuses and masked mobile', async () => {
  const event = makeBaseEvent({ id: 'web_1', eventType: 'WEBINAR', title: 'ECG Webinar' });
  const regs: RegistrationRecord[] = [
    {
      id: 'web_1_u1',
      quizId: 'web_1',
      eventType: 'WEBINAR',
      userId: 'u1',
      participantId: 'MSN-101',
      fullName: 'Aarav Patel',
      email: 'aarav@example.com',
      mobileLast4: '4321',
      college: 'BJMC',
      batchYear: '2023',
      state: 'Gujarat',
      status: 'REGISTERED',
      registeredAt: 1700000100000,
    },
    {
      id: 'web_1_u2',
      quizId: 'web_1',
      eventType: 'WEBINAR',
      userId: 'u2',
      participantId: 'MSN-102',
      fullName: 'Diya Shah',
      email: 'diya@example.com',
      mobileLast4: '8765',
      college: 'GMC',
      batchYear: '2024',
      state: 'Gujarat',
      status: 'WAITLISTED',
      waitlistPosition: 1,
      registeredAt: 1700000200000,
    },
    {
      id: 'web_1_u3',
      quizId: 'web_1',
      eventType: 'WEBINAR',
      userId: 'u3',
      participantId: 'MSN-103',
      fullName: 'Kabir Mehta',
      email: 'kabir@example.com',
      college: 'AIIMS',
      batchYear: '2022',
      state: 'Delhi',
      status: 'CANCELLED',
      registeredAt: 1700000300000,
    },
  ];

  const wb = await buildRegistrationsWorkbook({
    registrations: regs,
    eventById: new Map([[event.id, event]]),
    includeFullMobile: false,
  });
  const bytes = await workbookToBytes(wb);

  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  assert.equal(loaded.worksheets.length, 2);
  const regSheet = loaded.getWorksheet('Registrations');
  assert.ok(regSheet);
  assert.equal(regSheet.rowCount, 4); // header + 3 rows
  assert.ok(regSheet.autoFilter);
  const summarySheet = loaded.getWorksheet('Summary');
  assert.ok(summarySheet);

  const values = [
    String(regSheet.getRow(2).values),
    String(regSheet.getRow(3).values),
    String(regSheet.getRow(4).values),
  ].join(' | ');
  assert.match(values, /REGISTERED/);
  assert.match(values, /WAITLISTED/);
  assert.match(values, /CANCELLED/);
  assert.match(values, /4321/);
});

test('buildWebinarAttendanceWorkbook separates attendance dataset and calculates summary percentage', async () => {
  const event = makeBaseEvent({ id: 'web_2', eventType: 'WEBINAR', title: 'Neuro Webinar' });
  const regs: RegistrationRecord[] = [
    {
      id: 'web_2_u1',
      quizId: 'web_2',
      userId: 'u1',
      participantId: 'MSN-201',
      fullName: 'Riya Verma',
      email: 'riya@example.com',
      college: 'AIIMS',
      batchYear: '2023',
      state: 'Delhi',
      status: 'REGISTERED',
      registeredAt: 1700000000000,
    },
    {
      id: 'web_2_u2',
      quizId: 'web_2',
      userId: 'u2',
      participantId: 'MSN-202',
      fullName: 'Neel Joshi',
      email: 'neel@example.com',
      college: 'KEM',
      batchYear: '2024',
      state: 'Maharashtra',
      status: 'REGISTERED',
      registeredAt: 1700000000000,
    },
  ];
  const att: EventAttendanceRecord[] = [
    {
      id: 'web_2_u1',
      eventId: 'web_2',
      userId: 'u1',
      participantId: 'MSN-201',
      fullName: 'Riya Verma',
      email: 'riya@example.com',
      college: 'AIIMS',
      state: 'Delhi',
      batchYear: '2023',
      registrationStatus: 'REGISTERED',
      status: 'ATTENDED',
      firstJoinAt: 1700000000000,
      lastLeaveAt: 1700003600000,
      totalDurationSeconds: 3600,
      joinCount: 2,
      sessions: [],
      source: 'ZOOM_WEBHOOK',
      markedBy: 'admin_1',
      createdAt: 1700004000000,
      updatedAt: 1700004000000,
    },
  ];

  const wb = await buildWebinarAttendanceWorkbook({
    event,
    registrations: regs,
    attendanceRecords: att,
  });
  const bytes = await workbookToBytes(wb);
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  assert.equal(loaded.worksheets.length, 2);
  const partWs = loaded.getWorksheet('Participant Attendance');
  assert.ok(partWs);
  assert.equal(partWs.rowCount, 3);
  const joined = `${String(partWs.getRow(2).values)} | ${String(partWs.getRow(3).values)}`;
  assert.match(joined, /ATTENDED/);
  assert.match(joined, /NOT VERIFIED/);
});

test('buildQuizResultsWorkbook creates EXACTLY 2 sheets with genuine merged headers, canonical ordering, and live + individual reconciliation', async () => {
  const base = makeBaseEvent();
  const quiz = makeBaseEvent({
    id: 'quiz_m1',
    questionCount: 4,
    config: { ...base.config, mode: 'SYNCHRONIZED' },
  });
  const questions: QuestionPublic[] = [
    { id: 'q1', quizId: 'quiz_m1', orderIndex: 0, stem: 'Q1', options: ['A', 'B'], marks: 4, timerSeconds: 30, createdBy: 'qm_1', createdAt: 1, updatedAt: 1 },
    { id: 'q2', quizId: 'quiz_m1', orderIndex: 1, stem: 'Q2', options: ['A', 'B'], marks: 4, timerSeconds: 30, createdBy: 'qm_1', createdAt: 1, updatedAt: 1 },
    { id: 'q3', quizId: 'quiz_m1', orderIndex: 2, stem: 'Q3', options: ['A', 'B'], marks: 4, timerSeconds: 30, createdBy: 'qm_1', createdAt: 1, updatedAt: 1 },
    { id: 'q4', quizId: 'quiz_m1', orderIndex: 3, stem: 'Q4', options: ['A', 'B'], marks: 4, timerSeconds: 30, createdBy: 'qm_1', createdAt: 1, updatedAt: 1 },
  ];
  const regs: RegistrationRecord[] = [
    { id: 'quiz_m1_u1', quizId: 'quiz_m1', userId: 'u1', participantId: 'P001', fullName: 'Alice', email: 'a@x.com', college: 'C1', batchYear: '2023', state: 'GJ', status: 'REGISTERED', registeredAt: 10 },
    { id: 'quiz_m1_u2', quizId: 'quiz_m1', userId: 'u2', participantId: 'P002', fullName: 'Bob', email: 'b@x.com', college: 'C2', batchYear: '2023', state: 'MH', status: 'REGISTERED', registeredAt: 11 },
  ];
  const sessions: QuizSessionRecord[] = [
    {
      id: 'sess_u1',
      quizId: 'quiz_m1',
      userId: 'u1',
      participantId: 'P001',
      participantName: 'Alice',
      college: 'C1',
      batchYear: '2023',
      status: 'SUBMITTED',
      startedAt: 100,
      deadlineAt: 1900,
      lastActiveAt: 500,
      submittedAt: 500,
      autoSubmitted: false,
      questionOrder: ['q2', 'q1', 'q3', 'q4'], // Randomized order!
      optionMaps: {},
      questionOpenedAt: {},
      currentQuestionIndex: 3,
      integrityRiskLevel: 'NORMAL',
      deviceInfo: {
        viewportWidth: 1280,
        viewportHeight: 800,
        isTabletSuspected: false,
        fullscreenSupported: true,
      },
    },
  ];
  const responses: QuestionResponseRecord[] = [
    // Duplicate older response for q1 (should be overridden by newer one)
    { id: 'r_old', quizId: 'quiz_m1', sessionId: 'sess_u1', userId: 'u1', participantId: 'P001', questionId: 'q1', selectedOriginalOptionIndex: 1, isCorrect: false, awardedMarks: 0, deliveredAt: 100, responseTimeMs: 8000, answeredAt: 150, updatedAt: 150 },
    { id: 'r_new', quizId: 'quiz_m1', sessionId: 'sess_u1', userId: 'u1', participantId: 'P001', questionId: 'q1', selectedOriginalOptionIndex: 0, isCorrect: true, awardedMarks: 4, deliveredAt: 150, responseTimeMs: 4500, answeredAt: 200, updatedAt: 200 },
  ];
  const liveResponses: LiveResponseRecord[] = [
    // Synchronized live response for q2 without timing
    { id: 'lr_u1_q2', quizId: 'quiz_m1', sessionId: 'sess_u1', userId: 'u1', participantId: 'P001', participantName: 'Alice', college: 'C1', batchYear: '2023', questionId: 'q2', selectedOptionIndex: 1, isCorrect: false, awardedMarks: 0, maxMarks: 4, releasedAt: 250, responseTimeMs: null as unknown as number, submittedAt: 300 },
  ];
  const liveState: LiveQuizSessionState = {
    quizId: 'quiz_m1',
    status: 'ENDED',
    stage: 'SESSION_ENDED',
    currentQuestionIndex: 3,
    currentQuestionId: null,
    releasedQuestionIds: ['q1', 'q2', 'q3'],
    skippedQuestionIds: ['q3'],
    questionTimeLimitSeconds: 30,
    questionReleasedAt: null,
    questionDeadlineAt: null,
    timerStatus: 'LOCKED',
    timerPausedRemainingMs: null,
    timerTotalPausedMs: 0,
    responsesLocked: true,
    answerRevealed: true,
    explanationVisible: true,
    displayLeaderboard: false,
    participantCanViewLeaderboard: false,
    leaderboardVisibleLimit: 10,
    leaderboardVersion: 1,
    updatedAt: 500,
  };
  const report: QuizReportRecord = {
    id: 'quiz_m1',
    quizId: 'quiz_m1',
    quizTitle: quiz.title,
    preparedBy: 'qm_1',
    preparedByName: 'QM',
    preparedAt: 600,
    approvalStatus: 'APPROVED_PUBLISHED',
    totalRegistered: 2,
    totalStarted: 1,
    totalSubmitted: 1,
    flaggedSessionsCount: 0,
    averageScore: 4,
    highestScore: 4,
    lowestScore: 4,
    leaderboard: [
      {
        rank: 1,
        sessionId: 'sess_u1',
        participantId: 'P001',
        participantName: 'Alice',
        college: 'C1',
        batchYear: '2023',
        totalScore: 4,
        maxPossibleScore: 16,
        correctCount: 1,
        incorrectCount: 1,
        unansweredCount: 2,
        totalResponseTimeMs: 4500,
        submittedAt: 500,
        integrityRiskLevel: 'NORMAL',
      },
    ],
  };

  const wb = await buildQuizResultsWorkbook({
    quiz,
    report,
    questions,
    registrations: regs,
    sessions,
    responses,
    liveResponses,
    liveState,
  });
  const bytes = await workbookToBytes(wb);
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);

  // STRICT: EXACTLY 2 worksheets
  assert.equal(loaded.worksheets.length, 2);
  assert.equal(loaded.worksheets[0].name, 'Results Summary');
  assert.equal(loaded.worksheets[1].name, 'Question-wise Breakdown');

  const summary = loaded.worksheets[0];
  assert.equal(summary.rowCount, 3); // header + Alice + Bob
  const bobRowText = String(summary.getRow(3).values);
  assert.match(bobRowText, /Not Ranked/);
  assert.match(bobRowText, /Not Attempted/);

  const matrix = loaded.worksheets[1];
  // Genuine merged Excel headers: A1:A2, B1:C1, D1:E1, F1:G1, H1:I1
  const merges = matrix.model.merges;
  assert.ok(merges.includes('A1:A2'));
  assert.ok(merges.includes('B1:C1'));
  assert.ok(merges.includes('D1:E1'));
  assert.ok(merges.includes('F1:G1'));
  assert.ok(merges.includes('H1:I1'));

  // Row 3 = Alice
  assert.equal(matrix.getCell('B3').value, 4.5); // newer duplicate response won
  assert.equal(matrix.getCell('C3').value, 'Yes');
  assert.equal(matrix.getCell('D3').value, 'Timing Unavailable'); // missing live timing
  assert.equal(matrix.getCell('E3').value, 'No');
  assert.equal(matrix.getCell('G3').value, 'Skipped'); // q3 in skippedQuestionIds
  assert.equal(matrix.getCell('I3').value, 'Not Released'); // q4 not in releasedQuestionIds

  // Row 4 = Bob (non-attempter)
  assert.equal(matrix.getCell('C4').value, 'Not Attempted');
  assert.equal(matrix.getCell('E4').value, 'Not Attempted');

  // Freeze panes & auto-filter
  assert.equal(matrix.views[0]?.state, 'frozen');
  assert.equal(matrix.views[0]?.xSplit, 1);
  assert.equal(matrix.views[0]?.ySplit, 2);
  assert.ok(matrix.autoFilter);
});

test('ExcelJS overridden unzipper@0.12.5 and uuid@11.1.1 execute cleanly at runtime', async () => {
  const { Readable } = await import('node:stream');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Compat Check');
  ws.addRow(['Participant', 'Score']);
  ws.addRow(['Alice', 42]);
  ws.addRow(['Bob', 18]);

  // Exercises exceljs cf-rule-ext-xform.js -> require('uuid').v4() (x14 dataBar rule)
  ws.addConditionalFormatting({
    ref: 'B2:B3',
    rules: [
      {
        type: 'dataBar',
        priority: 1,
        cfvo: [{ type: 'min' }, { type: 'max' }],
      },
    ],
  });

  const bytes = await workbookToBytes(wb);
  assert.ok(bytes.byteLength > 0);

  // Exercises exceljs workbook-reader.js -> require('unzipper').Parse({ forceStream: true })
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from([Buffer.from(bytes)]), {
    worksheets: 'emit',
  });
  const rows: unknown[] = [];
  for await (const worksheetReader of reader) {
    for await (const row of worksheetReader) {
      rows.push(row.values);
    }
  }
  assert.equal(rows.length, 3);
});

test('buildQuizResultsWorkbook appends reading-time analytics columns on Results Summary without adding sheets', async () => {
  const base = makeBaseEvent();
  const quiz = makeBaseEvent({
    id: 'quiz_rt1',
    questionCount: 1,
    config: { ...base.config, mode: 'SYNCHRONIZED', readingTimeSeconds: 5 },
  });
  const questions: QuestionPublic[] = [
    { id: 'q1', quizId: 'quiz_rt1', orderIndex: 0, stem: 'Q1', options: ['A', 'B'], marks: 4, timerSeconds: 30, createdBy: 'qm_1', createdAt: 1, updatedAt: 1 },
  ];
  const regs: RegistrationRecord[] = [
    { id: 'quiz_rt1_u1', quizId: 'quiz_rt1', userId: 'u1', participantId: 'P101', fullName: 'Alice', email: 'a@x.com', college: 'C1', batchYear: '2023', state: 'GJ', status: 'REGISTERED', registeredAt: 10 },
  ];
  const sessions: QuizSessionRecord[] = [
    {
      id: 'sess_rt_u1',
      quizId: 'quiz_rt1',
      userId: 'u1',
      participantId: 'P101',
      participantName: 'Alice',
      college: 'C1',
      batchYear: '2023',
      status: 'SUBMITTED',
      startedAt: 1700000000000,
      deadlineAt: 1700000035000,
      lastActiveAt: 1700000012000,
      submittedAt: 1700000012000,
      autoSubmitted: false,
      questionOrder: ['q1'],
      optionMaps: {},
      questionOpenedAt: {},
      currentQuestionIndex: 0,
      integrityRiskLevel: 'NORMAL',
      deviceInfo: {
        viewportWidth: 1280,
        viewportHeight: 800,
        isTabletSuspected: false,
        fullscreenSupported: true,
      },
    },
  ];
  const liveResponses: LiveResponseRecord[] = [
    {
      id: 'quiz_rt1_q1_u1',
      quizId: 'quiz_rt1',
      sessionId: 'sess_rt_u1',
      userId: 'u1',
      participantId: 'P101',
      participantName: 'Alice',
      college: 'C1',
      batchYear: '2023',
      questionId: 'q1',
      selectedOptionIndex: 0,
      isCorrect: true,
      awardedMarks: 4,
      maxMarks: 4,
      releasedAt: 1700000000000,
      readingDurationSeconds: 5,
      readingStartedAt: 1700000000000,
      readingEndsAt: 1700000005000,
      answeringStartedAt: 1700000005000,
      responseTimeMs: 7000,
      submittedAt: 1700000012000,
    },
  ];
  const report: QuizReportRecord = {
    id: 'quiz_rt1',
    quizId: 'quiz_rt1',
    quizTitle: quiz.title,
    preparedBy: 'qm_1',
    preparedByName: 'QM',
    preparedAt: 1700000020000,
    approvalStatus: 'APPROVED_PUBLISHED',
    totalRegistered: 1,
    totalStarted: 1,
    totalSubmitted: 1,
    flaggedSessionsCount: 0,
    averageScore: 4,
    highestScore: 4,
    lowestScore: 4,
    leaderboard: [
      {
        rank: 1,
        sessionId: 'sess_rt_u1',
        participantId: 'P101',
        participantName: 'Alice',
        college: 'C1',
        batchYear: '2023',
        totalScore: 4,
        maxPossibleScore: 4,
        correctCount: 1,
        incorrectCount: 0,
        unansweredCount: 0,
        totalResponseTimeMs: 7000,
        submittedAt: 1700000012000,
        integrityRiskLevel: 'NORMAL',
      },
    ],
  };

  const wb = await buildQuizResultsWorkbook({
    quiz,
    report,
    questions,
    registrations: regs,
    sessions,
    responses: [],
    liveResponses,
  });
  const bytes = await workbookToBytes(wb);
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);

  assert.equal(loaded.worksheets.length, 2);
  const summary = loaded.worksheets[0];
  assert.equal(summary.getCell(1, 21).value, 'Reading Time Configured (sec)');
  assert.equal(summary.getCell(1, 22).value, 'Reading Phase Start (UTC)');
  assert.equal(summary.getCell(1, 23).value, 'Reading Phase End (UTC)');
  assert.equal(summary.getCell(1, 24).value, 'Answering Phase Start (UTC)');
  assert.equal(summary.getCell(1, 25).value, 'Actual Answering Duration (sec)');

  assert.equal(summary.getCell(2, 21).value, 5);
  assert.ok(String(summary.getCell(2, 22).value).length > 0);
  assert.ok(String(summary.getCell(2, 23).value).length > 0);
  assert.ok(String(summary.getCell(2, 24).value).length > 0);
  assert.equal(summary.getCell(2, 25).value, 7);
});


