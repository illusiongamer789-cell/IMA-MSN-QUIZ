// ============================================================================
// UNIFIED EVENT, REGISTRATION CANCELLATION, PROTECTED JOIN LINK,
// WEBINAR ATTENDANCE, COORDINATOR VALIDATION & EXPORT AUDIT HANDLERS
// ============================================================================

import {
  getAllEventCoordinatorIds,
  getEffectiveEventType,
  isUserEligibleForEventLevel,
} from '../../../shared/events';
import type {
  AttendanceSessionSpan,
  AttendanceSource,
  AttendanceStatus,
  AuditLogRecord,
  EventAttendanceRecord,
  ParticipantProfile,
  PublicUser,
  QuizEvent,
  RegistrationRecord,
} from '../../../shared/types';
import type { AuthenticatedActor, FirestoreStore, TransactionWriteOp } from '../types';
import { buildParticipantCounterPatch } from '../utils/counters';
import { WorkerHttpError } from '../utils/errors';
import {
  assertGlobalAdmin,
  assertQuizMasterOrAdminAccess,
  assertValidDocId,
  buildAuditLogOp,
  canActorAccessState,
  getQuizOrThrow,
  isGlobalAdmin,
  stripUndefined,
} from '../utils/helpers';

const VALID_ATTENDANCE_STATUSES = new Set<AttendanceStatus>([
  'ATTENDED',
  'PARTIALLY_ATTENDED',
  'ABSENT',
  'NOT_VERIFIED',
]);

const VALID_IMPORT_SOURCES = new Set<AttendanceSource>(['CSV_IMPORT', 'ZOOM_WEBHOOK']);

const VALID_EXPORT_ACTIONS = new Set<AuditLogRecord['action']>([
  'REGISTRATIONS_EXPORTED',
  'ATTENDANCE_EXPORTED',
  'RESULTS_EXCEL_EXPORTED',
]);

const MAX_IMPORT_ROWS = 1000;

export interface EventPrivateConfig {
  eventId: string;
  joinUrl: string;
  updatedAt: number;
  updatedBy: string;
}

export function isActorEventCoordinator(event: QuizEvent, actor: AuthenticatedActor): boolean {
  if (isGlobalAdmin(actor)) return true;
  if (actor.role === 'ADMIN' && canActorAccessState(actor, event.stateScope)) {
    return true;
  }
  const uid = actor.uid;
  if (Array.isArray(event.assignedQuizMasterIds) && event.assignedQuizMasterIds.includes(uid)) {
    return true;
  }
  if (Array.isArray(event.quizCoordinatorIds) && event.quizCoordinatorIds.includes(uid)) {
    return true;
  }
  if (Array.isArray(event.webinarConfig?.hostIds) && event.webinarConfig.hostIds.includes(uid)) {
    return true;
  }
  if (
    Array.isArray(event.webinarConfig?.coordinatorIds) &&
    event.webinarConfig.coordinatorIds.includes(uid)
  ) {
    return true;
  }
  if (
    Array.isArray(event.offlineConfig?.coordinatorIds) &&
    event.offlineConfig.coordinatorIds.includes(uid)
  ) {
    return true;
  }
  return false;
}

export function assertEventCoordinatorOrAdminAccess(
  event: QuizEvent,
  actor: AuthenticatedActor
): void {
  if (isActorEventCoordinator(event, actor)) return;
  throw new WorkerHttpError(
    'You are not authorized to manage or export data for this event.',
    403
  );
}

function assertSafeWebinarUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new WorkerHttpError('A valid webinar joining URL is required.', 400);
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 1000) {
    throw new WorkerHttpError('Webinar joining URL exceeds maximum allowed length.', 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WorkerHttpError('Webinar joining URL must be a valid HTTPS link.', 400);
  }
  if (parsed.protocol !== 'https:') {
    throw new WorkerHttpError('Webinar joining URL must use HTTPS.', 400);
  }
  return parsed.toString();
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

function deriveAttendanceStatusFromDuration(
  totalDurationSeconds: number,
  explicit?: string
): AttendanceStatus {
  if (explicit && VALID_ATTENDANCE_STATUSES.has(explicit as AttendanceStatus)) {
    return explicit as AttendanceStatus;
  }
  if (totalDurationSeconds >= 600) return 'ATTENDED';
  if (totalDurationSeconds > 0) return 'PARTIALLY_ATTENDED';
  return 'NOT_VERIFIED';
}

export async function handleCancelEventRegistration(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  eventId: string;
  now?: number;
}): Promise<{
  registration: RegistrationRecord;
  promotedUserId: string | null;
}> {
  const { store, actor, eventId } = params;
  const now = params.now ?? Date.now();
  assertValidDocId(eventId, 'Event ID');

  // Pre-query earliest waitlisted registrations in case a confirmed seat opens up.
  const eventPrecheck = await getQuizOrThrow(store, eventId);
  const candidateWaitlistDocs =
    eventPrecheck.waitlistEnabled === true
      ? await store.queryCollection<RegistrationRecord>(
          'registrations',
          [
            { field: 'quizId', op: 'EQUAL', value: eventId },
            { field: 'status', op: 'EQUAL', value: 'WAITLISTED' },
          ],
          { orderByField: 'registeredAt', direction: 'ASCENDING', limit: 5 }
        )
      : [];

  const regId = `${eventId}_${actor.uid}`;
  return store.runTransaction(async (tx) => {
    const [quizSnap, regSnap, profileSnap] = await Promise.all([
      tx.getDoc<QuizEvent>(`quizzes/${eventId}`),
      tx.getDoc<RegistrationRecord>(`registrations/${regId}`),
      tx.getDoc<ParticipantProfile>(`participants/${actor.uid}`),
    ]);

    if (!quizSnap) {
      throw new WorkerHttpError('Event not found.', 404);
    }
    if (!regSnap) {
      throw new WorkerHttpError('Registration record not found.', 404);
    }

    const quiz = quizSnap.data;
    const reg = regSnap.data;
    if (reg.userId !== actor.uid) {
      throw new WorkerHttpError('You may only cancel your own registration.', 403);
    }
    if (reg.status === 'CANCELLED') {
      return { registration: reg, promotedUserId: null };
    }
    if (quiz.status === 'COMPLETED' || quiz.status === 'ARCHIVED') {
      throw new WorkerHttpError('Registrations cannot be cancelled after the event completes.', 400);
    }

    const wasRegistered = reg.status === 'REGISTERED';
    const currentRegistered = typeof quiz.registeredCount === 'number' ? quiz.registeredCount : 0;
    const currentWaitlisted = typeof quiz.waitlistedCount === 'number' ? quiz.waitlistedCount : 0;

    const cancelledReg: RegistrationRecord = {
      ...reg,
      status: 'CANCELLED',
      cancelledAt: now,
      waitlistPosition: undefined,
    };

    let promotedUserId: string | null = null;
    let nextRegisteredCount = wasRegistered ? Math.max(0, currentRegistered - 1) : currentRegistered;
    let nextWaitlistedCount = wasRegistered ? currentWaitlisted : Math.max(0, currentWaitlisted - 1);

    // If a confirmed seat opened up on a waitlist-enabled event, promote the earliest waitlisted entry.
    if (wasRegistered && quiz.waitlistEnabled === true && candidateWaitlistDocs.length > 0) {
      for (const candidate of candidateWaitlistDocs) {
        if (candidate.data.userId === actor.uid) continue;
        const freshCandidateSnap = await tx.getDoc<RegistrationRecord>(
          `registrations/${candidate.id}`
        );
        if (!freshCandidateSnap || freshCandidateSnap.data.status !== 'WAITLISTED') {
          continue;
        }
        const promotedProfileSnap = await tx.getDoc<ParticipantProfile>(
          `participants/${freshCandidateSnap.data.userId}`
        );
        const promotedReg: RegistrationRecord = {
          ...freshCandidateSnap.data,
          status: 'REGISTERED',
          promotedAt: now,
          waitlistPosition: undefined,
        };
        tx.set(
          `registrations/${freshCandidateSnap.id}`,
          stripUndefined({ ...promotedReg, uid: promotedReg.userId }) as Record<string, unknown>,
          { updateTime: freshCandidateSnap.updateTime }
        );
        if (promotedProfileSnap) {
          const patch = buildParticipantCounterPatch(
            promotedProfileSnap.data,
            'registrationCount',
            1
          );
          if (Object.keys(patch).length > 0) {
            tx.patch(
              `participants/${freshCandidateSnap.data.userId}`,
              { ...patch, updatedAt: now },
              { updateTime: promotedProfileSnap.updateTime }
            );
          }
        }
        nextRegisteredCount += 1;
        nextWaitlistedCount = Math.max(0, nextWaitlistedCount - 1);
        promotedUserId = promotedReg.userId;
        break;
      }
    }

    tx.set(
      `registrations/${regId}`,
      stripUndefined({ ...cancelledReg, uid: actor.uid }) as Record<string, unknown>,
      { updateTime: regSnap.updateTime }
    );
    tx.patch(
      `quizzes/${eventId}`,
      {
        registeredCount: nextRegisteredCount,
        waitlistedCount: nextWaitlistedCount,
        updatedAt: now,
      },
      { updateTime: quizSnap.updateTime }
    );

    if (wasRegistered && profileSnap) {
      const patch = buildParticipantCounterPatch(profileSnap.data, 'registrationCount', -1);
      if (Object.keys(patch).length > 0) {
        tx.patch(
          `participants/${actor.uid}`,
          { ...patch, updatedAt: now },
          { updateTime: profileSnap.updateTime }
        );
      }
    }

    const auditOp = buildAuditLogOp({
      actorId: actor.uid,
      actorName: actor.user.fullName,
      actorRole: actor.role,
      action: 'EVENT_REGISTRATION_CANCELLED',
      targetType: 'QUIZ',
      targetId: eventId,
      summary: `Participant ${actor.user.fullName} cancelled ${reg.status} registration for "${quiz.title}"${promotedUserId ? ' (earliest waitlisted participant promoted)' : ''}.`,
      metadata: {
        previousStatus: reg.status,
        promotedUserId: promotedUserId ?? null,
      },
      now,
    });
    if (auditOp.type === 'set') {
      tx.set(auditOp.path, auditOp.data);
    }

    return { registration: cancelledReg, promotedUserId };
  });
}

