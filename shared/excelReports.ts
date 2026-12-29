// ============================================================================
// PROFESSIONAL EXCEL (.xlsx) REPORT BUILDERS (powered by ExcelJS)
// Generates genuine multi-sheet .xlsx workbooks with merged headers, freeze
// panes, auto-filters, conditional formatting, styling, and summary metrics.
// Shared across browser downloads and Node.js automated tests.
// ============================================================================

import ExcelJS from 'exceljs';
import { getEffectiveEventType, getEventLevelLabel, getEventTypeLabel } from './events';
import { normalizeReadingTimeSeconds } from './liveEngine';
import { formatMaskedMobile } from './mobilePii';
import { formatEnumLabel } from './statusFormat';
import type {
  AttendanceStatus,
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

// Brand palette (IMA MSN architectural dark slate + teal + lime + status tints)
const COLORS = {
  headerBg: 'FF111B20',
  headerText: 'FFFFFFFF',
  groupBgEven: 'FF0F766E',
  groupBgOdd: 'FF1E3A4C',
  subHeaderBg: 'FFEAECE4',
  subHeaderText: 'FF111B20',
  zebraBg: 'FFF7F8F4',
  border: 'FFD0D7D2',
  summaryBg: 'FFF0F7F5',
  greenBg: 'FFDCFCE7',
  greenText: 'FF166534',
  redBg: 'FFFEE2E2',
  redText: 'FF991B1B',
  amberBg: 'FFFEF3C7',
  amberText: 'FF92400E',
  greyBg: 'FFF1F5F9',
  greyText: 'FF475569',
};

const THIN_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: COLORS.border } },
  bottom: { style: 'thin', color: { argb: COLORS.border } },
  left: { style: 'thin', color: { argb: COLORS.border } },
  right: { style: 'thin', color: { argb: COLORS.border } },
};

