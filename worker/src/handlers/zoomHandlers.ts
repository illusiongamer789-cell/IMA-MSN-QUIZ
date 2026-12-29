// ============================================================================
// ZOOM MEETING SDK + SERVER-TO-SERVER OAUTH HANDLERS (CLOUDFLARE WORKER)
// - Current Meeting SDK Client ID / Client Secret HS256 JWT signing (`appKey`
//   payload field; NEVER uses deprecated SDK Key/Secret app).
// - Server-to-Server OAuth meeting create / retrieve / end + host ZAK token.
// - Strict event-specific RBAC: only assigned Coordinator / event host / Admin may
//   configure, start, end, or receive role=1 host signatures / ZAK tokens.
// - Participants strictly capped to role=0 attendee signatures and never
//   receive ZAK tokens, host keys, or upstream secrets.
// - Reuses protected Worker-only `event_private/{eventId}` Firestore record.
// - Ending Zoom NEVER modifies quiz status, timer, active question, or scores.
// ============================================================================

import { getEffectiveEventType } from '../../../shared/events';
import {
  parseZoomMeetingUrl,
  sanitizeZoomMeetingDigits,
} from '../../../shared/zoomUrl';
import type {
  AttendanceSessionSpan,
  EventAttendanceRecord,
  EventPrivateRecord,
  QuizEvent,
  RegistrationRecord,
  ZoomConfigMode,
  ZoomMeetingLifecycleStatus,
} from '../../../shared/types';
import {
  createZoomMeeting,
  endZoomMeeting,
  getZoomHostZakToken,
  getZoomMeeting,
  getZoomMeetingSdkCredentials,
  getZoomS2sCredentials,
  updateZoomMeeting,
} from '../services/zoomApiClient';
import type { AuthenticatedActor, FirestoreStore, WorkerEnv } from '../types';
import { WorkerHttpError } from '../utils/errors';
import {
  assertValidDocId,
  buildAuditLogOp,
  canActorAccessState,
  getQuizOrThrow,
  isGlobalAdmin,
  stripUndefined,
} from '../utils/helpers';

export type ZoomSignatureMode = 'VIDEO_SDK' | 'MEETING_SDK';

export interface ZoomSignatureResponse {
  configured: boolean;
  mode: ZoomSignatureMode;
  signature: string;
  role: 0 | 1;
  expiresAt: number;
  clientId?: string;
  meetingNumber?: string;
  password?: string;
  zak?: string;
  hostAuthorized?: boolean;
  hostAuthErrorCode?: string;
  hostAuthNotice?: string;
}

export interface ZoomEventStatusResponse {
  eventId: string;
  sdkConfigured: boolean;
  s2sConfigured: boolean;
  meetingConfigured: boolean;
  sdkEnabled: boolean;
  status: ZoomMeetingLifecycleStatus;
  meetingNumber?: string;
  hasMeetingPassword: boolean;
  zoomStartedAt: number | null;
  zoomEndedAt: number | null;
  canHost: boolean;
  joinAuthorized: boolean;
  zoomMandatory?: boolean;
  zoomConfigMode?: ZoomConfigMode;
  zoomHostDisplayName?: string;
  zoomParticipantInstructions?: string;
}

export interface ZoomHostStartResponse {
  alreadyLive: boolean;
  meetingNumber: string;
  password?: string;
  signature: string;
  clientId: string;
  role: 1;
  expiresAt: number;
  zak?: string;
  hostAuthorized: boolean;
  hostAuthErrorCode?: string;
  hostAuthNotice?: string;
  status: ZoomMeetingLifecycleStatus;
  zoomStartedAt: number;
}

export interface ZoomConfigureResponse {
  configured: boolean;
  createdViaApi: boolean;
  meetingNumber?: string;
  hasMeetingPassword: boolean;
  status: ZoomMeetingLifecycleStatus;
  removed?: boolean;
}

export interface ZoomEndResponse {
  ended: true;
  status: 'ENDED';
  quizUnchanged: true;
  zoomEndedAt: number;
}

const DEFAULT_TOKEN_TTL_SECONDS = 2 * 60 * 60; // 2 hours
const START_LOCK_TTL_MS = 20_000;
const MAX_TOPIC_LEN = 200;

// Sliding-window in-memory rate limits per (action, actorUid, eventId)
const RATE_LIMIT_WINDOWS = new Map<string, number[]>();
const SIGNATURE_MAX_PER_MIN = 15;
const LIFECYCLE_MAX_PER_MIN = 6;
const RATE_WINDOW_MS = 60_000;

export function resetZoomRateLimitsForTests(): void {
  RATE_LIMIT_WINDOWS.clear();
}

function enforceZoomRateLimit(
  bucket: string,
  maxRequests: number,
  now: number
): void {
  const cutoff = now - RATE_WINDOW_MS;
  const existing = (RATE_LIMIT_WINDOWS.get(bucket) ?? []).filter((ts) => ts > cutoff);
  if (existing.length >= maxRequests) {
    throw new WorkerHttpError(
      'Too many Zoom requests in a short window. Please wait a moment and retry.',
      429,
      { code: 'ZOOM_RATE_LIMITED' }
    );
  }
  existing.push(now);
  RATE_LIMIT_WINDOWS.set(bucket, existing);
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlEncodeJson(obj: Record<string, unknown>): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(obj)));
}