export async function handleSaveWebinarJoinLink(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  eventId: string;
  body: Record<string, unknown>;
  now?: number;
}): Promise<{ saved: true; hasProtectedJoinUrl: true }> {
  const { store, actor, eventId, body } = params;
  const now = params.now ?? Date.now();
  const event = await getQuizOrThrow(store, eventId);
  assertEventCoordinatorOrAdminAccess(event, actor);

  if (getEffectiveEventType(event) === 'OFFLINE') {
    throw new WorkerHttpError(
      'Protected live streaming links are only supported for Quiz and Webinar events.',
      400
    );
  }

  const joinUrl = assertSafeWebinarUrl(body.joinUrl);
  const existingPrivateSnap = await store.getDoc<Record<string, unknown>>(
    `event_private/${eventId}`
  );
  const privateDoc: EventPrivateConfig & Record<string, unknown> = {
    ...(existingPrivateSnap?.data ?? {}),
    eventId,
    joinUrl,
    updatedAt: now,
    updatedBy: actor.uid,
  };

  await store.batchWrite([
    {
      type: 'set',
      path: `event_private/${eventId}`,
      data: stripUndefined(privateDoc) as unknown as Record<string, unknown>,
    },
    {
      type: 'patch',
      path: `quizzes/${eventId}`,
      data: stripUndefined({
        webinarConfig: {
          ...(event.webinarConfig ?? {
            platform: 'ZOOM',
            hostIds: [],
            speakerIds: [],
            coordinatorIds: [],
          }),
          hasProtectedJoinUrl: true,
        },
        updatedAt: now,
      }) as Record<string, unknown>,
    },
  ]);

  return { saved: true, hasProtectedJoinUrl: true };
}

