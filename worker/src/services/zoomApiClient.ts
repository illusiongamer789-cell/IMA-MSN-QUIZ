// ============================================================================
// ZOOM SERVER-TO-SERVER OAUTH & REST API CLIENT (CLOUDFLARE WORKER)
// Zero third-party dependencies. Uses Web Fetch + cached S2S OAuth tokens.
// Strictly sanitizes upstream errors and never logs secrets, OAuth tokens,
// ZAK tokens, or meeting passwords.
//
// Minimum S2S OAuth scopes required:
//   - meeting:write:admin   (or granular meeting:write:meeting:admin)  -> Create meeting
//   - meeting:read:admin    (or granular meeting:read:meeting:admin)   -> Retrieve meeting
//   - meeting:write:admin   (or granular meeting:update:status:admin)  -> End meeting
//   - user:read:token:admin (granular Zoom scope required for /users/{id}/token?type=zak) -> Host ZAK token
// ============================================================================

import type { WorkerEnv } from '../types';
import { WorkerHttpError } from '../utils/errors';

const ZOOM_OAUTH_TOKEN_URL = 'https://zoom.us/oauth/token';
const ZOOM_API_BASE_URL = 'https://api.zoom.us/v2';
const TOKEN_REFRESH_SKEW_MS = 60_000;

interface CachedS2sToken {
  accessToken: string;
  expiresAt: number;
}

const s2sTokenCache = new Map<string, CachedS2sToken>();

export function resetZoomTokenCacheForTests(): void {
  s2sTokenCache.clear();
}

export interface ZoomS2sCredentials {
  accountId: string;
  clientId: string;
  clientSecret: string;
  defaultHostUserId?: string;
}

export interface ZoomMeetingSdkCredentials {
  clientId: string;
  clientSecret: string;
}

export function getZoomMeetingSdkCredentials(env: WorkerEnv): ZoomMeetingSdkCredentials | null {
  const clientId =
    typeof env.ZOOM_MEETING_SDK_CLIENT_ID === 'string'
      ? env.ZOOM_MEETING_SDK_CLIENT_ID.trim()
      : '';
  const clientSecret =
    typeof env.ZOOM_MEETING_SDK_CLIENT_SECRET === 'string'
      ? env.ZOOM_MEETING_SDK_CLIENT_SECRET.trim()
      : '';
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export function getZoomS2sCredentials(env: WorkerEnv): ZoomS2sCredentials | null {
  const accountId =
    typeof env.ZOOM_S2S_ACCOUNT_ID === 'string' ? env.ZOOM_S2S_ACCOUNT_ID.trim() : '';
  const clientId =
    typeof env.ZOOM_S2S_CLIENT_ID === 'string' ? env.ZOOM_S2S_CLIENT_ID.trim() : '';
  const clientSecret =
    typeof env.ZOOM_S2S_CLIENT_SECRET === 'string' ? env.ZOOM_S2S_CLIENT_SECRET.trim() : '';
  if (!accountId || !clientId || !clientSecret) return null;
  const rawDefaultHost =
    typeof env.ZOOM_DEFAULT_HOST_USER_ID === 'string'
      ? env.ZOOM_DEFAULT_HOST_USER_ID.trim()
      : '';
  // Never default to `me`: Zoom Server-to-Server OAuth does not support the `me` alias
  // reliably for user-scoped endpoints like GET /users/{userId}/token?type=zak.
  const defaultHostUserId =
    rawDefaultHost && rawDefaultHost.toLowerCase() !== 'me' ? rawDefaultHost : undefined;
  return {
    accountId,
    clientId,
    clientSecret,
    ...(defaultHostUserId ? { defaultHostUserId } : {}),
  };
}

export interface ZoomMeetingSummary {
  id: string;
  uuid?: string;
  topic: string;
  joinUrl?: string;
  password?: string;
  hostId?: string;
  status?: string;
  startTime?: string;
  duration?: number;
}

function cacheKeyFor(creds: ZoomS2sCredentials): string {
  return `${creds.accountId}:${creds.clientId}`;
}

function sanitizeZoomErrorMessage(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { code?: number; message?: string };
    const code = typeof parsed.code === 'number' ? parsed.code : undefined;
    if (status === 401 || code === 124) {
      return 'Zoom authorization token expired or was rejected by Zoom.';
    }
    if (status === 403 || code === 4700 || code === 4711) {
      return 'Zoom Server-to-Server OAuth app lacks the required API permissions/scopes.';
    }
    if (code === 2300) {
      return 'Zoom does not recognize the requested API endpoint. Verify the Zoom API path and app type.';
    }
    if (status === 404 || code === 3001) {
      return 'The configured Zoom meeting could not be found.';
    }
    if (status === 429) {
      return 'Zoom API rate limit reached. Please retry shortly.';
    }
    if (status === 400 && code === 300) {
      return 'Zoom rejected the meeting request parameters.';
    }
  } catch {
    // Do not echo raw upstream response text
  }
  return `Zoom API request failed (HTTP ${status}).`;
}

