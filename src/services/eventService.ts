// ============================================================================
// UNIFIED EVENT SERVICE — CANCELLATION, PROTECTED JOIN LINKS,
// WEBINAR ATTENDANCE, COORDINATOR DIRECTORY & EXCEL (.xlsx) EXPORTS
// ============================================================================

import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  startAfter,
  where,
  type DocumentData,
  type Query,
} from 'firebase/firestore';
import {
  buildSafeExportFilename,
  getEffectiveEventType,
} from '../../shared/events';
import {
  buildQuizResultsWorkbook,
  buildRegistrationsWorkbook,
  buildWebinarAttendanceWorkbook,
  workbookToBytes,
} from '../../shared/excelReports';
import type {
  AttendanceSource,
  AttendanceStatus,
  EventAttendanceRecord,
  LiveQuizSessionState,
  LiveResponseRecord,
  PublicUser,
  QuestionResponseRecord,
  QuizEvent,
  QuizReportRecord,
  QuizSessionRecord,
  RegistrationRecord,
  UserRecord,
} from '../../shared/types';
import { ApiError, triggerXlsxDownload } from '../lib/api';
import { handleFirestoreError, OperationType } from '../lib/firebase';
import { cachedFetch } from '../lib/requestCache';
import { workerGet, workerPost } from '../lib/workerClient';
import {
  assertQuizMasterOrAdminAccess,
  fetchDocsByIds,
  getDbOrThrow,
  getQuizByIdOrThrow,
  toPublicUser,
} from './firestoreCore';
import { batchDecryptMobilesPaginated } from './piiService';
import {
  invalidateParticipantQuizFeedCache,
  listQuestionsByQuiz,
} from './quizCatalogService';

export const EVENT_COORDINATOR_CANDIDATES_CACHE_KEY = 'admin:event_coordinator_candidates';
const COORDINATOR_CANDIDATES_TTL_MS = 2 * 60 * 1000;

async function recordExportAudit(
  eventId: string,
  action: 'REGISTRATIONS_EXPORTED' | 'ATTENDANCE_EXPORTED' | 'RESULTS_EXCEL_EXPORTED',
  rowCount: number,
  includeFullMobile = false
): Promise<void> {
  try {
    await workerPost(`/api/events/${encodeURIComponent(eventId)}/audit-export`, {
      action,
      rowCount,
      includeFullMobile,
    });
  } catch {
    // Non-blocking audit telemetry: do not break an authorized user's download if audit endpoint is unreachable transiently.
  }
}

export async function cancelEventRegistration(eventId: string): Promise<{
  registration: RegistrationRecord;
  promotedUserId: string | null;
}> {
  const res = await workerPost<{
    registration: RegistrationRecord;
    promotedUserId: string | null;
  }>(`/api/participant/events/${encodeURIComponent(eventId)}/cancel`);
  invalidateParticipantQuizFeedCache();
  return res;
}

export async function saveWebinarJoinLink(
  eventId: string,
  joinUrl: string
): Promise<{ saved: true; hasProtectedJoinUrl: true }> {
  return workerPost<{ saved: true; hasProtectedJoinUrl: true }>(
    `/api/admin/events/${encodeURIComponent(eventId)}/join-link`,
    { joinUrl }
  );
}

export async function getWebinarJoinLink(
  eventId: string
): Promise<{ joinUrl: string; platform: string; title: string }> {
  return workerGet<{ joinUrl: string; platform: string; title: string }>(
    `/api/events/${encodeURIComponent(eventId)}/join-link`
  );
}

export async function listEventAttendance(eventId: string): Promise<EventAttendanceRecord[]> {
  const res = await workerGet<{ records: EventAttendanceRecord[] }>(
    `/api/events/${encodeURIComponent(eventId)}/attendance`
  );
  return res.records;
}

export interface MarkAttendanceInput {
  userId: string;
  participantId?: string;
  participantName?: string;
  email?: string;
  status: AttendanceStatus;
  durationMinutes?: number;
  joinCount?: number;
  notes?: string;
}

export async function markWebinarAttendance(
  eventId: string,
  payload: MarkAttendanceInput
): Promise<EventAttendanceRecord> {
  const res = await workerPost<{ record: EventAttendanceRecord }>(
    `/api/events/${encodeURIComponent(eventId)}/attendance/mark`,
    payload as unknown as Record<string, unknown>
  );
  return res.record;
}

export interface ImportAttendanceRow {
  userId?: string;
  participantId?: string;
  email?: string;
  joinTime?: string | number;
  leaveTime?: string | number;
  durationMinutes?: number;
  durationSeconds?: number;
  status?: string;
  notes?: string;
}

export async function importWebinarAttendance(
  eventId: string,
  rows: ImportAttendanceRow[],
  source: AttendanceSource = 'CSV_IMPORT'
): Promise<{
  importedCount: number;
  unmatchedCount: number;
  unmatchedIdentifiers: string[];
}> {
  return workerPost(`/api/events/${encodeURIComponent(eventId)}/attendance/import`, {
    rows,
    source,
  });
}