export async function handleGetWebinarJoinLink(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  eventId: string;
}): Promise<{ joinUrl: string; platform: string; title: string }> {
  const { store, actor, eventId } = params;
  const event = await getQuizOrThrow(store, eventId);

  if (getEffectiveEventType(event) === 'OFFLINE') {
    throw new WorkerHttpError(
      'Live streaming links are only available for Quiz and Webinar events.',
      400
    );
  }

  const isSpeaker =
    Array.isArray(event.webinarConfig?.speakerIds) &&
    event.webinarConfig.speakerIds.includes(actor.uid);

  let authorized = isActorEventCoordinator(event, actor) || isSpeaker;
  if (!authorized) {
    const regSnap = await store.getDoc<RegistrationRecord>(`registrations/${eventId}_${actor.uid}`);
    if (regSnap?.data.status === 'REGISTERED') {
      authorized = true;
    }
  }

  if (!authorized) {
    throw new WorkerHttpError(
      'The joining link is restricted to confirmed registered participants and authorized event coordinators.',
      403
    );
  }

  const privateSnap = await store.getDoc<EventPrivateConfig>(`event_private/${eventId}`);
  if (!privateSnap?.data.joinUrl) {
    throw new WorkerHttpError(
      'The webinar joining link has not been configured by the organizers yet.',
      404
    );
  }

  return {
    joinUrl: privateSnap.data.joinUrl,
    platform: event.webinarConfig?.platform ?? 'OTHER',
    title: event.title,
  };
}

export async function handleListEventAttendance(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  eventId: string;
}): Promise<{ records: EventAttendanceRecord[] }> {
  const { store, actor, eventId } = params;
  const event = await getQuizOrThrow(store, eventId);
  assertEventCoordinatorOrAdminAccess(event, actor);

  const docs = await store.queryCollection<EventAttendanceRecord>(
    'event_attendance',
    [{ field: 'eventId', op: 'EQUAL', value: eventId }],
    { limit: 2000 }
  );
  return {
    records: docs.map((d) => d.data).sort((a, b) => a.fullName.localeCompare(b.fullName)),
  };
}

