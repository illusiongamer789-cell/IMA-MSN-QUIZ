// ============================================================================
// ZOOM MEETING SDK CLIENT SERVICE (FRONTEND -> CLOUDFLARE WORKER)
// Calls authenticated Worker routes for Zoom status, admin configuration,
// host Start/End lifecycle, and short-lived Meeting SDK JWT signatures.
// Never stores secrets, OAuth tokens, ZAK tokens, or meeting passwords in
// localStorage / sessionStorage.
// ============================================================================

import type { ZoomConfigMode, ZoomMeetingLifecycleStatus } from '../../shared/types';
import { workerGet, workerPost } from '../lib/workerClient';

export type ZoomSignatureMode = 'VIDEO_SDK' | 'MEETING_SDK';

export interface RequestZoomSignatureResponse {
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

export interface ZoomConfigurePayload {
  action: 'CREATE' | 'UPDATE' | 'LINK_EXISTING' | 'REMOVE';
  meetingNumber?: string;
  meetingPassword?: string;
  joinUrl?: string;
  hostUserId?: string;
  topic?: string;
  startTimeIso?: string;
  durationMinutes?: number;
  alternativeHostEmails?: string[];
  replaceExisting?: boolean;
  confirmReplaceLive?: boolean;
  zoomMandatory?: boolean;
  zoomConfigMode?: ZoomConfigMode;
  zoomHostDisplayName?: string;
  zoomParticipantInstructions?: string;
}

export interface ZoomConfigureResponse {
  configured: boolean;
  createdViaApi: boolean;
  meetingNumber?: string;
  hasMeetingPassword: boolean;
  status: ZoomMeetingLifecycleStatus;
  removed?: boolean;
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

export interface ZoomEndResponse {
  ended: true;
  status: 'ENDED';
  quizUnchanged: true;
  zoomEndedAt: number;
}

export async function getEventZoomStatus(eventId: string): Promise<ZoomEventStatusResponse> {
  return workerGet<ZoomEventStatusResponse>(
    `/api/events/${encodeURIComponent(eventId)}/zoom/status`
  );
}

export async function configureEventZoom(
  eventId: string,
  payload: ZoomConfigurePayload
): Promise<ZoomConfigureResponse> {
  return workerPost<ZoomConfigureResponse>(
    `/api/admin/events/${encodeURIComponent(eventId)}/zoom/config`,
    payload as unknown as Record<string, unknown>
  );
}

export async function startEventZoomSession(
  eventId: string,
  options?: { idempotencyKey?: string }
): Promise<ZoomHostStartResponse> {
  return workerPost<ZoomHostStartResponse>(
    `/api/events/${encodeURIComponent(eventId)}/zoom/start`,
    options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}
  );
}

export async function endEventZoomSession(eventId: string): Promise<ZoomEndResponse> {
  return workerPost<ZoomEndResponse>(`/api/events/${encodeURIComponent(eventId)}/zoom/end`, {});
}

export interface ZoomAttendanceResponse {
  recorded: boolean;
  reason?: string;
  eventId: string;
  status?: 'ATTENDED' | 'PARTIALLY_ATTENDED' | 'ABSENT' | 'NOT_VERIFIED';
  totalDurationSeconds?: number;
  joinCount?: number;
}

export async function recordZoomAttendanceEvent(
  eventId: string,
  payload: { action: 'JOIN' | 'LEAVE'; sessionId: string }
): Promise<ZoomAttendanceResponse> {
  return workerPost<ZoomAttendanceResponse>(
    `/api/events/${encodeURIComponent(eventId)}/zoom/attendance`,
    payload
  );
}

/**
 * Fetches a short-lived server-signed Zoom SDK JWT from the Cloudflare Worker.
 * Secrets never touch browser code or persistent storage.
 */
export async function requestZoomSessionSignature(params: {
  quizId: string;
  mode: ZoomSignatureMode;
  topic?: string;
  meetingNumber?: string;
  role?: 0 | 1;
  includeZak?: boolean;
}): Promise<RequestZoomSignatureResponse> {
  const { quizId, mode, topic, meetingNumber, role, includeZak } = params;
  return workerPost<RequestZoomSignatureResponse>(
    `/api/live/${encodeURIComponent(quizId)}/zoom-signature`,
    {
      mode,
      ...(topic ? { topic } : {}),
      ...(meetingNumber ? { meetingNumber } : {}),
      ...(role === 1 ? { role: 1 } : {}),
      ...(includeZak === true ? { includeZak: true } : {}),
    }
  );
}