export async function listEventCoordinatorCandidates(options?: {
  forceRefresh?: boolean;
}): Promise<PublicUser[]> {
  return cachedFetch(
    EVENT_COORDINATOR_CANDIDATES_CACHE_KEY,
    COORDINATOR_CANDIDATES_TTL_MS,
    async () => {
      const db = getDbOrThrow();
      try {
        // Note: Avoid filtering where('isBanned', '==', false) so legacy user docs
        // without an explicit isBanned field remain selectable.
        const snap = await getDocs(query(collection(db, 'users'), limit(300)));
        return snap.docs
          .map((d) => toPublicUser(d.data() as UserRecord))
          .filter(
            (u) =>
              u.isBanned !== true &&
              u.accountStatus !== 'BANNED' &&
              u.accountStatus !== 'INACTIVE'
          )
          .sort((a, b) => a.fullName.localeCompare(b.fullName));
      } catch (err) {
        handleFirestoreError(err, OperationType.LIST, 'users');
      }
    },
    { forceRefresh: options?.forceRefresh }
  );
}

export async function validateEventCoordinators(payload: {
  competitionScope: QuizEvent['competitionScope'];
  stateScope?: string;
  collegeScope?: string;
  assignedQuizMasterIds?: string[];
  quizCoordinatorIds?: string[];
  hostIds?: string[];
  speakerIds?: string[];
  webinarCoordinatorIds?: string[];
  offlineCoordinatorIds?: string[];
}): Promise<{ valid: boolean; rejected: Array<{ userId: string; reason: string }> }> {
  return workerPost('/api/admin/events/validate-coordinators', payload);
}

/**
 * Exports Quiz, Webinar, or Offline Event registrations as a formatted multi-sheet Excel (.xlsx) workbook.
 * Includes REGISTERED, WAITLISTED, and CANCELLED records; masks mobile numbers by default.
 */
export async function exportEventRegistrationsXlsx(params: {
  eventId?: string;
  actor: PublicUser;
  includeFullMobile?: boolean;
}): Promise<number> {
  const db = getDbOrThrow();
  const { eventId, actor, includeFullMobile = false } = params;
  if (includeFullMobile && actor.role !== 'ADMIN') {
    throw new ApiError(
      'Administrator privileges are required to export full participant mobile numbers.',
      403
    );
  }

  try {
    const regs: RegistrationRecord[] = [];
    const EXPORT_CHUNK = 500;
    const MAX_EXPORT_PAGES = 40;
    let lastDocSnap: DocumentData | null = null;
    for (let page = 0; page < MAX_EXPORT_PAGES; page += 1) {
      let q: Query<DocumentData> = collection(db, 'registrations');
      if (eventId) q = query(q, where('quizId', '==', eventId));
      q = query(q, orderBy('registeredAt', 'desc'), orderBy(documentId(), 'desc'));
      if (lastDocSnap) {
        q = query(q, startAfter(lastDocSnap));
      }
      const snap = await getDocs(query(q, limit(EXPORT_CHUNK)));
      if (snap.empty) break;
      for (const d of snap.docs) {
        regs.push(d.data() as RegistrationRecord);
      }
      lastDocSnap = snap.docs[snap.docs.length - 1];
      if (snap.docs.length < EXPORT_CHUNK) break;
    }

    const uniqueEventIds = Array.from(new Set([
      ...(eventId ? [eventId] : []),
      ...regs.map((r) => r.quizId),
    ]));
    const eventById = await fetchDocsByIds<QuizEvent>(db, 'quizzes', uniqueEventIds);

    // Include attendance status column for single webinar exports
    const attendanceByKey = new Map<string, EventAttendanceRecord>();
    if (eventId) {
      const targetEvent = eventById.get(eventId);
      if (targetEvent && getEffectiveEventType(targetEvent) === 'WEBINAR') {
        try {
          const attRecords = await listEventAttendance(eventId);
          for (const rec of attRecords) {
            attendanceByKey.set(`${eventId}_${rec.userId}`, rec);
          }
        } catch {
          // Leave attendance blank if coordinator lacks read access or none recorded
        }
      }
    }

    const decryptedMobileByRegId = includeFullMobile
      ? Object.fromEntries(
          Object.entries(
            await batchDecryptMobilesPaginated(
              'registrations',
              regs.map((r) => r.id),
              'event_registrations_xlsx_export'
            )
          ).map(([id, val]) => [id, val?.mobileNumber])
        )
      : {};

    const singleEvent = eventId ? eventById.get(eventId) : undefined;
    const wb = await buildRegistrationsWorkbook({
      registrations: regs,
      eventById,
      attendanceByKey,
      decryptedMobileByRegId,
      includeFullMobile,
      titleLabel: singleEvent
        ? `${singleEvent.title} — Registrations`
        : 'IMA MSN 2026 — All Event Registrations',
    });

    const bytes = await workbookToBytes(wb);
    const filename = singleEvent
      ? buildSafeExportFilename(
          singleEvent.title,
          includeFullMobile ? 'Registrations_FullMobile' : 'Registrations'
        )
      : includeFullMobile
        ? 'IMA_MSN_All_Event_Registrations_FullMobile.xlsx'
        : 'IMA_MSN_All_Event_Registrations.xlsx';

    triggerXlsxDownload(bytes, filename);
    await recordExportAudit(eventId ?? 'ALL', 'REGISTRATIONS_EXPORTED', regs.length, includeFullMobile);
    return regs.length;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    handleFirestoreError(err, OperationType.LIST, 'registrations');
  }
}