export async function handleMarkWebinarAttendance(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  eventId: string;
  body: Record<string, unknown>;
  now?: number;
}): Promise<{ record: EventAttendanceRecord }> {
  const { store, actor, eventId, body } = params;
  const now = params.now ?? Date.now();
  const event = await getQuizOrThrow(store, eventId);
  assertEventCoordinatorOrAdminAccess(event, actor);

  if (getEffectiveEventType(event) !== 'WEBINAR') {
    throw new WorkerHttpError('Attendance management is only available for Webinar events.', 400);
  }

  const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
  assertValidDocId(userId, 'Participant User ID');

  const status = typeof body.status === 'string' ? (body.status.trim() as AttendanceStatus) : undefined;
  if (!status || !VALID_ATTENDANCE_STATUSES.has(status)) {
    throw new WorkerHttpError('Invalid attendance status.', 400);
  }

  const regSnap = await store.getDoc<RegistrationRecord>(`registrations/${eventId}_${userId}`);
  const reg = regSnap?.data;

  const participantId =
    reg?.participantId ||
    (typeof body.participantId === 'string' ? body.participantId.trim() : '');
  const participantName =
    reg?.fullName ||
    (typeof body.participantName === 'string' ? body.participantName.trim().slice(0, 140) : '');
  const email =
    reg?.email || (typeof body.email === 'string' ? body.email.trim().toLowerCase() : '');

  if (!participantId || !participantName) {
    throw new WorkerHttpError('Participant registration or identity details are required.', 400);
  }

  const durationSeconds = Math.max(
    0,
    Math.min(
      86_400,
      typeof body.totalDurationSeconds === 'number' && Number.isFinite(body.totalDurationSeconds)
        ? Math.round(body.totalDurationSeconds)
        : typeof body.durationMinutes === 'number' && Number.isFinite(body.durationMinutes)
          ? Math.round(body.durationMinutes * 60)
          : 0
    )
  );
  const joinCount = Math.max(
    0,
    Math.min(
      100,
      typeof body.joinCount === 'number' && Number.isFinite(body.joinCount)
        ? Math.round(body.joinCount)
        : status === 'ATTENDED' || status === 'PARTIALLY_ATTENDED'
          ? 1
          : 0
    )
  );

  const firstJoinAt = parseTimestampMs(body.firstJoinAt);
  const lastLeaveAt = parseTimestampMs(body.lastLeaveAt);
  const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 500) : undefined;

  const docId = `${eventId}_${userId}`;
  const existing = await store.getDoc<EventAttendanceRecord>(`event_attendance/${docId}`);
  const record: EventAttendanceRecord = {
    id: docId,
    eventId,
    userId,
    participantId,
    fullName: participantName,
    email,
    college: reg?.college ?? '',
    state: reg?.state ?? '',
    batchYear: reg?.batchYear ?? '',
    registrationStatus: reg?.status ?? 'REGISTERED',
    status,
    ...(firstJoinAt !== undefined ? { firstJoinAt } : existing?.data.firstJoinAt ? { firstJoinAt: existing.data.firstJoinAt } : {}),
    ...(lastLeaveAt !== undefined ? { lastLeaveAt } : existing?.data.lastLeaveAt ? { lastLeaveAt: existing.data.lastLeaveAt } : {}),
    totalDurationSeconds: durationSeconds,
    joinCount,
    sessions: existing?.data.sessions ?? [],
    source: 'MANUAL',
    ...(notes ? { notes } : {}),
    markedBy: actor.uid,
    markedByName: actor.user.fullName,
    createdAt: existing?.data.createdAt ?? now,
    updatedAt: now,
  };

  await store.batchWrite([
    {
      type: 'set',
      path: `event_attendance/${docId}`,
      data: stripUndefined(record) as unknown as Record<string, unknown>,
    },
    buildAuditLogOp({
      actorId: actor.uid,
      actorName: actor.user.fullName,
      actorRole: actor.role,
      action: 'WEBINAR_ATTENDANCE_UPDATED',
      targetType: 'ATTENDANCE',
      targetId: docId,
      summary: `Marked ${participantName} (${participantId}) as ${status} for webinar "${event.title}".`,
      metadata: {
        eventId,
        status,
        totalDurationSeconds: durationSeconds,
      },
      now,
    }),
  ]);

  return { record };
}