function encodeBasicAuth(clientId: string, clientSecret: string): string {
  const bytes = new TextEncoder().encode(`${clientId}:${clientSecret}`);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export async function getZoomS2sAccessToken(params: {
  creds: ZoomS2sCredentials;
  fetchFn?: typeof fetch;
  now?: number;
  forceRefresh?: boolean;
}): Promise<string> {
  const { creds } = params;
  const fetchImpl = params.fetchFn ?? fetch;
  const now = params.now ?? Date.now();
  const key = cacheKeyFor(creds);

  if (!params.forceRefresh) {
    const cached = s2sTokenCache.get(key);
    if (cached && cached.expiresAt - TOKEN_REFRESH_SKEW_MS > now) {
      return cached.accessToken;
    }
  }

  const tokenUrl = `${ZOOM_OAUTH_TOKEN_URL}?grant_type=account_credentials&account_id=${encodeURIComponent(
    creds.accountId
  )}`;

  let res: Response;
  try {
    res = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${encodeBasicAuth(creds.clientId, creds.clientSecret)}`,
      },
    });
  } catch {
    throw new WorkerHttpError(
      'Unable to reach Zoom OAuth service. Please retry shortly.',
      502,
      { code: 'ZOOM_OAUTH_UNREACHABLE' }
    );
  }

  const text = await res.text();
  if (!res.ok) {
    throw new WorkerHttpError(sanitizeZoomErrorMessage(res.status, text), res.status === 429 ? 429 : 502, {
      code: 'ZOOM_OAUTH_FAILED',
    });
  }

  let parsed: { access_token?: unknown; expires_in?: unknown };
  try {
    parsed = JSON.parse(text) as { access_token?: unknown; expires_in?: unknown };
  } catch {
    throw new WorkerHttpError('Zoom OAuth returned an invalid token response.', 502, {
      code: 'ZOOM_OAUTH_INVALID',
    });
  }

  const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token.trim() : '';
  const expiresInSec =
    typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in)
      ? Math.max(60, parsed.expires_in)
      : 3600;

  if (!accessToken) {
    throw new WorkerHttpError('Zoom OAuth response did not include an access token.', 502, {
      code: 'ZOOM_OAUTH_INVALID',
    });
  }

  s2sTokenCache.set(key, {
    accessToken,
    expiresAt: now + expiresInSec * 1000,
  });
  return accessToken;
}

async function zoomRestRequest<T>(params: {
  creds: ZoomS2sCredentials;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  path: string;
  body?: Record<string, unknown>;
  fetchFn?: typeof fetch;
  now?: number;
  allowEmpty204?: boolean;
}): Promise<T> {
  const { creds, method, path, body } = params;
  const fetchImpl = params.fetchFn ?? fetch;
  const now = params.now ?? Date.now();
  const key = cacheKeyFor(creds);

  const perform = async (forceRefresh: boolean): Promise<Response> => {
    const token = await getZoomS2sAccessToken({ creds, fetchFn: fetchImpl, now, forceRefresh });
    return fetchImpl(`${ZOOM_API_BASE_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  };

  let res: Response;
  try {
    res = await perform(false);
    // Automatic single retry when cached S2S token expired or was invalidated upstream.
    if (res.status === 401) {
      s2sTokenCache.delete(key);
      res = await perform(true);
    }
  } catch (err) {
    if (err instanceof WorkerHttpError) throw err;
    throw new WorkerHttpError('Unable to reach Zoom REST API. Please retry shortly.', 502, {
      code: 'ZOOM_API_UNREACHABLE',
    });
  }

  if (params.allowEmpty204 && res.status === 204) {
    return {} as T;
  }

  const text = await res.text();
  if (!res.ok) {
    const status = res.status === 404 ? 404 : res.status === 403 ? 502 : res.status === 429 ? 429 : 502;
    let upstreamCode: number | undefined;
    try {
      const parsed = JSON.parse(text) as { code?: unknown };
      upstreamCode = typeof parsed.code === 'number' ? parsed.code : undefined;
    } catch {
      // Keep upstream response bodies private; only retain a numeric diagnostic code.
    }
    throw new WorkerHttpError(sanitizeZoomErrorMessage(res.status, text), status, {
      code: res.status === 404 ? 'ZOOM_MEETING_NOT_FOUND' : 'ZOOM_API_ERROR',
      upstreamStatus: res.status,
      ...(upstreamCode !== undefined ? { upstreamCode } : {}),
    });
  }

  if (!text.trim()) {
    return {} as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new WorkerHttpError('Zoom API returned malformed JSON.', 502, {
      code: 'ZOOM_API_INVALID',
    });
  }
}

export async function createZoomMeeting(params: {
  creds: ZoomS2sCredentials;
  hostUserId?: string;
  topic: string;
  startTimeIso?: string;
  durationMinutes?: number;
  password?: string;
  alternativeHostEmails?: string[];
  fetchFn?: typeof fetch;
  now?: number;
}): Promise<ZoomMeetingSummary> {
  const candidateUserId = (params.hostUserId?.trim() || params.creds.defaultHostUserId || '').trim();
  if (!candidateUserId || candidateUserId.toLowerCase() === 'me') {
    throw new WorkerHttpError(
      'A licensed Zoom host user ID or email is required (ZOOM_DEFAULT_HOST_USER_ID). Server-to-Server OAuth does not support the "me" alias.',
      503,
      { code: 'ZOOM_HOST_USER_REQUIRED' },
      'ZOOM_HOST_USER_REQUIRED'
    );
  }
  const userId = candidateUserId;
  const duration = Math.max(15, Math.min(1440, Math.round(params.durationMinutes || 60)));
  const cleanAltHosts = (params.alternativeHostEmails ?? [])
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
    .slice(0, 10);

  const payload: Record<string, unknown> = {
    topic: params.topic.trim().slice(0, 200) || 'IMA MSN Live Session',
    type: params.startTimeIso ? 2 : 1,
    duration,
    ...(params.startTimeIso ? { start_time: params.startTimeIso } : {}),
    ...(params.password ? { password: params.password.slice(0, 10) } : {}),
    settings: {
      host_video: true,
      participant_video: false,
      join_before_host: false,
      mute_upon_entry: true,
      waiting_room: true,
      auto_recording: 'none',
      ...(cleanAltHosts.length > 0 ? { alternative_hosts: cleanAltHosts.join(',') } : {}),
    },
  };

  const created = await zoomRestRequest<{
    id?: number | string;
    uuid?: string;
    topic?: string;
    join_url?: string;
    password?: string;
    host_id?: string;
    status?: string;
    start_time?: string;
    duration?: number;
  }>({
    creds: params.creds,
    method: 'POST',
    path: `/users/${encodeURIComponent(userId)}/meetings`,
    body: payload,
    fetchFn: params.fetchFn,
    now: params.now,
  });

  if (created.id === undefined || created.id === null) {
    throw new WorkerHttpError('Zoom did not return a valid meeting ID.', 502, {
      code: 'ZOOM_API_INVALID',
    });
  }

  return {
    id: String(created.id).replace(/\D+/g, ''),
    uuid: typeof created.uuid === 'string' ? created.uuid : undefined,
    topic: typeof created.topic === 'string' ? created.topic : params.topic,
    joinUrl: typeof created.join_url === 'string' ? created.join_url : undefined,
    password: typeof created.password === 'string' ? created.password : undefined,
    hostId:
      typeof created.host_id === 'string' && created.host_id.trim()
        ? created.host_id.trim()
        : userId,
    status: typeof created.status === 'string' ? created.status : 'waiting',
    startTime: typeof created.start_time === 'string' ? created.start_time : undefined,
    duration: typeof created.duration === 'number' ? created.duration : duration,
  };
}

export async function getZoomMeeting(params: {
  creds: ZoomS2sCredentials;
  meetingId: string;
  fetchFn?: typeof fetch;
  now?: number;
}): Promise<ZoomMeetingSummary> {
  const cleanId = params.meetingId.replace(/\D+/g, '');
  if (!/^\d{9,12}$/.test(cleanId)) {
    throw new WorkerHttpError('Invalid Zoom meeting number.', 400);
  }
  const data = await zoomRestRequest<{
    id?: number | string;
    uuid?: string;
    topic?: string;
    join_url?: string;
    password?: string;
    host_id?: string;
    status?: string;
    start_time?: string;
    duration?: number;
  }>({
    creds: params.creds,
    method: 'GET',
    path: `/meetings/${encodeURIComponent(cleanId)}`,
    fetchFn: params.fetchFn,
    now: params.now,
  });

  return {
    id: String(data.id ?? cleanId).replace(/\D+/g, ''),
    uuid: typeof data.uuid === 'string' ? data.uuid : undefined,
    topic: typeof data.topic === 'string' ? data.topic : '',
    joinUrl: typeof data.join_url === 'string' ? data.join_url : undefined,
    password: typeof data.password === 'string' ? data.password : undefined,
    hostId: typeof data.host_id === 'string' ? data.host_id : undefined,
    status: typeof data.status === 'string' ? data.status : undefined,
    startTime: typeof data.start_time === 'string' ? data.start_time : undefined,
    duration: typeof data.duration === 'number' ? data.duration : undefined,
  };
}

export async function updateZoomMeeting(params: {
  creds: ZoomS2sCredentials;
  meetingId: string;
  topic?: string;
  startTimeIso?: string;
  durationMinutes?: number;
  password?: string;
  alternativeHostEmails?: string[];
  fetchFn?: typeof fetch;
  now?: number;
}): Promise<void> {
  const cleanId = params.meetingId.replace(/\D+/g, '');
  if (!/^\d{9,12}$/.test(cleanId)) {
    throw new WorkerHttpError('Invalid Zoom meeting number.', 400);
  }
  const cleanAltHosts = params.alternativeHostEmails
    ? params.alternativeHostEmails
        .map((e) => e.trim().toLowerCase())
        .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
        .slice(0, 10)
    : undefined;

  const payload: Record<string, unknown> = {
    ...(params.topic ? { topic: params.topic.trim().slice(0, 200) } : {}),
    ...(params.startTimeIso ? { start_time: params.startTimeIso } : {}),
    ...(typeof params.durationMinutes === 'number'
      ? { duration: Math.max(15, Math.min(1440, Math.round(params.durationMinutes))) }
      : {}),
    ...(params.password ? { password: params.password.slice(0, 10) } : {}),
    ...(cleanAltHosts !== undefined
      ? { settings: { alternative_hosts: cleanAltHosts.join(',') } }
      : {}),
  };

  if (Object.keys(payload).length === 0) return;

  await zoomRestRequest<Record<string, unknown>>({
    creds: params.creds,
    method: 'PATCH',
    path: `/meetings/${encodeURIComponent(cleanId)}`,
    body: payload,
    fetchFn: params.fetchFn,
    now: params.now,
    allowEmpty204: true,
  });
}

export async function endZoomMeeting(params: {
  creds: ZoomS2sCredentials;
  meetingId: string;
  fetchFn?: typeof fetch;
  now?: number;
}): Promise<void> {
  const cleanId = params.meetingId.replace(/\D+/g, '');
  if (!/^\d{9,12}$/.test(cleanId)) {
    throw new WorkerHttpError('Invalid Zoom meeting number.', 400);
  }
  await zoomRestRequest<Record<string, unknown>>({
    creds: params.creds,
    method: 'PUT',
    path: `/meetings/${encodeURIComponent(cleanId)}/status`,
    body: { action: 'end' },
    fetchFn: params.fetchFn,
    now: params.now,
    allowEmpty204: true,
  });
}

export async function getZoomHostZakToken(params: {
  creds: ZoomS2sCredentials;
  hostUserId?: string;
  fetchFn?: typeof fetch;
  now?: number;
}): Promise<string> {
  const userId = (params.hostUserId?.trim() || params.creds.defaultHostUserId || '').trim();
  if (!userId || userId.toLowerCase() === 'me') {
    throw new WorkerHttpError(
      'Zoom host user ID is unresolved (Server-to-Server OAuth cannot use "me"). Set ZOOM_DEFAULT_HOST_USER_ID or re-link the meeting so its authoritative host_id is stored.',
      400,
      { code: 'ZOOM_HOST_ID_UNRESOLVED' },
      'ZOOM_HOST_ID_UNRESOLVED'
    );
  }
  let data: { token?: unknown };
  try {
    data = await zoomRestRequest<{ token?: unknown }>({
      creds: params.creds,
      method: 'GET',
      path: `/users/${encodeURIComponent(userId)}/token?type=zak`,
      fetchFn: params.fetchFn,
      now: params.now,
    });
  } catch (err) {
    if (err instanceof WorkerHttpError) {
      const details =
        err.details && typeof err.details === 'object'
          ? (err.details as { upstreamStatus?: number; upstreamCode?: number; code?: string })
          : undefined;
      const upstreamStatus = details?.upstreamStatus;
      if (upstreamStatus === 403 || details?.code === 'ZOOM_ZAK_SCOPE_MISSING') {
        throw new WorkerHttpError(
          'Zoom rejected host ZAK token request for insufficient permissions (HTTP 403). Enable the user:read:token:admin scope for the Get a user token endpoint in the Server-to-Server OAuth app.',
          502,
          { code: 'ZOOM_ZAK_SCOPE_MISSING', upstreamStatus: upstreamStatus ?? 403, ...(details?.upstreamCode !== undefined ? { upstreamCode: details.upstreamCode } : {}) },
          'ZOOM_ZAK_SCOPE_MISSING'
        );
      }
      if (details?.upstreamCode === 4711 || details?.upstreamCode === 4700) {
        throw new WorkerHttpError(
          'Zoom rejected host ZAK token request for insufficient permissions (HTTP 403). Enable the user:read:token:admin scope for the Get a user token endpoint in the Server-to-Server OAuth app.',
          502,
          { code: 'ZOOM_ZAK_SCOPE_MISSING', upstreamStatus: upstreamStatus ?? 403, ...(details?.upstreamCode !== undefined ? { upstreamCode: details.upstreamCode } : {}) },
          'ZOOM_ZAK_SCOPE_MISSING'
        );
      }
      if (upstreamStatus === 404 || err.status === 404 || details?.upstreamCode === 1001) {
        throw new WorkerHttpError(
          'Configured Zoom host user was not found (HTTP 404). Verify ZOOM_DEFAULT_HOST_USER_ID in the Cloudflare Worker configuration.',
          404,
          { code: 'ZOOM_HOST_USER_NOT_FOUND', upstreamStatus: 404 },
          'ZOOM_HOST_USER_NOT_FOUND'
        );
      }
      if (details?.upstreamCode === 2300) {
        throw new WorkerHttpError(
          'Zoom did not recognize the user-token API endpoint. Verify the Worker is calling GET /users/{userId}/token?type=zak.',
          502,
          { code: 'ZOOM_ZAK_ENDPOINT_INVALID', upstreamStatus: upstreamStatus ?? 400, upstreamCode: 2300 },
          'ZOOM_ZAK_ENDPOINT_INVALID'
        );
      }
      if (upstreamStatus === 401 || details?.upstreamCode === 124 || details?.code === 'ZOOM_OAUTH_FAILED') {
        throw new WorkerHttpError(
          'Zoom OAuth authorization failed while retrieving the host ZAK token.',
          502,
          { code: 'ZOOM_OAUTH_FAILED', upstreamStatus: upstreamStatus ?? 401 },
          'ZOOM_OAUTH_FAILED'
        );
      }
    }
    if (err instanceof WorkerHttpError && err.details && typeof err.details === 'object') {
      const details = err.details as { upstreamStatus?: number; upstreamCode?: number };
      throw new WorkerHttpError(
        'Zoom rejected the host ZAK request. Check the configured Zoom user and the Server-to-Server OAuth scopes for Get a user token.',
        502,
        { code: 'ZOOM_ZAK_REQUEST_REJECTED', ...(details.upstreamStatus !== undefined ? { upstreamStatus: details.upstreamStatus } : {}), ...(details.upstreamCode !== undefined ? { upstreamCode: details.upstreamCode } : {}) },
        'ZOOM_ZAK_REQUEST_REJECTED'
      );
    }
    throw err;
  }
  const token = typeof data.token === 'string' ? data.token.trim() : '';
  if (!token) {
    throw new WorkerHttpError(
      'Zoom did not return a host ZAK authorization token.',
      502,
      { code: 'ZOOM_ZAK_MISSING' },
      'ZOOM_ZAK_MISSING'
    );
  }
  return token;
}