function formatDateReadable(timestamp?: number | null): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) {
    return '';
  }
  const d = new Date(timestamp);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`;
}

function formatDurationReadable(seconds?: number | null): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    return '0s';
  }
  const total = Math.round(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function applyStatusStyle(cell: ExcelJS.Cell, status: string): void {
  const upper = status.toUpperCase();
  if (upper === 'REGISTERED' || upper === 'ATTENDED' || upper === 'YES') {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.greenBg } };
    cell.font = { color: { argb: COLORS.greenText }, bold: true, size: 10 };
  } else if (upper === 'CANCELLED' || upper === 'ABSENT' || upper === 'NO') {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.redBg } };
    cell.font = { color: { argb: COLORS.redText }, bold: true, size: 10 };
  } else if (upper === 'WAITLISTED' || upper === 'PARTIALLY_ATTENDED' || upper === 'PARTIALLY ATTENDED') {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.amberBg } };
    cell.font = { color: { argb: COLORS.amberText }, bold: true, size: 10 };
  } else {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.greyBg } };
    cell.font = { color: { argb: COLORS.greyText }, size: 10 };
  }
}

export async function workbookToBytes(workbook: ExcelJS.Workbook): Promise<Uint8Array> {
  const buffer = await workbook.xlsx.writeBuffer();
  return new Uint8Array(buffer);
}

// ============================================================================
// 1. EVENT REGISTRATIONS WORKBOOK (Quiz / Webinar / Offline Event)
// ============================================================================

export interface BuildRegistrationsWorkbookParams {
  registrations: RegistrationRecord[];
  eventById: Map<string, QuizEvent>;
  attendanceByKey?: Map<string, EventAttendanceRecord>;
  decryptedMobileByRegId?: Record<string, string | undefined>;
  includeFullMobile?: boolean;
  titleLabel?: string;
}

export async function buildRegistrationsWorkbook(
  params: BuildRegistrationsWorkbookParams
): Promise<ExcelJS.Workbook> {
  const {
    registrations,
    eventById,
    attendanceByKey,
    decryptedMobileByRegId = {},
    includeFullMobile = false,
    titleLabel = 'Event Registrations Report',
  } = params;

  const wb = new ExcelJS.Workbook();
  wb.creator = 'IMA MSN National Council 2026';
  wb.created = new Date();

  const total = registrations.length;
  const confirmed = registrations.filter((r) => r.status === 'REGISTERED').length;
  const waitlisted = registrations.filter((r) => r.status === 'WAITLISTED').length;
  const cancelled = registrations.filter((r) => r.status === 'CANCELLED').length;

  // Sheet 1: Registrations (complete dataset with status column & filters)
  const ws = wb.addWorksheet('Registrations', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const columns: Array<{ header: string; width: number }> = [
    { header: 'Registration ID', width: 26 },
    { header: 'MSN ID / Participant ID', width: 20 },
    { header: 'Participant Name', width: 26 },
    { header: 'Email', width: 30 },
    { header: includeFullMobile ? 'Mobile Number' : 'Masked Mobile', width: 18 },
    { header: 'College', width: 28 },
    { header: 'State', width: 18 },
    { header: 'Batch Year', width: 13 },
    { header: 'Student ID', width: 18 },
    { header: 'Registration Date & Time', width: 24 },
    { header: 'Registration Status', width: 18 },
    { header: 'Waitlist Pos.', width: 13 },
    { header: 'Event Title', width: 30 },
    { header: 'Event Type', width: 15 },
    { header: 'Event Level', width: 24 },
    { header: 'Attendance Status', width: 20 },
  ];

  ws.columns = columns.map((c) => ({ width: c.width }));
  const headerRow = ws.addRow(columns.map((c) => c.header));
  headerRow.height = 26;
  headerRow.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.headerBg } };
    cell.font = { color: { argb: COLORS.headerText }, bold: true, size: 10 };
    cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
    cell.border = THIN_BORDER;
  });

  registrations.forEach((r, idx) => {
    const ev = eventById.get(r.quizId);
    const evType = getEffectiveEventType(ev);
    const att = attendanceByKey?.get(`${r.quizId}_${r.userId}`);
    const mobile = includeFullMobile
      ? decryptedMobileByRegId[r.id] ?? formatMaskedMobile(r)
      : formatMaskedMobile(r);

    const row = ws.addRow([
      r.id,
      r.participantId,
      r.fullName,
      r.email,
      mobile,
      r.college,
      r.state,
      r.batchYear,
      r.studentId ?? '',
      formatDateReadable(r.registeredAt),
      r.status,
      r.status === 'WAITLISTED' && typeof r.waitlistPosition === 'number' ? r.waitlistPosition : '',
      ev?.title ?? r.quizId,
      getEventTypeLabel(r.eventType ?? evType),
      getEventLevelLabel(ev?.competitionScope),
      att
        ? formatEnumLabel(att.status, 'Not Recorded')
        : evType === 'WEBINAR' ||
            (evType === 'QUIZ' && ev?.webinarConfig?.platform === 'ZOOM')
          ? 'Not Recorded'
          : 'N/A',
    ]);
    row.height = 20;
    const isAlt = idx % 2 === 1;
    row.eachCell((cell, colNumber) => {
      cell.border = THIN_BORDER;
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
      cell.font = { size: 10, color: { argb: 'FF111B20' } };
      if (isAlt) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.zebraBg } };
      }
      if (colNumber === 11) {
        applyStatusStyle(cell, r.status);
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
      }
      if (colNumber === 16 && att) {
        applyStatusStyle(cell, att.status);
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
      }
    });
  });

  const lastRow = Math.max(1, registrations.length + 1);
  ws.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: lastRow, column: columns.length },
  };

  // Sheet 2: Summary sheet with key counts
  const summary = wb.addWorksheet('Summary');
  summary.columns = [{ width: 32 }, { width: 22 }];
  const titleRow = summary.addRow([titleLabel, '']);
  summary.mergeCells(1, 1, 1, 2);
  titleRow.height = 28;
  titleRow.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.headerBg } };
  titleRow.getCell(1).font = { color: { argb: COLORS.headerText }, bold: true, size: 12 };
  titleRow.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };

  const statsRows: Array<[string, number | string]> = [
    ['Generated At (UTC)', formatDateReadable(Date.now())],
    ['Total Registration Records', total],
    ['Confirmed (REGISTERED)', confirmed],
    ['Waitlisted (WAITLISTED)', waitlisted],
    ['Cancelled (CANCELLED)', cancelled],
    ['Mobile Privacy Mode', includeFullMobile ? 'Full (Authorized Admin Export)' : 'Masked'],
  ];

  statsRows.forEach(([label, val], i) => {
    const row = summary.addRow([label, val]);
    row.height = 22;
    row.getCell(1).font = { bold: true, size: 10, color: { argb: 'FF111B20' } };
    row.getCell(2).font = { size: 10, color: { argb: 'FF0F766E' }, bold: true };
    row.getCell(1).border = THIN_BORDER;
    row.getCell(2).border = THIN_BORDER;
    if (i % 2 === 0) {
      row.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.summaryBg } };
      row.getCell(2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.summaryBg } };
    }
  });

  return wb;
}

// ============================================================================
// 2. WEBINAR ATTENDANCE WORKBOOK (Separate Dataset from Registration)
// ============================================================================

export interface BuildAttendanceWorkbookParams {
  event: QuizEvent;
  registrations: RegistrationRecord[];
  attendanceRecords: EventAttendanceRecord[];
}

export async function buildWebinarAttendanceWorkbook(
  params: BuildAttendanceWorkbookParams
): Promise<ExcelJS.Workbook> {
  const { event, registrations, attendanceRecords } = params;

  const wb = new ExcelJS.Workbook();
  wb.creator = 'IMA MSN National Council 2026';
  wb.created = new Date();

  const activeRegs = registrations.filter((r) => r.status === 'REGISTERED');
  const attByUserId = new Map<string, EventAttendanceRecord>();
  for (const rec of attendanceRecords) {
    attByUserId.set(rec.userId, rec);
  }

  // Merge registered participants + any attendance records lacking a registration row
  type RowItem = {
    participantId: string;
    fullName: string;
    email: string;
    college: string;
    state: string;
    batchYear: string;
    registrationStatus: string;
    status: AttendanceStatus;
    firstJoinAt: number | null;
    lastLeaveAt: number | null;
    totalDurationSeconds: number;
    joinCount: number;
    source: string;
  };

  const rows: RowItem[] = [];
  const seenUsers = new Set<string>();

  for (const reg of activeRegs) {
    seenUsers.add(reg.userId);
    const att = attByUserId.get(reg.userId);
    rows.push({
      participantId: reg.participantId,
      fullName: reg.fullName,
      email: reg.email,
      college: reg.college,
      state: reg.state,
      batchYear: reg.batchYear,
      registrationStatus: reg.status,
      status: att?.status ?? 'NOT_VERIFIED',
      firstJoinAt: att?.firstJoinAt ?? null,
      lastLeaveAt: att?.lastLeaveAt ?? null,
      totalDurationSeconds: att?.totalDurationSeconds ?? 0,
      joinCount: att?.joinCount ?? 0,
      source: att?.source ?? 'NOT_AVAILABLE',
    });
  }

  for (const att of attendanceRecords) {
    if (seenUsers.has(att.userId)) continue;
    rows.push({
      participantId: att.participantId,
      fullName: att.fullName,
      email: att.email,
      college: att.college,
      state: att.state,
      batchYear: att.batchYear,
      registrationStatus: att.registrationStatus ?? 'UNREGISTERED',
      status: att.status,
      firstJoinAt: att.firstJoinAt ?? null,
      lastLeaveAt: att.lastLeaveAt ?? null,
      totalDurationSeconds: att.totalDurationSeconds ?? 0,
      joinCount: att.joinCount ?? 0,
      source: att.source,
    });
  }

  const totalRegistered = activeRegs.length;
  const totalAttended = rows.filter((r) => r.status === 'ATTENDED').length;
  const totalPartial = rows.filter((r) => r.status === 'PARTIALLY_ATTENDED').length;
  const totalAbsent = rows.filter((r) => r.status === 'ABSENT').length;
  const totalNotVerified = rows.filter((r) => r.status === 'NOT_VERIFIED').length;
  const attendancePct =
    totalRegistered > 0
      ? Math.round(((totalAttended + totalPartial) / totalRegistered) * 10000) / 100
      : 0;

  // Sheet 1: Attendance Summary
  const summaryWs = wb.addWorksheet('Attendance Summary');
  summaryWs.columns = [{ width: 32 }, { width: 26 }];
  const hdr = summaryWs.addRow([`${event.title} — Attendance Summary`, '']);
  summaryWs.mergeCells(1, 1, 1, 2);
  hdr.height = 28;
  hdr.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.headerBg } };
  hdr.getCell(1).font = { color: { argb: COLORS.headerText }, bold: true, size: 12 };
  hdr.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };

  const summaryItems: Array<[string, string | number]> = [
    ['Event Title', event.title],
    ['Platform', event.webinarConfig?.platform ?? 'OTHER'],
    ['Generated At (UTC)', formatDateReadable(Date.now())],
    ['Total Registered', totalRegistered],
    ['Total Attended', totalAttended],
    ['Total Partially Attended', totalPartial],
    ['Total Absent', totalAbsent],
    ['Total Not Verified', totalNotVerified],
    ['Attendance Percentage', `${attendancePct.toFixed(2)}%`],
  ];
  summaryItems.forEach(([k, v], i) => {
    const r = summaryWs.addRow([k, v]);
    r.height = 22;
    r.getCell(1).font = { bold: true, size: 10 };
    r.getCell(2).font = { bold: true, size: 10, color: { argb: 'FF0F766E' } };
    r.getCell(1).border = THIN_BORDER;
    r.getCell(2).border = THIN_BORDER;
    if (i % 2 === 0) {
      r.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.summaryBg } };
      r.getCell(2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.summaryBg } };
    }
  });

  // Sheet 2: Participant Attendance
  const ws = wb.addWorksheet('Participant Attendance', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const cols: Array<{ header: string; width: number }> = [
    { header: 'Participant ID', width: 20 },
    { header: 'Participant Name', width: 26 },
    { header: 'Email', width: 30 },
    { header: 'College', width: 28 },
    { header: 'State', width: 18 },
    { header: 'Batch Year', width: 13 },
    { header: 'Registration Status', width: 18 },
    { header: 'Attendance Status', width: 20 },
    { header: 'First Join Time', width: 24 },
    { header: 'Last Leave Time', width: 24 },
    { header: 'Total Attendance Duration', width: 20 },
    { header: 'Join Sessions', width: 14 },
    { header: 'Attendance Verification Source', width: 24 },
  ];
  ws.columns = cols.map((c) => ({ width: c.width }));

  const hRow = ws.addRow(cols.map((c) => c.header));
  hRow.height = 26;
  hRow.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.headerBg } };
    cell.font = { color: { argb: COLORS.headerText }, bold: true, size: 10 };
    cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
    cell.border = THIN_BORDER;
  });

  rows.forEach((item, idx) => {
    const row = ws.addRow([
      item.participantId,
      item.fullName,
      item.email,
      item.college,
      item.state,
      item.batchYear,
      item.registrationStatus,
      formatEnumLabel(item.status, 'Not Verified'),
      formatDateReadable(item.firstJoinAt),
      formatDateReadable(item.lastLeaveAt),
      formatDurationReadable(item.totalDurationSeconds),
      item.joinCount,
      item.source,
    ]);
    row.height = 20;
    const isAlt = idx % 2 === 1;
    row.eachCell((cell, colNum) => {
      cell.border = THIN_BORDER;
      cell.alignment = { vertical: 'middle', horizontal: colNum === 12 ? 'right' : 'left' };
      cell.font = { size: 10, color: { argb: 'FF111B20' } };
      if (isAlt) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.zebraBg } };
      }
      if (colNum === 8) {
        applyStatusStyle(cell, item.status);
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
      }
    });
  });

  ws.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: Math.max(1, rows.length + 1), column: cols.length },
  };

  return wb;
}

// ============================================================================
// 3. QUIZ RESULTS EXCEL WORKBOOK — EXACTLY TWO WORKSHEETS:
//    1) "Results Summary" (conventional participant-wise table)
//    2) "Question-wise Breakdown" (PARTICIPANT-WISE MATRIX with GENUINE MERGED
//       question headers: A1:A2 = Participant, B1:C1 = Question 1, D1:E1 = Q2...)
// ============================================================================

export type QuestionMatrixStatus =
  | 'Yes'
  | 'No'
  | 'Skipped'
  | 'Unanswered'
  | 'Not Released'
  | 'Not Attempted'
  | 'Timing Unavailable';

export interface BuildQuizResultsWorkbookParams {
  quiz: QuizEvent;
  report: QuizReportRecord;
  questions: QuestionPublic[];
  registrations: RegistrationRecord[];
  sessions: QuizSessionRecord[];
  responses: QuestionResponseRecord[];
  liveResponses: LiveResponseRecord[];
  liveState?: LiveQuizSessionState | null;
  decryptedMobileByRegId?: Record<string, string | undefined>;
  includeFullMobile?: boolean;
}

function getColumnLetter(col1Based: number): string {
  let n = col1Based;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

export async function buildQuizResultsWorkbook(
  params: BuildQuizResultsWorkbookParams
): Promise<ExcelJS.Workbook> {
  const {
    quiz,
    report,
    registrations,
    sessions,
    responses,
    liveResponses,
    liveState,
    decryptedMobileByRegId = {},
    includeFullMobile = false,
  } = params;

  // Canonical question order (never varies per participant, even under randomization)
  const canonicalQuestions = [...params.questions].sort(
    (a, b) => a.orderIndex - b.orderIndex || a.id.localeCompare(b.id)
  );
  const totalQuestions = canonicalQuestions.length;

  const isSynchronized = quiz.config.mode === 'SYNCHRONIZED';
  const releasedSet =
    isSynchronized && liveState && Array.isArray(liveState.releasedQuestionIds)
      ? new Set(liveState.releasedQuestionIds)
      : null;
  const skippedSet =
    isSynchronized && liveState && Array.isArray(liveState.skippedQuestionIds)
      ? new Set(liveState.skippedQuestionIds)
      : new Set<string>();

  const wb = new ExcelJS.Workbook();
  wb.creator = 'IMA MSN National Council 2026';
  wb.created = new Date();

  const activeRegs = registrations.filter((r) => r.status === 'REGISTERED');
  const regByUserId = new Map(activeRegs.map((r) => [r.userId, r]));
  const regByParticipantId = new Map(activeRegs.map((r) => [r.participantId, r]));
  const sessionById = new Map(sessions.map((s) => [s.id, s]));

  const maxPossibleScore =
    report.leaderboard[0]?.maxPossibleScore ??
    Math.round(
      canonicalQuestions.reduce(
        (sum, q) => sum + (q.marks > 0 ? q.marks : quiz.config.scoring.defaultCorrectMarks),
        0
      ) * 100
    ) / 100;

  // Deduplicate authoritative responses by `${userId}_${questionId}` (latest wins)
  const normalizedRespByUserQ = new Map<
    string,
    {
      responseTimeMs: number | null;
      isCorrect: boolean | null;
      selectedIndex: number | null;
      timestamp: number;
    }
  >();

  for (const r of responses) {
    const key = `${r.userId}_${r.questionId}`;
    const existing = normalizedRespByUserQ.get(key);
    const ts = typeof r.updatedAt === 'number' ? r.updatedAt : r.answeredAt ?? 0;
    if (!existing || ts >= existing.timestamp) {
      normalizedRespByUserQ.set(key, {
        responseTimeMs:
          typeof r.responseTimeMs === 'number' && Number.isFinite(r.responseTimeMs) && r.responseTimeMs >= 0
            ? r.responseTimeMs
            : null,
        isCorrect: typeof r.isCorrect === 'boolean' ? r.isCorrect : null,
        selectedIndex:
          typeof r.selectedOriginalOptionIndex === 'number' ? r.selectedOriginalOptionIndex : null,
        timestamp: ts,
      });
    }
  }

  for (const lr of liveResponses) {
    const key = `${lr.userId}_${lr.questionId}`;
    const existing = normalizedRespByUserQ.get(key);
    const ts = typeof lr.submittedAt === 'number' ? lr.submittedAt : 0;
    if (!existing || ts > existing.timestamp) {
      normalizedRespByUserQ.set(key, {
        responseTimeMs:
          typeof lr.responseTimeMs === 'number' && Number.isFinite(lr.responseTimeMs) && lr.responseTimeMs >= 0
            ? lr.responseTimeMs
            : null,
        isCorrect: typeof lr.isCorrect === 'boolean' ? lr.isCorrect : null,
        selectedIndex: typeof lr.selectedOptionIndex === 'number' ? lr.selectedOptionIndex : null,
        timestamp: ts,
      });
    }
  }

  // Ordered participant list matching Results Summary order (ranked first, then unattempted)
  const rankedUserIds = new Set<string>();
  const rankedParticipantIds = new Set<string>();

  type ParticipantMatrixRow = {
    userId: string;
    participantId: string;
    participantName: string;
    hasAttempted: boolean;
  };
  const orderedParticipants: ParticipantMatrixRow[] = [];

  // ==========================================================================
  // WORKSHEET 1: Results Summary
  // ==========================================================================
  const summaryWs = wb.addWorksheet('Results Summary', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const summaryCols: Array<{ header: string; width: number }> = [
    { header: 'Rank', width: 12 },
    { header: 'MSN ID / Participant ID', width: 20 },
    { header: 'Participant Name', width: 26 },
    { header: 'Email', width: 28 },
    { header: includeFullMobile ? 'Mobile Number' : 'Masked Mobile Number', width: 20 },
    { header: 'College', width: 28 },
    { header: 'State', width: 18 },
    { header: 'Batch Year', width: 12 },
    { header: 'Student ID', width: 18 },
    { header: 'Submission Status', width: 18 },
    { header: 'Total Score', width: 14 },
    { header: 'Maximum Possible Score', width: 20 },
    { header: 'Percentage', width: 13 },
    { header: 'Correct Answers', width: 16 },
    { header: 'Incorrect Answers', width: 16 },
    { header: 'Unanswered Questions', width: 20 },
    { header: 'Total Response Time (sec)', width: 22 },
    { header: 'Submission Timestamp', width: 24 },
    { header: 'Integrity Risk Level', width: 18 },
    { header: 'Integrity Review Status', width: 22 },
    { header: 'Reading Time Configured (sec)', width: 24 },
    { header: 'Reading Phase Start (UTC)', width: 24 },
    { header: 'Reading Phase End (UTC)', width: 24 },
    { header: 'Answering Phase Start (UTC)', width: 24 },
    { header: 'Actual Answering Duration (sec)', width: 24 },
  ];
  summaryWs.columns = summaryCols.map((c) => ({ width: c.width }));

  const sHeader = summaryWs.addRow(summaryCols.map((c) => c.header));
  sHeader.height = 28;
  sHeader.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.headerBg } };
    cell.font = { color: { argb: COLORS.headerText }, bold: true, size: 10 };
    cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
    cell.border = THIN_BORDER;
  });

  let summaryRowIdx = 0;

  for (const entry of report.leaderboard) {
    const sess = sessionById.get(entry.sessionId);
    const userId = sess?.userId ?? '';
    if (userId) rankedUserIds.add(userId);
    rankedParticipantIds.add(entry.participantId);
    const reg =
      (userId ? regByUserId.get(userId) : undefined) ??
      regByParticipantId.get(entry.participantId);

    const statusLabel =
      sess?.status === 'AUTO_SUBMITTED'
        ? 'Auto-Submitted'
        : sess?.status === 'IN_PROGRESS'
          ? 'In Progress'
          : 'Submitted';

    const pct =
      entry.maxPossibleScore > 0
        ? Math.round((entry.totalScore / entry.maxPossibleScore) * 10000) / 100
        : 0;

    const mobile = reg
      ? includeFullMobile
        ? decryptedMobileByRegId[reg.id] ?? formatMaskedMobile(reg)
        : formatMaskedMobile(reg)
      : '';

    const userLiveResponses = liveResponses
      .filter((lr) => lr.userId === userId || lr.participantId === entry.participantId)
      .sort((a, b) => a.submittedAt - b.submittedAt);
    const configuredReadingSec = normalizeReadingTimeSeconds(quiz.config.readingTimeSeconds);
    const firstReadingStart =
      userLiveResponses.find((lr) => typeof lr.readingStartedAt === 'number')?.readingStartedAt ??
      null;
    const lastReadingEnd =
      [...userLiveResponses]
        .reverse()
        .find((lr) => typeof lr.readingEndsAt === 'number')?.readingEndsAt ?? null;
    const firstAnsweringStart =
      userLiveResponses.find((lr) => typeof lr.answeringStartedAt === 'number')
        ?.answeringStartedAt ?? null;

    const row = summaryWs.addRow([
      entry.rank,
      entry.participantId,
      entry.participantName,
      reg?.email ?? '',
      mobile,
      entry.college,
      reg?.state ?? '',
      entry.batchYear,
      reg?.studentId ?? '',
      statusLabel,
      entry.totalScore,
      entry.maxPossibleScore,
      `${pct.toFixed(2)}%`,
      entry.correctCount,
      entry.incorrectCount,
      entry.unansweredCount,
      Number((entry.totalResponseTimeMs / 1000).toFixed(2)),
      formatDateReadable(entry.submittedAt),
      entry.integrityRiskLevel,
      sess?.integrityReviewStatus ?? 'NOT_REVIEWED',
      configuredReadingSec,
      formatDateReadable(firstReadingStart),
      formatDateReadable(lastReadingEnd),
      formatDateReadable(firstAnsweringStart),
      Number((entry.totalResponseTimeMs / 1000).toFixed(2)),
    ]);
    row.height = 20;
    const isAlt = summaryRowIdx % 2 === 1;
    row.eachCell((cell, colNum) => {
      cell.border = THIN_BORDER;
      cell.font = { size: 10, color: { argb: 'FF111B20' } };
      cell.alignment = {
        vertical: 'middle',
        horizontal: [1, 11, 12, 14, 15, 16, 17, 21, 25].includes(colNum) ? 'right' : 'left',
      };
      if (colNum === 17 || colNum === 25) cell.numFmt = '0.00';
      if (isAlt) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.zebraBg } };
      }
    });
    summaryRowIdx += 1;

    orderedParticipants.push({
      userId: userId || reg?.userId || entry.participantId,
      participantId: entry.participantId,
      participantName: entry.participantName,
      hasAttempted: true,
    });
  }

  const unattemptedRegs = activeRegs
    .filter((r) => !rankedUserIds.has(r.userId) && !rankedParticipantIds.has(r.participantId))
    .sort(
      (a, b) =>
        a.fullName.localeCompare(b.fullName) || a.participantId.localeCompare(b.participantId)
    );

  for (const r of unattemptedRegs) {
    const mobile = includeFullMobile
      ? decryptedMobileByRegId[r.id] ?? formatMaskedMobile(r)
      : formatMaskedMobile(r);
    const configuredReadingSec = normalizeReadingTimeSeconds(quiz.config.readingTimeSeconds);
    const row = summaryWs.addRow([
      'Not Ranked',
      r.participantId,
      r.fullName,
      r.email,
      mobile,
      r.college,
      r.state,
      r.batchYear,
      r.studentId ?? '',
      'Not Attempted',
      0,
      maxPossibleScore,
      '0.00%',
      0,
      0,
      totalQuestions,
      0,
      '',
      'NORMAL',
      'N/A',
      configuredReadingSec,
      '',
      '',
      '',
      0,
    ]);
    row.height = 20;
    row.eachCell((cell, colNum) => {
      cell.border = THIN_BORDER;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.greyBg } };
      cell.font = { size: 10, color: { argb: COLORS.greyText } };
      cell.alignment = {
        vertical: 'middle',
        horizontal: [11, 12, 14, 15, 16, 17, 21, 25].includes(colNum) ? 'right' : 'left',
      };
      if (colNum === 17 || colNum === 25) cell.numFmt = '0.00';
    });
    summaryRowIdx += 1;

    orderedParticipants.push({
      userId: r.userId,
      participantId: r.participantId,
      participantName: r.fullName,
      hasAttempted: false,
    });
  }

  summaryWs.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: Math.max(1, orderedParticipants.length + 1), column: summaryCols.length },
  };

  // ==========================================================================
  // WORKSHEET 2: Question-wise Breakdown (Participant-wise Matrix + Merged Headers)
  // ==========================================================================
  const matrixWs = wb.addWorksheet('Question-wise Breakdown', {
    views: [{ state: 'frozen', xSplit: 1, ySplit: 2 }],
  });

  const totalMatrixCols = 1 + canonicalQuestions.length * 2;
  matrixWs.getColumn(1).width = 34;

  // Row 1 & Row 2: Merged Participant header (A1:A2)
  matrixWs.mergeCells(1, 1, 2, 1);
  const participantHeaderCell = matrixWs.getCell(1, 1);
  participantHeaderCell.value = 'Participant';
  participantHeaderCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.headerBg } };
  participantHeaderCell.font = { color: { argb: COLORS.headerText }, bold: true, size: 11 };
  participantHeaderCell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
  participantHeaderCell.border = THIN_BORDER;
  matrixWs.getCell(2, 1).border = THIN_BORDER;

  // Row 1 grouped merged Question headers (B1:C1 = Question 1, D1:E1 = Question 2, ...)
  canonicalQuestions.forEach((_, idx) => {
    const startCol = 2 + idx * 2;
    const endCol = startCol + 1;
    const groupBg = idx % 2 === 0 ? COLORS.groupBgEven : COLORS.groupBgOdd;

    matrixWs.mergeCells(1, startCol, 1, endCol);
    const qHeader = matrixWs.getCell(1, startCol);
    qHeader.value = `Question ${idx + 1}`;
    qHeader.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: groupBg } };
    qHeader.font = { color: { argb: COLORS.headerText }, bold: true, size: 10 };
    qHeader.alignment = { vertical: 'middle', horizontal: 'center' };
    qHeader.border = THIN_BORDER;
    matrixWs.getCell(1, endCol).border = THIN_BORDER;

    const timeHeader = matrixWs.getCell(2, startCol);
    timeHeader.value = 'Time Taken (sec)';
    timeHeader.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.subHeaderBg } };
    timeHeader.font = { color: { argb: COLORS.subHeaderText }, bold: true, size: 9 };
    timeHeader.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    timeHeader.border = THIN_BORDER;

    const correctHeader = matrixWs.getCell(2, endCol);
    correctHeader.value = 'Correct Attempt';
    correctHeader.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.subHeaderBg } };
    correctHeader.font = { color: { argb: COLORS.subHeaderText }, bold: true, size: 9 };
    correctHeader.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    correctHeader.border = THIN_BORDER;

    matrixWs.getColumn(startCol).width = 16;
    matrixWs.getColumn(endCol).width = 18;
  });

  matrixWs.getRow(1).height = 26;
  matrixWs.getRow(2).height = 24;

  // Populate one row per participant strictly aligned to canonical question order
  orderedParticipants.forEach((participant, pIdx) => {
    const rowNum = 3 + pIdx;
    const row = matrixWs.getRow(rowNum);
    row.height = 20;

    const pCell = row.getCell(1);
    pCell.value = `${participant.participantName} (${participant.participantId})`;
    pCell.font = { bold: true, size: 10, color: { argb: 'FF111B20' } };
    pCell.alignment = { vertical: 'middle', horizontal: 'left' };
    pCell.border = THIN_BORDER;
    if (pIdx % 2 === 1) {
      pCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.zebraBg } };
    }

    canonicalQuestions.forEach((q, qIdx) => {
      const startCol = 2 + qIdx * 2;
      const endCol = startCol + 1;
      const timeCell = row.getCell(startCol);
      const statusCell = row.getCell(endCol);

      timeCell.border = THIN_BORDER;
      statusCell.border = THIN_BORDER;
      timeCell.alignment = { vertical: 'middle', horizontal: 'center' };
      statusCell.alignment = { vertical: 'middle', horizontal: 'center' };

      if (!participant.hasAttempted) {
        timeCell.value = '—';
        statusCell.value = 'Not Attempted';
        timeCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.greyBg } };
        timeCell.font = { color: { argb: COLORS.greyText }, size: 9 };
        statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.greyBg } };
        statusCell.font = { color: { argb: COLORS.greyText }, size: 9 };
        return;
      }

      if (skippedSet.has(q.id)) {
        const resp = normalizedRespByUserQ.get(`${participant.userId}_${q.id}`);
        if (!resp) {
          timeCell.value = '—';
          statusCell.value = 'Skipped';
          timeCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.greyBg } };
          timeCell.font = { color: { argb: COLORS.greyText }, size: 9 };
          statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.greyBg } };
          statusCell.font = { color: { argb: COLORS.greyText }, size: 9 };
          return;
        }
      }

      if (releasedSet && !releasedSet.has(q.id)) {
        const resp = normalizedRespByUserQ.get(`${participant.userId}_${q.id}`);
        if (!resp) {
          timeCell.value = '—';
          statusCell.value = 'Not Released';
          timeCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.greyBg } };
          timeCell.font = { color: { argb: COLORS.greyText }, size: 9 };
          statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.greyBg } };
          statusCell.font = { color: { argb: COLORS.greyText }, size: 9 };
          return;
        }
      }

      const resp = normalizedRespByUserQ.get(`${participant.userId}_${q.id}`);
      if (!resp || resp.selectedIndex === null) {
        timeCell.value = '—';
        statusCell.value = 'Unanswered';
        timeCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.greyBg } };
        timeCell.font = { color: { argb: COLORS.greyText }, size: 9 };
        statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.greyBg } };
        statusCell.font = { color: { argb: COLORS.greyText }, size: 9 };
        return;
      }

      if (resp.responseTimeMs !== null) {
        timeCell.value = Number((resp.responseTimeMs / 1000).toFixed(2));
        timeCell.numFmt = '0.00';
        timeCell.font = { size: 10, color: { argb: 'FF111B20' } };
        if (pIdx % 2 === 1) {
          timeCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.zebraBg } };
        }
      } else {
        timeCell.value = 'Timing Unavailable';
        timeCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.greyBg } };
        timeCell.font = { color: { argb: COLORS.greyText }, size: 9 };
      }

      const statusText: QuestionMatrixStatus =
        resp.isCorrect === true ? 'Yes' : resp.isCorrect === false ? 'No' : 'Unanswered';
      statusCell.value = statusText;
      applyStatusStyle(statusCell, statusText);
    });
  });

  if (totalMatrixCols >= 1) {
    const lastDataRow = Math.max(2, 2 + orderedParticipants.length);
    matrixWs.autoFilter = {
      from: { row: 2, column: 1 },
      to: { row: lastDataRow, column: totalMatrixCols },
    };

    // Add native Excel conditional formatting rules across every Correct Attempt column
    if (orderedParticipants.length > 0 && canonicalQuestions.length > 0) {
      for (let qIdx = 0; qIdx < canonicalQuestions.length; qIdx += 1) {
        const colLetter = getColumnLetter(3 + qIdx * 2);
        const ref = `${colLetter}3:${colLetter}${lastDataRow}`;
        matrixWs.addConditionalFormatting({
          ref,
          rules: [
            {
              type: 'cellIs',
              priority: 1,
              operator: 'equal',
              formulae: ['"Yes"'],
              style: {
                fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.greenBg } },
                font: { color: { argb: COLORS.greenText }, bold: true },
              },
            },
            {
              type: 'cellIs',
              priority: 2,
              operator: 'equal',
              formulae: ['"No"'],
              style: {
                fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.redBg } },
                font: { color: { argb: COLORS.redText }, bold: true },
              },
            },
          ],
        });
      }
    }
  }

  return wb;
}