export async function handleImportWebinarAttendance(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  eventId: string;
  body: Record<string, unknown>;
  now?: number;
}): Promise<{
  importedCount: number;
  unmatchedCount: number;
  unmatchedIdentifiers: string[];
}> {
  const { store, actor, eventId, body } = params;
  const now = params.now ?? Date.now();
  const event = await getQuizOrThrow(store, eventId);
  assertEventCoordinatorOrAdminAccess(event, actor);

  if (getEffectiveEventType(event) !== 'WEBINAR') {
    throw new WorkerHttpError('Attendance import is only available for Webinar events.', 400);
  }

  const rawSource = typeof body.source === 'string' ? body.source.trim() : 'CSV_IMPORT';
  const source: AttendanceSource = VALID_IMPORT_SOURCES.has(rawSource as AttendanceSource)
    ? (rawSource as AttendanceSource)
    : 'CSV_IMPORT';

  if (event.webinarConfig?.platform === 'YOUTUBE_LIVE' && source === 'ZOOM_WEBHOOK') {
    throw new WorkerHttpError(
      'Automated Zoom attendance logs cannot be imported for YouTube Live events.',
      400
    );
  }

  if (!Array.isArray(body.rows) || body.rows.length === 0) {
    throw new WorkerHttpError('Provide at least one attendance row to import.', 400);
  }
  if (body.rows.length > MAX_IMPORT_ROWS) {
    throw new WorkerHttpError(`Maximum ${MAX_IMPORT_ROWS} rows may be imported per request.`, 400);
  }

  const regDocs = await store.queryCollection<RegistrationRecord>('registrations', [
    { field: 'quizId', op: 'EQUAL', value: eventId },
  ]);
  const byUserId = new Map<string, RegistrationRecord>();
  const byParticipantId = new Map<string, RegistrationRecord>();
  const byEmail = new Map<string, RegistrationRecord>();
  for (const d of regDocs) {
    byUserId.set(d.data.userId, d.data);
    byParticipantId.set(d.data.participantId.trim().toUpperCase(), d.data);
    byEmail.set(d.data.email.trim().toLowerCase(), d.data);
  }

  const aggregated = new Map<
    string,
    {
      reg: RegistrationRecord;
      sessions: AttendanceSessionSpan[];
      seenSessionIds: Set<string>;
      totalDurationSeconds: number;
      firstJoinAt?: number;
      lastLeaveAt?: number;
      explicitStatus?: string;
      externalParticipantId?: string;
      externalEventId?: string;
      notes?: string;
    }
  >();
  const unmatchedIdentifiers: string[] = [];

  for (const rawRow of body.rows) {
    if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) continue;
    const row = rawRow as Record<string, unknown>;
    const rowUserId = typeof row.userId === 'string' ? row.userId.trim() : '';
    const rowPartId =
      typeof row.participantId === 'string' ? row.participantId.trim().toUpperCase() : '';
    const rowEmail = typeof row.email === 'string' ? row.email.trim().toLowerCase() : '';
    const rowExtSessionId =
      typeof row.externalSessionId === 'string' ? row.externalSessionId.trim().slice(0, 160) : '';
    const rowExtPartId =
      typeof row.externalParticipantId === 'string'
        ? row.externalParticipantId.trim().slice(0, 160)
        : '';
    const rowExtEventId =
      typeof row.externalEventId === 'string' ? row.externalEventId.trim().slice(0, 160) : '';

    const matched =
      (rowUserId ? byUserId.get(rowUserId) : undefined) ||
      (rowPartId ? byParticipantId.get(rowPartId) : undefined) ||
      (rowEmail ? byEmail.get(rowEmail) : undefined);

    if (!matched) {
      const label = rowEmail || rowPartId || rowUserId || 'unknown';
      if (unmatchedIdentifiers.length < 50) unmatchedIdentifiers.push(label);
      continue;
    }

    const joinAt = parseTimestampMs(row.joinTime ?? row.joinAt);
    const leaveAt = parseTimestampMs(row.leaveTime ?? row.leaveAt);
    let durSec = 0;
    if (typeof row.durationSeconds === 'number' && Number.isFinite(row.durationSeconds)) {
      durSec = Math.max(0, Math.round(row.durationSeconds));
    } else if (typeof row.durationMinutes === 'number' && Number.isFinite(row.durationMinutes)) {
      durSec = Math.max(0, Math.round(row.durationMinutes * 60));
    } else if (joinAt && leaveAt && leaveAt > joinAt) {
      durSec = Math.round((leaveAt - joinAt) / 1000);
    }

    let entry = aggregated.get(matched.userId);
    if (!entry) {
      entry = {
        reg: matched,
        sessions: [],
        seenSessionIds: new Set<string>(),
        totalDurationSeconds: 0,
      };
      aggregated.set(matched.userId, entry);
    }
    // Skip duplicate webhook deliveries for the same external session ID
    if (rowExtSessionId && entry.seenSessionIds.has(rowExtSessionId)) {
      continue;
    }
    if (rowExtSessionId) {
      entry.seenSessionIds.add(rowExtSessionId);
    }
    if (rowExtPartId) entry.externalParticipantId = rowExtPartId;
    if (rowExtEventId) entry.externalEventId = rowExtEventId;
    if (joinAt) {
      entry.sessions.push({
        joinedAt: joinAt,
        ...(leaveAt ? { leftAt: leaveAt } : {}),
        durationSeconds: durSec,
        ...(rowExtSessionId ? { externalSessionId: rowExtSessionId } : {}),
      });
      if (entry.firstJoinAt === undefined || joinAt < entry.firstJoinAt) {
        entry.firstJoinAt = joinAt;
      }
    }
    if (leaveAt && (entry.lastLeaveAt === undefined || leaveAt > entry.lastLeaveAt)) {
      entry.lastLeaveAt = leaveAt;
    }
    entry.totalDurationSeconds += durSec;
    if (typeof row.status === 'string' && row.status.trim()) {
      entry.explicitStatus = row.status.trim().toUpperCase();
    }
    if (typeof row.notes === 'string' && row.notes.trim()) {
      entry.notes = row.notes.trim().slice(0, 500);
    }
  }

  const ops: TransactionWriteOp[] = [];
  for (const [userId, entry] of aggregated.entries()) {
    const docId = `${eventId}_${userId}`;
    const record: EventAttendanceRecord = {
      id: docId,
      eventId,
      userId,
      participantId: entry.reg.participantId,
      fullName: entry.reg.fullName,
      email: entry.reg.email,
      college: entry.reg.college,
      state: entry.reg.state,
      batchYear: entry.reg.batchYear,
      registrationStatus: entry.reg.status,
      status: deriveAttendanceStatusFromDuration(entry.totalDurationSeconds, entry.explicitStatus),
      ...(entry.firstJoinAt !== undefined ? { firstJoinAt: entry.firstJoinAt } : {}),
      ...(entry.lastLeaveAt !== undefined ? { lastLeaveAt: entry.lastLeaveAt } : {}),
      totalDurationSeconds: Math.min(86_400, entry.totalDurationSeconds),
      joinCount: Math.max(entry.sessions.length, entry.totalDurationSeconds > 0 ? 1 : 0),
      sessions: entry.sessions.slice(0, 50),
      source,
      ...(entry.externalParticipantId ? { externalParticipantId: entry.externalParticipantId } : {}),
      ...(entry.externalEventId ? { externalEventId: entry.externalEventId } : {}),
      ...(entry.notes ? { notes: entry.notes } : {}),
      markedBy: actor.uid,
      markedByName: actor.user.fullName,
      createdAt: now,
      updatedAt: now,
    };
    ops.push({
      type: 'set',
      path: `event_attendance/${docId}`,
      data: stripUndefined(record) as unknown as Record<string, unknown>,
    });
  }

  if (ops.length > 0) {
    const importedCount = ops.length;
    ops.push(
      buildAuditLogOp({
        actorId: actor.uid,
        actorName: actor.user.fullName,
        actorRole: actor.role,
        action: 'WEBINAR_ATTENDANCE_IMPORTED',
        targetType: 'ATTENDANCE',
        targetId: eventId,
        summary: `Imported ${importedCount} verified attendance record(s) (${source}) for webinar "${event.title}".`,
        metadata: {
          source,
          importedCount,
          unmatchedCount: unmatchedIdentifiers.length,
        },
        now,
      })
    );
    // Chunk writes to stay safely below Firestore's 500-operation batch limit
    const BATCH_CHUNK_SIZE = 400;
    for (let i = 0; i < ops.length; i += BATCH_CHUNK_SIZE) {
      await store.batchWrite(ops.slice(i, i + BATCH_CHUNK_SIZE));
    }
  }

  return {
    importedCount: aggregated.size,
    unmatchedCount: unmatchedIdentifiers.length,
    unmatchedIdentifiers,
  };
}