/**
 * Exports Webinar Attendance as a separate styled Excel (.xlsx) workbook with summary metrics.
 */
export async function exportWebinarAttendanceXlsx(params: {
  event: QuizEvent;
  registrations: RegistrationRecord[];
  attendanceRecords: EventAttendanceRecord[];
}): Promise<void> {
  const { event, registrations, attendanceRecords } = params;
  const wb = await buildWebinarAttendanceWorkbook({
    event,
    registrations,
    attendanceRecords,
  });
  const bytes = await workbookToBytes(wb);
  const filename = buildSafeExportFilename(event.title, 'Attendance');
  triggerXlsxDownload(bytes, filename);
  await recordExportAudit(event.id, 'ATTENDANCE_EXPORTED', attendanceRecords.length, false);
}

async function listByQuizPaginated<T>(
  collectionName: 'registrations' | 'quiz_sessions' | 'responses' | 'live_responses',
  quizId: string
): Promise<T[]> {
  const db = getDbOrThrow();
  const out: T[] = [];
  let lastDoc: DocumentData | null = null;
  const PAGE = 500;
  for (let i = 0; i < 40; i += 1) {
    let q: Query<DocumentData> = query(
      collection(db, collectionName),
      where('quizId', '==', quizId),
      orderBy(documentId()),
      limit(PAGE)
    );
    if (lastDoc) q = query(q, startAfter(lastDoc));
    const snap = await getDocs(q);
    if (snap.empty) break;
    for (const d of snap.docs) out.push(d.data() as T);
    lastDoc = snap.docs[snap.docs.length - 1];
    if (snap.docs.length < PAGE) break;
  }
  return out;
}

/**
 * Exports Quiz Results as a genuine TWO-WORKSHEET Excel (.xlsx) workbook:
 *   Sheet 1: Results Summary
 *   Sheet 2: Question-wise Breakdown (merged participant-wise matrix)
 */
export async function exportQuizResultsXlsx(
  quizId: string,
  actor: PublicUser,
  options?: { includeFullMobile?: boolean }
): Promise<void> {
  const db = getDbOrThrow();
  const quiz = await getQuizByIdOrThrow(quizId);
  assertQuizMasterOrAdminAccess(quiz, actor);
  const includeFullMobile = options?.includeFullMobile === true;
  if (includeFullMobile && actor.role !== 'ADMIN') {
    throw new ApiError(
      'Administrator privileges are required to export full participant mobile numbers.',
      403
    );
  }

  try {
    const [reportSnap, registrations, sessions, questions, responses, liveResponses, liveStateSnap] =
      await Promise.all([
        getDoc(doc(db, 'quiz_reports', quiz.id)),
        listByQuizPaginated<RegistrationRecord>('registrations', quiz.id),
        listByQuizPaginated<QuizSessionRecord>('quiz_sessions', quiz.id),
        listQuestionsByQuiz(quiz.id, 500),
        listByQuizPaginated<QuestionResponseRecord>('responses', quiz.id),
        listByQuizPaginated<LiveResponseRecord>('live_responses', quiz.id),
        getDoc(doc(db, 'live_sessions', quiz.id)).catch(() => null),
      ]);

    if (!reportSnap.exists()) {
      throw new ApiError(
        'No generated results report found for this quiz yet. Generate results first.',
        400
      );
    }

    const report = reportSnap.data() as QuizReportRecord;
    const activeRegistrations = registrations.filter((r) => r.status === 'REGISTERED');

    const decryptedMobileByRegId = includeFullMobile
      ? Object.fromEntries(
          Object.entries(
            await batchDecryptMobilesPaginated(
              'registrations',
              activeRegistrations.map((r) => r.id),
              'quiz_results_xlsx_export'
            )
          ).map(([id, val]) => [id, val?.mobileNumber])
        )
      : {};

    const liveState =
      liveStateSnap && liveStateSnap.exists()
        ? (liveStateSnap.data() as LiveQuizSessionState)
        : null;

    const wb = await buildQuizResultsWorkbook({
      quiz,
      report,
      questions,
      registrations,
      sessions,
      responses,
      liveResponses,
      liveState,
      decryptedMobileByRegId,
      includeFullMobile,
    });

    const bytes = await workbookToBytes(wb);
    const filename = buildSafeExportFilename(quiz.title, 'Results');
    triggerXlsxDownload(bytes, filename);
    await recordExportAudit(quiz.id, 'RESULTS_EXCEL_EXPORTED', activeRegistrations.length, includeFullMobile);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    handleFirestoreError(err, OperationType.GET, `quiz_reports/${quizId}`);
  }
}