async function signHs256Jwt(
  payload: Record<string, unknown>,
  secret: string
): Promise<string> {
  const headerB64 = base64UrlEncodeJson({ alg: 'HS256', typ: 'JWT' });
  const payloadB64 = base64UrlEncodeJson(payload);
  const signingInput = `${headerB64}.${payloadB64}`;

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuffer = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sigBuffer))}`;
}

export function sanitizeZoomMeetingNumber(raw: unknown): string | null {
  return sanitizeZoomMeetingDigits(raw);
}

export function sanitizeZoomTopic(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length < 3 || trimmed.length > MAX_TOPIC_LEN) return null;
  if (!/^[a-zA-Z0-9._:-]+$/.test(trimmed)) return null;
  return trimmed;
}

function sanitizeSafeHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function isAuthorizedZoomHost(event: QuizEvent, actor: AuthenticatedActor): boolean {
  if (isGlobalAdmin(actor)) return true;
  if (actor.role === 'ADMIN' && canActorAccessState(actor, event.stateScope)) {
    return true;
  }
  if (
    actor.role === 'QUIZ_MASTER' &&
    Array.isArray(event.assignedQuizMasterIds) &&
    event.assignedQuizMasterIds.includes(actor.uid)
  ) {
    return true;
  }
  if (Array.isArray(event.webinarConfig?.hostIds) && event.webinarConfig.hostIds.includes(actor.uid)) {
    return true;
  }
  if (
    Array.isArray(event.webinarConfig?.coordinatorIds) &&
    event.webinarConfig.coordinatorIds.includes(actor.uid)
  ) {
    return true;
  }
  return false;
}

async function isAuthorizedZoomParticipant(
  store: FirestoreStore,
  event: QuizEvent,
  actor: AuthenticatedActor
): Promise<boolean> {
  if (isAuthorizedZoomHost(event, actor)) return true;
  if (
    Array.isArray(event.webinarConfig?.speakerIds) &&
    event.webinarConfig.speakerIds.includes(actor.uid)
  ) {
    return true;
  }
  const regSnap = await store.getDoc<RegistrationRecord>(
    `registrations/${event.id}_${actor.uid}`
  );
  return regSnap?.data.status === 'REGISTERED';
}

function resolveStoredMeetingNumber(
  event: QuizEvent,
  privateDoc: EventPrivateRecord | null
): string | null {
  return (
    sanitizeZoomMeetingNumber(privateDoc?.zoomMeetingNumber) ??
    sanitizeZoomMeetingNumber(event.webinarConfig?.externalMeetingId)
  );
}

async function mintMeetingSdkJwt(params: {
  clientId: string;
  clientSecret: string;
  meetingNumber: string;
  role: 0 | 1;
  now: number;
}): Promise<{ signature: string; expiresAt: number }> {
  const iat = Math.floor(params.now / 1000) - 30;
  const exp = iat + DEFAULT_TOKEN_TTL_SECONDS;
  // Current Zoom Meeting SDK JWT payload: `appKey` carries the Meeting SDK Client ID.
  const signature = await signHs256Jwt(
    {
      appKey: params.clientId,
      mn: params.meetingNumber,
      role: params.role,
      iat,
      exp,
      tokenExp: exp,
    },
    params.clientSecret
  );
  return { signature, expiresAt: exp * 1000 };
}

function buildMeetingWebinarPatch(
  event: QuizEvent,
  patch: Partial<NonNullable<QuizEvent['webinarConfig']>>
): Record<string, unknown> {
  const base = event.webinarConfig ?? {
    platform: 'ZOOM' as const,
    date: '',
    startTime: '',
    endTime: '',
    hostIds: [],
    speakerIds: [],
    coordinatorIds: [],
  };
  return stripUndefined({
    ...base,
    ...patch,
  }) as Record<string, unknown>;
}

/**
 * Returns non-sensitive Zoom status for an event.
 * Never exposes meeting passwords, ZAK tokens, host keys, or credentials.
 */
export async function handleGetEventZoomStatus(params: {
  store: FirestoreStore;
  env: WorkerEnv;
  actor: AuthenticatedActor;
  eventId: string;
}): Promise<ZoomEventStatusResponse> {
  const { store, env, actor, eventId } = params;
  assertValidDocId(eventId, 'Event ID');

  const event = await getQuizOrThrow(store, eventId);
  const canHost = isAuthorizedZoomHost(event, actor);
  const joinAuthorized = await isAuthorizedZoomParticipant(store, event, actor);

  const privateSnap = await store.getDoc<EventPrivateRecord>(`event_private/${eventId}`);
  const privateDoc = privateSnap?.data ?? null;
  const meetingNumber = resolveStoredMeetingNumber(event, privateDoc);
  const status: ZoomMeetingLifecycleStatus =
    privateDoc?.zoomMeetingStatus ??
    event.webinarConfig?.zoomMeetingStatus ??
    (meetingNumber ? 'SCHEDULED' : 'NOT_CONFIGURED');

  return {
    eventId,
    sdkConfigured: Boolean(getZoomMeetingSdkCredentials(env)),
    s2sConfigured: Boolean(getZoomS2sCredentials(env)),
    meetingConfigured: Boolean(meetingNumber),
    sdkEnabled: Boolean(event.webinarConfig?.sdkEnabled ?? meetingNumber),
    status,
    ...(joinAuthorized && meetingNumber ? { meetingNumber } : {}),
    hasMeetingPassword: Boolean(privateDoc?.meetingPassword),
    zoomStartedAt: privateDoc?.zoomStartedAt ?? event.webinarConfig?.zoomStartedAt ?? null,
    zoomEndedAt: privateDoc?.zoomEndedAt ?? event.webinarConfig?.zoomEndedAt ?? null,
    canHost,
    joinAuthorized,
    zoomMandatory: Boolean(event.webinarConfig?.zoomMandatory),
    ...(event.webinarConfig?.zoomConfigMode
      ? { zoomConfigMode: event.webinarConfig.zoomConfigMode }
      : {}),
    ...(event.webinarConfig?.zoomHostDisplayName
      ? { zoomHostDisplayName: event.webinarConfig.zoomHostDisplayName }
      : {}),
    ...(joinAuthorized && event.webinarConfig?.zoomParticipantInstructions
      ? { zoomParticipantInstructions: event.webinarConfig.zoomParticipantInstructions }
      : {}),
  };
}

/**
 * Admin / assigned host configures an existing Zoom meeting or creates one via
 * Server-to-Server OAuth. Sensitive meeting fields live strictly in
 * `event_private/{eventId}` (Worker-only Firestore collection).
 */
export async function handleConfigureEventZoom(params: {
  store: FirestoreStore;
  env: WorkerEnv;
  actor: AuthenticatedActor;
  eventId: string;
  body: Record<string, unknown>;
  fetchFn?: typeof fetch;
  now?: number;
}): Promise<ZoomConfigureResponse> {
  const { store, env, actor, eventId, body } = params;
  const now = params.now ?? Date.now();
  assertValidDocId(eventId, 'Event ID');

  enforceZoomRateLimit(`config:${actor.uid}:${eventId}`, LIFECYCLE_MAX_PER_MIN, now);

  const event = await getQuizOrThrow(store, eventId);
  if (!isAuthorizedZoomHost(event, actor)) {
    throw new WorkerHttpError(
      'Only authorized administrators or assigned event hosts can configure Zoom for this event.',
      403
    );
  }

  const action =
    body.action === 'CREATE'
      ? 'CREATE'
      : body.action === 'UPDATE'
        ? 'UPDATE'
        : body.action === 'REMOVE'
          ? 'REMOVE'
          : 'LINK_EXISTING';
  const replaceExisting = body.replaceExisting === true;
  const confirmReplaceLive = body.confirmReplaceLive === true;
  const existingSnap = await store.getDoc<EventPrivateRecord>(`event_private/${eventId}`);
  const existing = existingSnap?.data ?? null;
  const existingMeetingNumber = resolveStoredMeetingNumber(event, existing);
  const existingIsLiveOrStarting =
    existing?.zoomMeetingStatus === 'LIVE' || existing?.zoomMeetingStatus === 'STARTING';

  const metaPatch: Partial<NonNullable<QuizEvent['webinarConfig']>> = {
    ...(typeof body.zoomMandatory === 'boolean' ? { zoomMandatory: body.zoomMandatory } : {}),
    ...(body.zoomConfigMode === 'LINK_EXISTING' ||
    body.zoomConfigMode === 'AUTO_CREATE' ||
    body.zoomConfigMode === 'CONFIGURE_LATER'
      ? { zoomConfigMode: body.zoomConfigMode }
      : {}),
    ...(typeof body.zoomHostDisplayName === 'string'
      ? { zoomHostDisplayName: body.zoomHostDisplayName.trim().slice(0, 120) }
      : {}),
    ...(typeof body.zoomParticipantInstructions === 'string'
      ? { zoomParticipantInstructions: body.zoomParticipantInstructions.trim().slice(0, 600) }
      : {}),
  };

  if (action === 'REMOVE') {
    if (existingIsLiveOrStarting && !confirmReplaceLive) {
      throw new WorkerHttpError(
        'This Zoom session is currently live or starting. Confirm before removing its configuration.',
        409,
        { code: 'ZOOM_LIVE_REPLACE_CONFIRM_REQUIRED' }
      );
    }

    const clearedPrivate: EventPrivateRecord = {
      eventId,
      zoomMeetingStatus: 'NOT_CONFIGURED',
      zoomStartedAt: null,
      zoomEndedAt: existing?.zoomEndedAt ?? null,
      zoomStartLockAt: null,
      zoomCreatedViaApi: false,
      updatedBy: actor.uid,
      updatedAt: now,
    };

    const nextWebinarConfig = buildMeetingWebinarPatch(event, {
      ...metaPatch,
      externalMeetingId: undefined,
      externalProvider: undefined,
      sdkEnabled: false,
      hasProtectedJoinUrl: false,
      zoomMeetingStatus: 'NOT_CONFIGURED',
      zoomConfigMode: 'CONFIGURE_LATER',
    });
    delete nextWebinarConfig.externalMeetingId;
    delete nextWebinarConfig.externalProvider;

    await store.batchWrite([
      {
        type: 'set',
        path: `event_private/${eventId}`,
        data: stripUndefined(clearedPrivate) as unknown as Record<string, unknown>,
      },
      {
        type: 'patch',
        path: `quizzes/${eventId}`,
        data: {
          webinarConfig: nextWebinarConfig,
          updatedAt: now,
        },
      },
      buildAuditLogOp({
        actorId: actor.uid,
        actorName: actor.user.fullName,
        actorRole: actor.role,
        action: 'QUIZ_UPDATED',
        targetType: 'QUIZ',
        targetId: eventId,
        summary: `Removed Zoom meeting configuration from "${event.title}" (registrations and results preserved)`,
        now,
      }),
    ]);

    return {
      configured: false,
      createdViaApi: false,
      hasMeetingPassword: false,
      status: 'NOT_CONFIGURED',
      removed: true,
    };
  }

  if (action === 'UPDATE') {
    if (!existingMeetingNumber) {
      throw new WorkerHttpError('No Zoom meeting is configured for this event yet.', 404);
    }
    const s2sCreds = getZoomS2sCredentials(env);
    if (!s2sCreds) {
      throw new WorkerHttpError(
        'Zoom Server-to-Server OAuth credentials are not configured on the server yet.',
        503,
        { code: 'ZOOM_S2S_NOT_CONFIGURED' }
      );
    }
    const altHosts = Array.isArray(body.alternativeHostEmails)
      ? body.alternativeHostEmails.filter((v): v is string => typeof v === 'string')
      : undefined;
    const nextPassword =
      typeof body.meetingPassword === 'string' && body.meetingPassword.trim()
        ? body.meetingPassword.trim().slice(0, 10)
        : undefined;

    await updateZoomMeeting({
      creds: s2sCreds,
      meetingId: existingMeetingNumber,
      topic: typeof body.topic === 'string' && body.topic.trim() ? body.topic : undefined,
      startTimeIso:
        typeof body.startTimeIso === 'string' && body.startTimeIso.trim()
          ? body.startTimeIso.trim()
          : undefined,
      durationMinutes: typeof body.durationMinutes === 'number' ? body.durationMinutes : undefined,
      password: nextPassword,
      alternativeHostEmails: altHosts,
      fetchFn: params.fetchFn,
      now,
    });

    const nextPrivate: EventPrivateRecord = {
      ...(existing ?? { eventId, updatedAt: now }),
      eventId,
      zoomMeetingNumber: existingMeetingNumber,
      ...(nextPassword ? { meetingPassword: nextPassword } : {}),
      ...(altHosts ? { zoomAlternativeHostEmails: altHosts } : {}),
      updatedBy: actor.uid,
      updatedAt: now,
    };

    await store.batchWrite([
      {
        type: 'set',
        path: `event_private/${eventId}`,
        data: stripUndefined(nextPrivate) as unknown as Record<string, unknown>,
      },
      buildAuditLogOp({
        actorId: actor.uid,
        actorName: actor.user.fullName,
        actorRole: actor.role,
        action: 'QUIZ_UPDATED',
        targetType: 'QUIZ',
        targetId: eventId,
        summary: `Updated Zoom meeting settings for "${event.title}"`,
        now,
      }),
    ]);

    return {
      configured: true,
      createdViaApi: Boolean(nextPrivate.zoomCreatedViaApi),
      meetingNumber: existingMeetingNumber,
      hasMeetingPassword: Boolean(nextPrivate.meetingPassword),
      status: nextPrivate.zoomMeetingStatus ?? 'SCHEDULED',
    };
  }

  if (action === 'CREATE') {
    if (existingMeetingNumber && !replaceExisting) {
      return {
        configured: true,
        createdViaApi: Boolean(existing?.zoomCreatedViaApi),
        meetingNumber: existingMeetingNumber,
        hasMeetingPassword: Boolean(existing?.meetingPassword),
        status: existing?.zoomMeetingStatus ?? 'SCHEDULED',
      };
    }
    if (existingMeetingNumber && existingIsLiveOrStarting && !confirmReplaceLive) {
      throw new WorkerHttpError(
        'This Zoom session is currently live or starting. Confirm before replacing its meeting.',
        409,
        { code: 'ZOOM_LIVE_REPLACE_CONFIRM_REQUIRED' }
      );
    }

    const s2sCreds = getZoomS2sCredentials(env);
    if (!s2sCreds) {
      throw new WorkerHttpError(
        'Zoom Server-to-Server OAuth credentials are not configured on the server yet.',
        503,
        { code: 'ZOOM_S2S_NOT_CONFIGURED' }
      );
    }

    const rawHostUserId =
      typeof body.hostUserId === 'string' && body.hostUserId.trim()
        ? body.hostUserId.trim().slice(0, 120)
        : existing?.zoomHostUserId?.trim() || s2sCreds.defaultHostUserId || '';
    const hostUserId = rawHostUserId.toLowerCase() === 'me' ? '' : rawHostUserId;
    if (!hostUserId) {
      throw new WorkerHttpError(
        'A licensed Zoom host user ID or email is required to auto-create a meeting. Set ZOOM_DEFAULT_HOST_USER_ID (do not use "me").',
        503,
        { code: 'ZOOM_HOST_USER_REQUIRED' },
        'ZOOM_HOST_USER_REQUIRED'
      );
    }

    const altHosts = Array.isArray(body.alternativeHostEmails)
      ? body.alternativeHostEmails.filter((v): v is string => typeof v === 'string')
      : existing?.zoomAlternativeHostEmails ?? [];

    const created = await createZoomMeeting({
      creds: s2sCreds,
      hostUserId,
      topic: typeof body.topic === 'string' && body.topic.trim() ? body.topic : event.title,
      startTimeIso:
        typeof body.startTimeIso === 'string' && body.startTimeIso.trim()
          ? body.startTimeIso.trim()
          : undefined,
      durationMinutes:
        typeof body.durationMinutes === 'number'
          ? body.durationMinutes
          : event.durationMinutes || 60,
      password:
        typeof body.password === 'string' && body.password.trim()
          ? body.password.trim()
          : undefined,
      alternativeHostEmails: altHosts,
      fetchFn: params.fetchFn,
      now,
    });

    const nextPrivate: EventPrivateRecord = {
      ...(existing ?? { eventId, updatedAt: now }),
      eventId,
      zoomMeetingNumber: created.id,
      zoomWebinarUuid: created.uuid,
      joinUrl: created.joinUrl ?? existing?.joinUrl,
      meetingPassword: created.password ?? existing?.meetingPassword,
      zoomHostUserId: created.hostId ?? hostUserId,
      zoomAlternativeHostEmails: altHosts,
      zoomMeetingStatus: 'SCHEDULED',
      zoomCreatedViaApi: true,
      updatedBy: actor.uid,
      updatedAt: now,
    };

    await store.batchWrite([
      {
        type: 'set',
        path: `event_private/${eventId}`,
        data: stripUndefined(nextPrivate) as unknown as Record<string, unknown>,
      },
      {
        type: 'patch',
        path: `quizzes/${eventId}`,
        data: {
          webinarConfig: buildMeetingWebinarPatch(event, {
            ...metaPatch,
            platform: 'ZOOM',
            externalMeetingId: created.id,
            externalProvider: 'ZOOM_MEETING_SDK',
            sdkEnabled: true,
            hasProtectedJoinUrl: Boolean(nextPrivate.joinUrl),
            zoomMeetingStatus: 'SCHEDULED',
            zoomConfigMode: 'AUTO_CREATE',
          }),
          updatedAt: now,
        },
      },
      buildAuditLogOp({
        actorId: actor.uid,
        actorName: actor.user.fullName,
        actorRole: actor.role,
        action: 'QUIZ_UPDATED',
        targetType: 'QUIZ',
        targetId: eventId,
        summary: `Created Zoom meeting for "${event.title}" via Server-to-Server OAuth`,
        now,
      }),
    ]);

    return {
      configured: true,
      createdViaApi: true,
      meetingNumber: created.id,
      hasMeetingPassword: Boolean(nextPrivate.meetingPassword),
      status: 'SCHEDULED',
    };
  }

  // LINK_EXISTING flow — accept valid Zoom URL and/or explicit meeting number
  const rawJoinUrl = typeof body.joinUrl === 'string' ? body.joinUrl.trim() : '';
  let parsedZoomUrl: ReturnType<typeof parseZoomMeetingUrl> | null = null;
  if (rawJoinUrl) {
    parsedZoomUrl = parseZoomMeetingUrl(rawJoinUrl);
    if (!parsedZoomUrl.isValid) {
      throw new WorkerHttpError(parsedZoomUrl.error ?? 'Invalid Zoom meeting URL.', 400);
    }
  }

  const meetingNumber =
    sanitizeZoomMeetingNumber(body.meetingNumber) ?? parsedZoomUrl?.meetingNumber ?? null;
  if (!meetingNumber) {
    throw new WorkerHttpError('A valid Zoom meeting URL or 9–12 digit meeting number is required.', 400);
  }

  if (
    existingMeetingNumber &&
    existingMeetingNumber !== meetingNumber &&
    existingIsLiveOrStarting &&
    !confirmReplaceLive
  ) {
    throw new WorkerHttpError(
      'This Zoom session is currently live or starting. Confirm before replacing its meeting link.',
      409,
      { code: 'ZOOM_LIVE_REPLACE_CONFIRM_REQUIRED' }
    );
  }

  const nextPassword =
    typeof body.meetingPassword === 'string' && body.meetingPassword.trim()
      ? body.meetingPassword.trim().slice(0, 32)
      : parsedZoomUrl?.passcode ??
        (existingMeetingNumber === meetingNumber ? existing?.meetingPassword : undefined);

  const nextJoinUrl =
    parsedZoomUrl?.canonicalUrl ?? sanitizeSafeHttpsUrl(body.joinUrl) ?? existing?.joinUrl;
  const hostUserId =
    typeof body.hostUserId === 'string' && body.hostUserId.trim()
      ? body.hostUserId.trim().slice(0, 120)
      : existing?.zoomHostUserId;

  const nextPrivate: EventPrivateRecord = {
    ...(existing ?? { eventId, updatedAt: now }),
    eventId,
    zoomMeetingNumber: meetingNumber,
    meetingPassword: nextPassword,
    joinUrl: nextJoinUrl,
    zoomHostUserId: hostUserId,
    zoomMeetingStatus:
      existing?.zoomMeetingStatus === 'LIVE' && existingMeetingNumber === meetingNumber
        ? 'LIVE'
        : 'SCHEDULED',
    zoomCreatedViaApi:
      existingMeetingNumber === meetingNumber ? Boolean(existing?.zoomCreatedViaApi) : false,
    updatedBy: actor.uid,
    updatedAt: now,
  };

  await store.batchWrite([
    {
      type: 'set',
      path: `event_private/${eventId}`,
      data: stripUndefined(nextPrivate) as unknown as Record<string, unknown>,
    },
    {
      type: 'patch',
      path: `quizzes/${eventId}`,
      data: {
        webinarConfig: buildMeetingWebinarPatch(event, {
          ...metaPatch,
          platform: 'ZOOM',
          externalMeetingId: meetingNumber,
          externalProvider: 'ZOOM_MEETING_SDK',
          sdkEnabled: true,
          hasProtectedJoinUrl: Boolean(nextPrivate.joinUrl),
          zoomMeetingStatus: nextPrivate.zoomMeetingStatus,
          zoomConfigMode: 'LINK_EXISTING',
        }),
        updatedAt: now,
      },
    },
    buildAuditLogOp({
      actorId: actor.uid,
      actorName: actor.user.fullName,
      actorRole: actor.role,
      action: 'QUIZ_UPDATED',
      targetType: 'QUIZ',
      targetId: eventId,
      summary: `Linked existing Zoom meeting to "${event.title}"`,
      now,
    }),
  ]);

  return {
    configured: true,
    createdViaApi: Boolean(nextPrivate.zoomCreatedViaApi),
    meetingNumber,
    hasMeetingPassword: Boolean(nextPrivate.meetingPassword),
    status: nextPrivate.zoomMeetingStatus ?? 'SCHEDULED',
  };
}

/**
 * Authorized Quiz Master / Host / Admin starts the event's Zoom webinar/live
 * stream. Prevents duplicate creation & concurrent start races with a
 * transactional lock on `event_private/{eventId}`, returns host role=1 JWT
 * plus short-lived ZAK token when S2S OAuth is configured.
 */
export async function handleStartEventZoomSession(params: {
  store: FirestoreStore;
  env: WorkerEnv;
  actor: AuthenticatedActor;
  eventId: string;
  body: Record<string, unknown>;
  fetchFn?: typeof fetch;
  now?: number;
}): Promise<ZoomHostStartResponse> {
  const { store, env, actor, eventId, body } = params;
  const now = params.now ?? Date.now();
  assertValidDocId(eventId, 'Event ID');

  enforceZoomRateLimit(`start:${actor.uid}:${eventId}`, LIFECYCLE_MAX_PER_MIN, now);

  const event = await getQuizOrThrow(store, eventId);
  if (!isAuthorizedZoomHost(event, actor)) {
    throw new WorkerHttpError(
      'Only an assigned coordinator, event host, or authorized administrator can start this Zoom session.',
      403
    );
  }
  if (event.status === 'COMPLETED' || event.status === 'ARCHIVED') {
    throw new WorkerHttpError(
      'Zoom sessions cannot be started for completed or archived events.',
      409
    );
  }

  const sdkCreds = getZoomMeetingSdkCredentials(env);
  if (!sdkCreds) {
    throw new WorkerHttpError(
      'Zoom Meeting SDK credentials are not configured on the server yet.',
      503,
      { code: 'ZOOM_MEETING_SDK_NOT_CONFIGURED' }
    );
  }

  const s2sCreds = getZoomS2sCredentials(env);
  const idempotencyKey =
    typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
      ? body.idempotencyKey.trim().slice(0, 120)
      : undefined;

  // Acquire transactional start lock to prevent duplicate meeting creation / repeated starts
  const lockOutcome = await store.runTransaction(async (tx) => {
    const snap = await tx.getDoc<EventPrivateRecord>(`event_private/${eventId}`);
    const current = snap?.data ?? null;
    const storedNumber = resolveStoredMeetingNumber(event, current);

    const isSameLiveIdempotency =
      Boolean(idempotencyKey) &&
      current?.zoomMeetingStatus === 'LIVE' &&
      current.zoomLastActionKey === idempotencyKey &&
      Boolean(storedNumber);

    if (current?.zoomMeetingStatus === 'LIVE' && storedNumber) {
      return {
        mode: 'ALREADY_LIVE' as const,
        privateDoc: current,
        meetingNumber: storedNumber,
        idempotentHit: isSameLiveIdempotency,
      };
    }

    if (
      current?.zoomStartLockAt &&
      now - current.zoomStartLockAt < START_LOCK_TTL_MS &&
      (!idempotencyKey || current.zoomLastActionKey !== idempotencyKey)
    ) {
      throw new WorkerHttpError(
        'A Zoom start request is already in progress for this event. Please wait a few seconds.',
        409,
        { code: 'ZOOM_START_IN_PROGRESS' }
      );
    }

    const lockedDoc: EventPrivateRecord = {
      ...(current ?? { eventId, updatedAt: now }),
      eventId,
      zoomMeetingStatus: 'STARTING',
      zoomStartLockAt: now,
      zoomLastActionKey: idempotencyKey ?? null,
      updatedBy: actor.uid,
      updatedAt: now,
    };

    tx.set(
      `event_private/${eventId}`,
      stripUndefined(lockedDoc) as unknown as Record<string, unknown>,
      snap?.updateTime ? { updateTime: snap.updateTime } : undefined
    );

    return {
      mode: 'LOCKED' as const,
      privateDoc: lockedDoc,
      meetingNumber: storedNumber,
      idempotentHit: false,
    };
  });

  let meetingNumber = lockOutcome.meetingNumber;
  let privateDoc = lockOutcome.privateDoc;
  let meetingPassword = privateDoc.meetingPassword;
  const rawStoredHostId = privateDoc.zoomHostUserId?.trim() || '';
  let hostUserId =
    (rawStoredHostId.toLowerCase() !== 'me' ? rawStoredHostId : '') ||
    s2sCreds?.defaultHostUserId ||
    '';
  let hostAuthNotice: string | undefined;

  try {
    if (lockOutcome.mode === 'LOCKED') {
      if (!meetingNumber) {
        if (event.webinarConfig?.zoomMandatory === true) {
          throw new WorkerHttpError(
            'Zoom is marked as mandatory for this event. Configure a valid Zoom meeting before starting the live session.',
            409,
            { code: 'ZOOM_MANDATORY_NOT_CONFIGURED' }
          );
        }
        if (!s2sCreds) {
          throw new WorkerHttpError(
            'No Zoom meeting is linked to this event and Server-to-Server OAuth is not configured.',
            503,
            { code: 'ZOOM_S2S_NOT_CONFIGURED' }
          );
        }
        if (!hostUserId) {
          throw new WorkerHttpError(
            'A licensed Zoom host user ID or email is required to auto-create a meeting. Set ZOOM_DEFAULT_HOST_USER_ID (do not use "me").',
            503,
            { code: 'ZOOM_HOST_USER_REQUIRED' },
            'ZOOM_HOST_USER_REQUIRED'
          );
        }
        const created = await createZoomMeeting({
          creds: s2sCreds,
          hostUserId,
          topic: event.title,
          durationMinutes: event.durationMinutes || 60,
          alternativeHostEmails: privateDoc.zoomAlternativeHostEmails,
          fetchFn: params.fetchFn,
          now,
        });
        meetingNumber = created.id;
        meetingPassword = created.password ?? meetingPassword;
        hostUserId = created.hostId ?? hostUserId;
        privateDoc = {
          ...privateDoc,
          zoomMeetingNumber: created.id,
          zoomWebinarUuid: created.uuid,
          joinUrl: created.joinUrl ?? privateDoc.joinUrl,
          meetingPassword,
          zoomHostUserId: hostUserId,
          zoomCreatedViaApi: true,
        };
      } else if (s2sCreds) {
        // Retrieve existing meeting to verify it still exists & keep host metadata fresh
        const existingMeeting = await getZoomMeeting({
          creds: s2sCreds,
          meetingId: meetingNumber,
          fetchFn: params.fetchFn,
          now,
        });
        meetingPassword = existingMeeting.password ?? meetingPassword;
        // Persist only Zoom's authoritative host_id; do not store the S2S default
        // (or the unsupported `me` alias) as if it were the meeting owner.
        hostUserId = existingMeeting.hostId ?? privateDoc.zoomHostUserId ?? '';
        privateDoc = {
          ...privateDoc,
          zoomWebinarUuid: existingMeeting.uuid ?? privateDoc.zoomWebinarUuid,
          joinUrl: existingMeeting.joinUrl ?? privateDoc.joinUrl,
          meetingPassword,
          ...(existingMeeting.hostId ? { zoomHostUserId: existingMeeting.hostId } : {}),
        };
      }

      const finalPrivate: EventPrivateRecord = {
        ...privateDoc,
        eventId,
        zoomMeetingNumber: meetingNumber,
        zoomMeetingStatus: 'LIVE',
        zoomStartedAt: now,
        zoomEndedAt: null,
        zoomStartedBy: actor.uid,
        zoomStartLockAt: null,
        updatedBy: actor.uid,
        updatedAt: now,
      };

      await store.batchWrite([
        {
          type: 'set',
          path: `event_private/${eventId}`,
          data: stripUndefined(finalPrivate) as unknown as Record<string, unknown>,
        },
        {
          type: 'patch',
          path: `quizzes/${eventId}`,
          data: {
            webinarConfig: buildMeetingWebinarPatch(event, {
              externalMeetingId: meetingNumber,
              externalProvider: 'ZOOM_MEETING_SDK',
              sdkEnabled: true,
              hasProtectedJoinUrl: Boolean(finalPrivate.joinUrl),
              zoomMeetingStatus: 'LIVE',
              zoomStartedAt: now,
              zoomEndedAt: null,
              zoomStartedBy: actor.uid,
            }),
            updatedAt: now,
          },
        },
        buildAuditLogOp({
          actorId: actor.uid,
          actorName: actor.user.fullName,
          actorRole: actor.role,
          action: 'QUIZ_UPDATED',
          targetType: 'QUIZ',
          targetId: eventId,
          summary: `Started Zoom session for "${event.title}"`,
          now,
        }),
      ]);
      privateDoc = finalPrivate;
    }
  } catch (err) {
    // Release lock so host can retry cleanly after transient Zoom failure
    if (lockOutcome.mode === 'LOCKED') {
      await store
        .patchDoc(`event_private/${eventId}`, {
          zoomStartLockAt: null,
          zoomMeetingStatus: lockOutcome.meetingNumber ? 'SCHEDULED' : 'NOT_CONFIGURED',
          updatedAt: now,
        })
        .catch(() => {});
    }
    throw err;
  }

  // A previously-live LINK_EXISTING session may predate persisted host metadata.
  // Resolve the real Zoom host from the meeting itself instead of guessing from a
  // default user (or passing the unsupported S2S `me` alias) when metadata is absent.
  let hostIdentityErrorCode: string | undefined;
  const persistedHostId = privateDoc.zoomHostUserId?.trim() || '';
  const needsHostLookup = !persistedHostId || persistedHostId.toLowerCase() === 'me';
  if (s2sCreds && meetingNumber && needsHostLookup) {
    try {
      const linkedMeeting = await getZoomMeeting({
        creds: s2sCreds,
        meetingId: meetingNumber,
        fetchFn: params.fetchFn,
        now,
      });
      if (!linkedMeeting.hostId || linkedMeeting.hostId.toLowerCase() === 'me') {
        hostIdentityErrorCode = 'ZOOM_HOST_ID_UNRESOLVED';
        hostAuthNotice =
          'Zoom returned the meeting details without a valid host user ID. Verify the meeting is owned by the Zoom account connected to this Server-to-Server OAuth app.';
      } else {
        hostUserId = linkedMeeting.hostId;
        privateDoc = { ...privateDoc, zoomHostUserId: hostUserId };
        await store.patchDoc(`event_private/${eventId}`, {
          zoomHostUserId: hostUserId,
          updatedAt: now,
        });
      }
    } catch {
      hostIdentityErrorCode = 'ZOOM_HOST_ID_LOOKUP_FAILED';
      hostAuthNotice =
        'The Worker could not retrieve the Zoom meeting host ID. Verify meeting:read:admin permission and that the meeting belongs to the connected Zoom account.';
    }
  }

  let zak: string | undefined;
  let hostAuthorized = false;
  let hostAuthErrorCode: string | undefined = hostIdentityErrorCode;
  if (s2sCreds && !hostIdentityErrorCode) {
    try {
      zak = await getZoomHostZakToken({
        creds: s2sCreds,
        hostUserId,
        fetchFn: params.fetchFn,
        now,
      });
      hostAuthorized = Boolean(zak);
    } catch (err) {
      hostAuthorized = false;
      const errCode =
        err instanceof WorkerHttpError
          ? err.code ??
            (err.details && typeof err.details === 'object' && 'code' in err.details
              ? String((err.details as { code?: unknown }).code ?? '')
              : '')
          : '';
      if (errCode === 'ZOOM_HOST_ID_UNRESOLVED') {
        hostAuthErrorCode = 'ZOOM_HOST_ID_UNRESOLVED';
        hostAuthNotice =
          'Zoom host user ID is unresolved (Server-to-Server OAuth cannot use "me"). Set ZOOM_DEFAULT_HOST_USER_ID or re-link the meeting to resolve its host.';
      } else if (errCode === 'ZOOM_ZAK_SCOPE_MISSING') {
        hostAuthErrorCode = 'ZOOM_ZAK_SCOPE_MISSING';
        hostAuthNotice =
          'Host ZAK token was rejected (HTTP 403). Add the user:read:token:admin scope (Get a user token) to the Zoom Server-to-Server OAuth app so the Coordinator can start meetings as authorized host.';
      } else if (errCode === 'ZOOM_HOST_USER_NOT_FOUND') {
        hostAuthErrorCode = 'ZOOM_HOST_USER_NOT_FOUND';
        hostAuthNotice =
          'Configured Zoom host user was not found (HTTP 404). Verify ZOOM_DEFAULT_HOST_USER_ID in the Cloudflare Worker configuration.';
      } else if (errCode === 'ZOOM_OAUTH_FAILED') {
        hostAuthErrorCode = 'ZOOM_OAUTH_FAILED';
        hostAuthNotice =
          'Zoom Server-to-Server OAuth authorization failed while retrieving the host ZAK token. Verify Worker S2S credentials and app activation.';
      } else if (errCode === 'ZOOM_ZAK_MISSING') {
        hostAuthErrorCode = 'ZOOM_ZAK_MISSING';
        hostAuthNotice =
          'Zoom returned an empty host ZAK token. Host privileges were not verified — verify user:read:token:admin and the assigned Zoom host account.';
      } else {
        const upstream =
          err instanceof WorkerHttpError && err.details && typeof err.details === 'object'
            ? (err.details as { upstreamStatus?: number; upstreamCode?: number })
            : {};
        hostAuthErrorCode = errCode || 'ZOOM_ZAK_FETCH_FAILED';
        const diagnostic = [
          upstream.upstreamStatus !== undefined ? `HTTP ${upstream.upstreamStatus}` : '',
          upstream.upstreamCode !== undefined ? `Zoom code ${upstream.upstreamCode}` : '',
        ].filter(Boolean).join(', ');
        hostAuthNotice =
          `Zoom host ZAK request failed${diagnostic ? ` (${diagnostic})` : ''}. Verify the host user and the user:read:token:admin permission for the Get a user token endpoint.`;
      }
    }
  } else if (!s2sCreds) {
    hostAuthErrorCode = 'ZOOM_S2S_NOT_CONFIGURED';
    hostAuthNotice =
      'Server-to-Server OAuth is not configured, so no ZAK host token was issued. Starting an internal meeting as host or alternative host requires ZAK authorization.';
  }

  const { signature, expiresAt } = await mintMeetingSdkJwt({
    clientId: sdkCreds.clientId,
    clientSecret: sdkCreds.clientSecret,
    meetingNumber: meetingNumber!,
    role: 1,
    now,
  });

  return {
    alreadyLive: lockOutcome.mode === 'ALREADY_LIVE',
    meetingNumber: meetingNumber!,
    ...(meetingPassword ? { password: meetingPassword } : {}),
    signature,
    clientId: sdkCreds.clientId,
    role: 1,
    expiresAt,
    ...(zak ? { zak } : {}),
    hostAuthorized,
    ...(hostAuthErrorCode ? { hostAuthErrorCode } : {}),
    ...(hostAuthNotice ? { hostAuthNotice } : {}),
    status: 'LIVE',
    zoomStartedAt: privateDoc.zoomStartedAt ?? now,
  };
}

/**
 * Ends the event's Zoom meeting independently of the quiz.
 * STRICT INVARIANT: Never touches quiz status, live_sessions, timers, or scores.
 */
export async function handleEndEventZoomSession(params: {
  store: FirestoreStore;
  env: WorkerEnv;
  actor: AuthenticatedActor;
  eventId: string;
  fetchFn?: typeof fetch;
  now?: number;
}): Promise<ZoomEndResponse> {
  const { store, env, actor, eventId } = params;
  const now = params.now ?? Date.now();
  assertValidDocId(eventId, 'Event ID');

  enforceZoomRateLimit(`end:${actor.uid}:${eventId}`, LIFECYCLE_MAX_PER_MIN, now);

  const event = await getQuizOrThrow(store, eventId);
  if (!isAuthorizedZoomHost(event, actor)) {
    throw new WorkerHttpError(
      'Only an assigned coordinator, event host, or authorized administrator can end this Zoom session.',
      403
    );
  }

  const privateSnap = await store.getDoc<EventPrivateRecord>(`event_private/${eventId}`);
  const privateDoc = privateSnap?.data ?? null;
  const meetingNumber = resolveStoredMeetingNumber(event, privateDoc);
  const s2sCreds = getZoomS2sCredentials(env);

  if (meetingNumber && s2sCreds) {
    try {
      await endZoomMeeting({
        creds: s2sCreds,
        meetingId: meetingNumber,
        fetchFn: params.fetchFn,
        now,
      });
    } catch (err) {
      // Ignore already-ended / missing meeting errors so portal state still cleans up safely.
      if (!(err instanceof WorkerHttpError && (err.status === 404 || err.status === 400))) {
        throw err;
      }
    }
  }

  const nextPrivate: EventPrivateRecord = {
    ...(privateDoc ?? { eventId, updatedAt: now }),
    eventId,
    zoomMeetingStatus: 'ENDED',
    zoomEndedAt: now,
    zoomStartLockAt: null,
    updatedBy: actor.uid,
    updatedAt: now,
  };

  await store.batchWrite([
    {
      type: 'set',
      path: `event_private/${eventId}`,
      data: stripUndefined(nextPrivate) as unknown as Record<string, unknown>,
    },
    {
      type: 'patch',
      path: `quizzes/${eventId}`,
      data: {
        // Strictly update only webinarConfig metadata — never touch quiz.status!
        webinarConfig: buildMeetingWebinarPatch(event, {
          zoomMeetingStatus: 'ENDED',
          zoomEndedAt: now,
        }),
        updatedAt: now,
      },
    },
    buildAuditLogOp({
      actorId: actor.uid,
      actorName: actor.user.fullName,
      actorRole: actor.role,
      action: 'QUIZ_UPDATED',
      targetType: 'QUIZ',
      targetId: eventId,
      summary: `Ended Zoom session for "${event.title}" (quiz state unchanged)`,
      now,
    }),
  ]);

  return {
    ended: true,
    status: 'ENDED',
    quizUnchanged: true,
    zoomEndedAt: now,
  };
}

/**
 * Generates a short-lived server-signed Zoom SDK JWT for joining an event.
 * - Uses current Meeting SDK Client ID / Client Secret (`appKey`).
 * - Validates meeting number against the event's protected record when linked.
 * - Strictly caps participants to role=0 and NEVER returns host ZAK tokens.
 */
export async function handleCreateZoomSignature(params: {
  store: FirestoreStore;
  env: WorkerEnv;
  actor: AuthenticatedActor;
  quizId: string;
  body: Record<string, unknown>;
  fetchFn?: typeof fetch;
  now?: number;
}): Promise<ZoomSignatureResponse> {
  const { store, env, actor, quizId, body } = params;
  const now = params.now ?? Date.now();
  assertValidDocId(quizId, 'Quiz ID');

  enforceZoomRateLimit(`sig:${actor.uid}:${quizId}`, SIGNATURE_MAX_PER_MIN, now);

  const quiz = await getQuizOrThrow(store, quizId);
  const isHost = isAuthorizedZoomHost(quiz, actor);

  if (!isHost) {
    const allowedParticipant = await isAuthorizedZoomParticipant(store, quiz, actor);
    if (!allowedParticipant) {
      throw new WorkerHttpError(
        'Only registered participants or assigned quiz hosts can join the live video session.',
        403
      );
    }
  }

  // Strictly cap participant role to attendee (0). Only authorized hosts may request role=1.
  const requestedRole = body.role === 1 ? 1 : 0;
  const role: 0 | 1 = isHost && requestedRole === 1 ? 1 : 0;

  const requestedMode: ZoomSignatureMode =
    body.mode === 'MEETING_SDK' ? 'MEETING_SDK' : 'VIDEO_SDK';

  if (requestedMode === 'VIDEO_SDK') {
    const sdkKey = typeof env.ZOOM_VIDEO_SDK_KEY === 'string' ? env.ZOOM_VIDEO_SDK_KEY.trim() : '';
    const sdkSecret =
      typeof env.ZOOM_VIDEO_SDK_SECRET === 'string' ? env.ZOOM_VIDEO_SDK_SECRET.trim() : '';
    if (!sdkKey || !sdkSecret) {
      throw new WorkerHttpError(
        'Zoom Video SDK is not configured on the server yet. Contact the administrator.',
        503,
        { code: 'ZOOM_NOT_CONFIGURED', mode: 'VIDEO_SDK' }
      );
    }

    const topic = sanitizeZoomTopic(body.topic ?? `ima_msn_live_${quizId}`);
    if (!topic) {
      throw new WorkerHttpError('Invalid Zoom session topic.', 400);
    }

    const iat = Math.floor(now / 1000) - 30;
    const exp = iat + DEFAULT_TOKEN_TTL_SECONDS;
    const signature = await signHs256Jwt(
      {
        app_key: sdkKey,
        tpc: topic,
        role_type: role,
        user_identity: actor.user.participantId || actor.uid,
        version: 1,
        iat,
        exp,
      },
      sdkSecret
    );

    return {
      configured: true,
      mode: 'VIDEO_SDK',
      signature,
      role,
      expiresAt: exp * 1000,
    };
  }

  // Current Zoom Meeting SDK Client ID / Client Secret signature path
  const sdkCreds = getZoomMeetingSdkCredentials(env);
  if (!sdkCreds) {
    throw new WorkerHttpError(
      'Zoom Meeting SDK is not configured on the server yet. Contact the administrator.',
      503,
      { code: 'ZOOM_NOT_CONFIGURED', mode: 'MEETING_SDK' }
    );
  }

  const privateSnap = await store.getDoc<EventPrivateRecord>(`event_private/${quizId}`);
  const privateDoc = privateSnap?.data ?? null;
  const storedMeetingNumber = resolveStoredMeetingNumber(quiz, privateDoc);
  const requestedMeetingNumber =
    body.meetingNumber !== undefined ? sanitizeZoomMeetingNumber(body.meetingNumber) : null;

  if (body.meetingNumber !== undefined && !requestedMeetingNumber) {
    throw new WorkerHttpError('A valid 9–12 digit Zoom meeting number is required.', 400);
  }

  // Prevent cross-event or arbitrary meeting number hijacking when an event meeting is bound.
  if (storedMeetingNumber && requestedMeetingNumber && requestedMeetingNumber !== storedMeetingNumber) {
    throw new WorkerHttpError(
      'Requested meeting number does not match the Zoom meeting configured for this event.',
      403,
      { code: 'ZOOM_MEETING_MISMATCH' }
    );
  }

  const meetingNumber = storedMeetingNumber ?? requestedMeetingNumber;
  if (!meetingNumber) {
    throw new WorkerHttpError('A valid 9–12 digit Zoom meeting number is required.', 400);
  }

  const { signature, expiresAt } = await mintMeetingSdkJwt({
    clientId: sdkCreds.clientId,
    clientSecret: sdkCreds.clientSecret,
    meetingNumber,
    role,
    now,
  });

  // Never issue ZAK tokens to attendees or when not explicitly requested by an authorized host.
  let zak: string | undefined;
  let hostAuthorized: boolean | undefined;
  let hostAuthErrorCode: string | undefined;
  let hostAuthNotice: string | undefined;
  if (role === 1 && isHost && body.includeZak === true) {
    const s2sCreds = getZoomS2sCredentials(env);
    if (s2sCreds) {
      const rawStoredHost = privateDoc?.zoomHostUserId?.trim() || '';
      let hostUserId = rawStoredHost.toLowerCase() === 'me' ? '' : rawStoredHost;
      if (!hostUserId && meetingNumber) {
        try {
          const linkedMeeting = await getZoomMeeting({
            creds: s2sCreds,
            meetingId: meetingNumber,
            fetchFn: params.fetchFn,
            now,
          });
          if (!linkedMeeting.hostId || linkedMeeting.hostId.toLowerCase() === 'me') {
            hostAuthorized = false;
            hostAuthErrorCode = 'ZOOM_HOST_ID_UNRESOLVED';
            hostAuthNotice =
              'Zoom returned the meeting details without a valid host user ID. Verify the meeting is owned by the Zoom account connected to this Server-to-Server OAuth app.';
          } else {
            hostUserId = linkedMeeting.hostId;
            if (privateDoc) {
              await store
                .patchDoc(`event_private/${quizId}`, {
                  zoomHostUserId: hostUserId,
                  updatedAt: now,
                })
                .catch(() => {});
            }
          }
        } catch {
          hostAuthorized = false;
          hostAuthErrorCode = 'ZOOM_HOST_ID_LOOKUP_FAILED';
          hostAuthNotice =
            'The Worker could not retrieve the Zoom meeting host ID. Verify meeting:read:admin permission and that the meeting belongs to the connected Zoom account.';
        }
      } else if (!hostUserId) {
        hostAuthorized = false;
        hostAuthErrorCode = 'ZOOM_HOST_ID_UNRESOLVED';
        hostAuthNotice =
          'No Zoom host user ID is linked to this meeting yet. Re-save or start the meeting from the host console to resolve its host.';
      }

      if (!hostAuthErrorCode && hostUserId) {
        try {
          zak = await getZoomHostZakToken({
            creds: s2sCreds,
            hostUserId,
            fetchFn: params.fetchFn,
            now,
          });
          hostAuthorized = Boolean(zak);
        } catch (err) {
          hostAuthorized = false;
          const errCode =
            err instanceof WorkerHttpError
              ? err.code ??
                (err.details && typeof err.details === 'object' && 'code' in err.details
                  ? String((err.details as { code?: unknown }).code ?? '')
                  : '')
              : '';
          if (errCode === 'ZOOM_HOST_ID_UNRESOLVED') {
            hostAuthErrorCode = 'ZOOM_HOST_ID_UNRESOLVED';
            hostAuthNotice =
              'Zoom host user ID is unresolved (Server-to-Server OAuth cannot use "me"). Set ZOOM_DEFAULT_HOST_USER_ID or re-link the meeting to resolve its host.';
          } else if (errCode === 'ZOOM_ZAK_SCOPE_MISSING') {
            hostAuthErrorCode = 'ZOOM_ZAK_SCOPE_MISSING';
            hostAuthNotice =
              'Host ZAK token was rejected (HTTP 403). Add the user:read:token:admin scope (Get a user token) to the Zoom Server-to-Server OAuth app.';
          } else if (errCode === 'ZOOM_HOST_USER_NOT_FOUND') {
            hostAuthErrorCode = 'ZOOM_HOST_USER_NOT_FOUND';
            hostAuthNotice =
              'Configured Zoom host user was not found (HTTP 404). Verify ZOOM_DEFAULT_HOST_USER_ID.';
          } else if (errCode === 'ZOOM_OAUTH_FAILED') {
            hostAuthErrorCode = 'ZOOM_OAUTH_FAILED';
            hostAuthNotice =
              'Zoom Server-to-Server OAuth authorization failed while retrieving the host ZAK token. Verify Worker S2S credentials and app activation.';
          } else if (errCode === 'ZOOM_ZAK_MISSING') {
            hostAuthErrorCode = 'ZOOM_ZAK_MISSING';
            hostAuthNotice =
              'Zoom returned an empty host ZAK token. Host privileges were not verified — verify user:read:token:admin and the assigned Zoom host account.';
          } else {
            const upstream =
              err instanceof WorkerHttpError && err.details && typeof err.details === 'object'
                ? (err.details as { upstreamStatus?: number; upstreamCode?: number })
                : {};
            hostAuthErrorCode = errCode || 'ZOOM_ZAK_FETCH_FAILED';
            const diagnostic = [
              upstream.upstreamStatus !== undefined ? `HTTP ${upstream.upstreamStatus}` : '',
              upstream.upstreamCode !== undefined ? `Zoom code ${upstream.upstreamCode}` : '',
            ].filter(Boolean).join(', ');
            hostAuthNotice =
              `Zoom host ZAK request failed${diagnostic ? ` (${diagnostic})` : ''}. Verify the host user and the user:read:token:admin permission for the Get a user token endpoint.`;
          }
        }
      }
    } else {
      hostAuthorized = false;
      hostAuthErrorCode = 'ZOOM_S2S_NOT_CONFIGURED';
      hostAuthNotice =
        'Server-to-Server OAuth is not configured, so no ZAK host token was issued.';
    }
  }

  return {
    configured: true,
    mode: 'MEETING_SDK',
    signature,
    clientId: sdkCreds.clientId,
    meetingNumber,
    ...(privateDoc?.meetingPassword ? { password: privateDoc.meetingPassword } : {}),
    role,
    expiresAt,
    ...(zak ? { zak } : {}),
    ...(hostAuthorized !== undefined ? { hostAuthorized } : {}),
    ...(hostAuthErrorCode ? { hostAuthErrorCode } : {}),
    ...(hostAuthNotice ? { hostAuthNotice } : {}),
  };
}

export interface ZoomAttendanceRecordResponse {
  recorded: boolean;
  reason?: string;
  eventId: string;
  status?: EventAttendanceRecord['status'];
  totalDurationSeconds?: number;
  joinCount?: number;
}

/**
 * Records a participant's in-portal Zoom JOIN or LEAVE transition directly in
 * the existing `event_attendance/{eventId}_{actor.uid}` collection.
 * - Minimal writes: invoked only on explicit connect/disconnect (no polling).
 * - Server-derived timestamps and idempotent `sessionId` matching.
 * - Preserves manual admin attendance overrides (`source === 'MANUAL'`).
 * - Strictly scoped to the authenticated caller (`actor.uid`) on WEBINAR events.
 */
export async function handleRecordZoomAttendanceEvent(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  eventId: string;
  body: Record<string, unknown>;
  now?: number;
}): Promise<ZoomAttendanceRecordResponse> {
  const { store, actor, eventId, body } = params;
  const now = params.now ?? Date.now();
  assertValidDocId(eventId, 'Event ID');

  enforceZoomRateLimit(`att:${actor.uid}:${eventId}`, SIGNATURE_MAX_PER_MIN, now);

  const event = await getQuizOrThrow(store, eventId);
  const eventType = getEffectiveEventType(event);
  const quizHasZoom =
    eventType === 'QUIZ' &&
    event.webinarConfig?.platform === 'ZOOM' &&
    Boolean(
      event.webinarConfig.sdkEnabled ||
        event.webinarConfig.externalMeetingId ||
        event.webinarConfig.zoomMeetingStatus === 'LIVE'
    );
  if (eventType !== 'WEBINAR' && !quizHasZoom) {
    return { recorded: false, reason: 'ZOOM_NOT_ENABLED', eventId };
  }

  const allowed = await isAuthorizedZoomParticipant(store, event, actor);
  if (!allowed) {
    throw new WorkerHttpError(
      'Only registered webinar participants or authorized hosts can record attendance.',
      403
    );
  }

  const transition = body.action === 'LEAVE' ? 'LEAVE' : body.action === 'JOIN' ? 'JOIN' : null;
  if (!transition) {
    throw new WorkerHttpError('Attendance action must be JOIN or LEAVE.', 400);
  }

  const rawSessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  const sessionId = rawSessionId.replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 120);
  if (!sessionId || sessionId.length < 4) {
    throw new WorkerHttpError('A valid Zoom attendance sessionId is required.', 400);
  }

  const docId = `${eventId}_${actor.uid}`;
  const regSnap = await store.getDoc<RegistrationRecord>(`registrations/${docId}`);
  const reg = regSnap?.data ?? null;

  const result = await store.runTransaction(async (tx) => {
    const existingSnap = await tx.getDoc<EventAttendanceRecord>(`event_attendance/${docId}`);
    const existing = existingSnap?.data ?? null;
    const sessions: AttendanceSessionSpan[] = Array.isArray(existing?.sessions)
      ? existing!.sessions.map((s) => ({ ...s }))
      : [];

    if (transition === 'JOIN') {
      const alreadyOpen = sessions.some((s) => s.externalSessionId === sessionId);
      if (alreadyOpen && existing) {
        return existing;
      }
      sessions.push({
        joinedAt: now,
        leftAt: null,
        durationSeconds: 0,
        externalSessionId: sessionId,
      });
    } else {
      const targetIdx = sessions.findIndex((s) => s.externalSessionId === sessionId);
      if (targetIdx === -1) {
        // Ignore orphan LEAVE calls without matching JOIN to avoid fabricating attendance
        return existing;
      }
      const target = sessions[targetIdx];
      if (target.leftAt) {
        // Duplicate LEAVE for same session — idempotent no-op
        return existing;
      }
      const dur = Math.max(0, Math.min(86_400, Math.round((now - target.joinedAt) / 1000)));
      sessions[targetIdx] = {
        ...target,
        leftAt: now,
        durationSeconds: dur,
      };
    }

    const totalDurationSeconds = Math.min(
      86_400,
      sessions.reduce((sum, s) => sum + Math.max(0, Math.round(s.durationSeconds || 0)), 0)
    );
    const firstJoinAt = sessions.reduce<number | undefined>(
      (min, s) => (min === undefined || s.joinedAt < min ? s.joinedAt : min),
      existing?.firstJoinAt ?? undefined
    );
    const lastLeaveAt = sessions.reduce<number | undefined>(
      (max, s) => (s.leftAt && (max === undefined || s.leftAt > max) ? s.leftAt : max),
      existing?.lastLeaveAt ?? undefined
    );

    const nextStatus: EventAttendanceRecord['status'] =
      existing?.source === 'MANUAL'
        ? existing.status
        : totalDurationSeconds >= 600
          ? 'ATTENDED'
          : totalDurationSeconds > 0 || sessions.length > 0
            ? 'PARTIALLY_ATTENDED'
            : 'NOT_VERIFIED';

    const record: EventAttendanceRecord = {
      id: docId,
      eventId,
      userId: actor.uid,
      participantId:
        existing?.participantId || reg?.participantId || actor.user.participantId || actor.uid,
      fullName: existing?.fullName || reg?.fullName || actor.user.fullName || 'Participant',
      email: existing?.email || reg?.email || actor.email || '',
      college: existing?.college || reg?.college || '',
      state: existing?.state || reg?.state || '',
      batchYear: existing?.batchYear || reg?.batchYear || '',
      registrationStatus: reg?.status ?? existing?.registrationStatus ?? 'REGISTERED',
      status: nextStatus,
      ...(firstJoinAt !== undefined ? { firstJoinAt } : {}),
      ...(lastLeaveAt !== undefined ? { lastLeaveAt } : {}),
      totalDurationSeconds,
      joinCount: Math.max(existing?.joinCount ?? 0, sessions.length),
      sessions: sessions.slice(-50),
      source: existing?.source === 'MANUAL' ? 'MANUAL' : 'ZOOM_MEETING_SDK',
      externalEventId:
        existing?.externalEventId ?? event.webinarConfig?.externalMeetingId ?? undefined,
      ...(existing?.notes ? { notes: existing.notes } : {}),
      ...(existing?.markedBy ? { markedBy: existing.markedBy } : {}),
      ...(existing?.markedByName ? { markedByName: existing.markedByName } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    tx.set(
      `event_attendance/${docId}`,
      stripUndefined(record) as unknown as Record<string, unknown>,
      existingSnap?.updateTime ? { updateTime: existingSnap.updateTime } : undefined
    );
    return record;
  });

  if (!result) {
    return { recorded: false, reason: 'SESSION_NOT_FOUND', eventId };
  }
  return {
    recorded: true,
    eventId,
    status: result.status,
    totalDurationSeconds: result.totalDurationSeconds,
    joinCount: result.joinCount,
  };
}