export async function handleAuditExportAction(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  eventId: string;
  body: Record<string, unknown>;
  now?: number;
}): Promise<{ logged: true }> {
  const { store, actor, eventId, body } = params;
  const now = params.now ?? Date.now();
  const action = typeof body.action === 'string' ? (body.action.trim() as AuditLogRecord['action']) : undefined;
  if (!action || !VALID_EXPORT_ACTIONS.has(action)) {
    throw new WorkerHttpError('Invalid export audit action.', 400);
  }

  let targetTitle = 'All Events';
  if (eventId === 'ALL') {
    if (action !== 'REGISTRATIONS_EXPORTED') {
      throw new WorkerHttpError('Only registration exports may span all events.', 400);
    }
    assertGlobalAdmin(actor);
  } else {
    const event = await getQuizOrThrow(store, eventId);
    targetTitle = event.title;
    if (action === 'RESULTS_EXCEL_EXPORTED') {
      assertQuizMasterOrAdminAccess(event, actor);
    } else {
      assertEventCoordinatorOrAdminAccess(event, actor);
    }
  }

  const rowCount =
    typeof body.rowCount === 'number' && Number.isFinite(body.rowCount)
      ? Math.max(0, Math.round(body.rowCount))
      : undefined;
  const includeFullMobile = body.includeFullMobile === true;
  if (includeFullMobile) {
    assertGlobalAdmin(actor);
  }

  const label =
    action === 'RESULTS_EXCEL_EXPORTED'
      ? 'quiz results (.xlsx)'
      : action === 'ATTENDANCE_EXPORTED'
        ? 'webinar attendance (.xlsx)'
        : 'event registrations (.xlsx)';

  await store.batchWrite([
    buildAuditLogOp({
      actorId: actor.uid,
      actorName: actor.user.fullName,
      actorRole: actor.role,
      action,
      targetType: action === 'ATTENDANCE_EXPORTED' ? 'ATTENDANCE' : 'QUIZ',
      targetId: eventId,
      summary: `Exported ${label} for "${targetTitle}"${rowCount !== undefined ? ` (${rowCount} rows)` : ''}${includeFullMobile ? ' with full mobile numbers' : ''}.`,
      metadata: {
        rowCount: rowCount ?? null,
        includeFullMobile,
      },
      now,
    }),
  ]);

  return { logged: true };
}

export async function handleValidateEventCoordinators(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  body: Record<string, unknown>;
}): Promise<{
  valid: boolean;
  rejected: Array<{ userId: string; reason: string }>;
}> {
  const { store, actor, body } = params;
  if (actor.role !== 'ADMIN') {
    throw new WorkerHttpError('Administrator privileges are required.', 403);
  }

  const scope = (body.competitionScope as QuizEvent['competitionScope']) || 'NATIONAL_COUNCIL';
  const stateScope = typeof body.stateScope === 'string' ? body.stateScope.trim() : undefined;
  const collegeScope = typeof body.collegeScope === 'string' ? body.collegeScope.trim() : undefined;
  const ids = getAllEventCoordinatorIds({
    assignedQuizMasterIds: Array.isArray(body.assignedQuizMasterIds)
      ? (body.assignedQuizMasterIds as string[])
      : [],
    quizCoordinatorIds: Array.isArray(body.quizCoordinatorIds)
      ? (body.quizCoordinatorIds as string[])
      : [],
    webinarConfig: {
      platform: 'ZOOM',
      hostIds: Array.isArray(body.hostIds) ? (body.hostIds as string[]) : [],
      speakerIds: Array.isArray(body.speakerIds) ? (body.speakerIds as string[]) : [],
      coordinatorIds: Array.isArray(body.webinarCoordinatorIds)
        ? (body.webinarCoordinatorIds as string[])
        : [],
    },
    offlineConfig: {
      venueName: '',
      venueAddress: '',
      city: '',
      state: '',
      coordinatorIds: Array.isArray(body.offlineCoordinatorIds)
        ? (body.offlineCoordinatorIds as string[])
        : [],
    },
  } as QuizEvent);

  const rejected: Array<{ userId: string; reason: string }> = [];
  for (const uid of ids) {
    if (!uid || uid.length > 200) {
      rejected.push({ userId: String(uid), reason: 'Invalid user ID.' });
      continue;
    }
    const snap = await store.getDoc<PublicUser>(`users/${uid}`);
    if (!snap) {
      rejected.push({ userId: uid, reason: 'User account not found.' });
      continue;
    }
    if (!isUserEligibleForEventLevel(snap.data, scope, stateScope, collegeScope)) {
      rejected.push({
        userId: uid,
        reason: `${snap.data.fullName} does not match the selected ${scope} scope.`,
      });
    }
  }

  return { valid: rejected.length === 0, rejected };
}
