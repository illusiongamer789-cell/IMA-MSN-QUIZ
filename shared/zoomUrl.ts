// ============================================================================
// SHARED ZOOM URL PARSER, VALIDATOR & EVENT STATUS HELPERS
// Pure TypeScript (runs identically in React, Cloudflare Worker & Node tests).
// Never assumes a Zoom URL contains a passcode (`pwd`). Rejects non-HTTPS,
// credential-bearing, malformed, or non-Zoom hosts strictly.
// ============================================================================

import type { QuizEvent, ZoomMeetingLifecycleStatus } from './types';

export interface ParsedZoomUrlResult {
  isValid: boolean;
  error?: string;
  canonicalUrl?: string;
  meetingNumber?: string;
  passcode?: string;
  meetingType?: 'MEETING' | 'WEBINAR';
  host?: string;
}

const ALLOWED_ZOOM_ROOT_DOMAINS = ['zoom.us', 'zoomgov.com'] as const;

export function sanitizeZoomMeetingDigits(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const digits = String(raw).replace(/[\s-]+/g, '').trim();
  if (!/^\d{9,12}$/.test(digits)) return null;
  return digits;
}

export function isAllowedZoomHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!lower) return false;
  return ALLOWED_ZOOM_ROOT_DOMAINS.some(
    (root) => lower === root || lower.endsWith(`.${root}`)
  );
}

/**
 * Parses and validates a Zoom meeting/webinar URL.
 * Supports:
 * - https://zoom.us/j/<id>[?pwd=...]
 * - https://<tenant>.zoom.us/j/<id>[?pwd=...]
 * - https://zoom.us/w/<id>[?tk=...&pwd=...]
 * - https://zoom.us/s/<id>[?zak=...] (sanitized — strips `zak` from canonical URL!)
 * - https://zoom.us/wc/join/<id> or /wc/<id>/join
 * - Equivalent zoomgov.com domains
 */
export function parseZoomMeetingUrl(raw: string): ParsedZoomUrlResult {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { isValid: false, error: 'Zoom meeting URL is required.' };
  }
  if (trimmed.length > 1024) {
    return { isValid: false, error: 'Zoom meeting URL is too long.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { isValid: false, error: 'Please enter a valid Zoom meeting URL starting with https://.' };
  }

  if (parsed.protocol !== 'https:') {
    return { isValid: false, error: 'Zoom meeting URL must use HTTPS.' };
  }

  if (parsed.username || parsed.password) {
    return { isValid: false, error: 'Zoom meeting URL must not contain embedded credentials.' };
  }

  if (!isAllowedZoomHostname(parsed.hostname)) {
    return {
      isValid: false,
      error: 'Only official Zoom URLs (zoom.us or zoomgov.com) are accepted.',
    };
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  let rawMeetingId: string | null = null;
  let meetingType: 'MEETING' | 'WEBINAR' = 'MEETING';

  if (segments.length >= 2 && (segments[0] === 'j' || segments[0] === 's')) {
    rawMeetingId = segments[1];
    meetingType = 'MEETING';
  } else if (segments.length >= 2 && segments[0] === 'w') {
    rawMeetingId = segments[1];
    meetingType = 'WEBINAR';
  } else if (segments.length >= 3 && segments[0] === 'wc' && segments[1] === 'join') {
    rawMeetingId = segments[2];
    meetingType = 'MEETING';
  } else if (segments.length >= 3 && segments[0] === 'wc' && segments[2] === 'join') {
    rawMeetingId = segments[1];
    meetingType = 'MEETING';
  } else {
    return {
      isValid: false,
      error:
        'Unrecognized Zoom link format. Expected a link such as https://zoom.us/j/1234567890 or https://zoom.us/w/1234567890.',
    };
  }

  const meetingNumber = sanitizeZoomMeetingDigits(rawMeetingId);
  if (!meetingNumber) {
    return {
      isValid: false,
      error: 'Could not extract a valid 9–12 digit Zoom meeting ID from this URL.',
    };
  }

  // Safely extract optional passcode; never assume it is present.
  const rawPwd = parsed.searchParams.get('pwd')?.trim();
  const passcode =
    rawPwd && rawPwd.length <= 64 && /^[a-zA-Z0-9._~!*()-]+$/.test(rawPwd)
      ? rawPwd
      : undefined;

  // Build canonical URL without exposing host-only `zak` tokens.
  const safePath = meetingType === 'WEBINAR' ? `/w/${meetingNumber}` : `/j/${meetingNumber}`;
  const canonical = new URL(`https://${parsed.hostname.toLowerCase()}${safePath}`);
  if (passcode) {
    canonical.searchParams.set('pwd', passcode);
  }

  return {
    isValid: true,
    canonicalUrl: canonical.toString(),
    meetingNumber,
    ...(passcode ? { passcode } : {}),
    meetingType,
    host: parsed.hostname.toLowerCase(),
  };
}

export function isZoomEnabledForEvent(event: Pick<QuizEvent, 'webinarConfig'> | null | undefined): boolean {
  const wc = event?.webinarConfig;
  if (!wc) return false;
  if (wc.platform !== 'ZOOM') return false;
  return true;
}

export function isZoomMeetingConfiguredForEvent(
  event: Pick<QuizEvent, 'webinarConfig'> | null | undefined
): boolean {
  const wc = event?.webinarConfig;
  if (!wc || wc.platform !== 'ZOOM') return false;
  return Boolean(sanitizeZoomMeetingDigits(wc.externalMeetingId) || wc.sdkEnabled);
}

export type EventAvailabilityBadge =
  | 'Upcoming'
  | 'Registration open'
  | 'Starting soon'
  | 'Live now'
  | 'Completed'
  | 'Cancelled';

export function deriveEventAvailabilityBadge(
  event: Pick<QuizEvent, 'status' | 'registrationOpen' | 'quizStartsAt' | 'webinarConfig'>,
  nowMs = Date.now()
): EventAvailabilityBadge {
  if (event.status === 'ARCHIVED') return 'Cancelled';
  if (event.status === 'COMPLETED') return 'Completed';
  if (event.status === 'LIVE') return 'Live now';
  if (event.webinarConfig?.zoomMeetingStatus === 'LIVE') return 'Live now';

  const startMs = parseEventStartMs(event);
  if (startMs !== null && startMs > nowMs && startMs - nowMs <= 60 * 60 * 1000) {
    return 'Starting soon';
  }
  if (event.registrationOpen) return 'Registration open';
  return 'Upcoming';
}

export type ZoomAvailabilityBadge =
  | 'Zoom not configured'
  | 'Zoom unavailable'
  | 'Zoom live now'
  | 'Zoom scheduled'
  | 'Zoom connecting'
  | 'Zoom ended';

export function deriveZoomAvailabilityBadge(
  event: Pick<QuizEvent, 'webinarConfig'>
): ZoomAvailabilityBadge | null {
  const wc = event.webinarConfig;
  if (!wc || wc.platform !== 'ZOOM') return null;

  const status: ZoomMeetingLifecycleStatus | undefined = wc.zoomMeetingStatus;
  if (status === 'LIVE') return 'Zoom live now';
  if (status === 'CONNECTING' || status === 'RECONNECTING' || status === 'STARTING') {
    return 'Zoom connecting';
  }
  if (status === 'ENDED') return 'Zoom ended';
  if (status === 'FAILED') return 'Zoom unavailable';
  if (isZoomMeetingConfiguredForEvent(event)) return 'Zoom scheduled';
  return 'Zoom not configured';
}

export function parseEventStartMs(
  event: Pick<QuizEvent, 'quizStartsAt' | 'webinarConfig'>
): number | null {
  const wc = event.webinarConfig;
  if (wc?.date) {
    const timePart = wc.startTime?.trim() || '09:00';
    const candidate = Date.parse(`${wc.date.trim()}T${timePart}:00+05:30`);
    if (Number.isFinite(candidate)) return candidate;
  }
  if (event.quizStartsAt) {
    const raw = event.quizStartsAt.trim();
    // If datetime-local string has no timezone offset, interpret as IST (+05:30).
    const normalized =
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(raw) ? `${raw}+05:30` : raw;
    const candidate = Date.parse(normalized);
    if (Number.isFinite(candidate)) return candidate;
  }
  return null;
}

export function formatIstDateTime(isoOrLocal: string | number | undefined | null): string {
  if (isoOrLocal === undefined || isoOrLocal === null || isoOrLocal === '') {
    return 'To be announced';
  }
  let ms: number;
  if (typeof isoOrLocal === 'number') {
    ms = isoOrLocal;
  } else {
    const trimmed = isoOrLocal.trim();
    const normalized =
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(trimmed) ? `${trimmed}+05:30` : trimmed;
    ms = Date.parse(normalized);
  }
  if (!Number.isFinite(ms)) return String(isoOrLocal);
  try {
    const formatted = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(new Date(ms));
    return `${formatted} IST`;
  } catch {
    return new Date(ms).toISOString();
  }
}

export function formatZoomLifecycleLabel(status: ZoomMeetingLifecycleStatus): string {
  switch (status) {
    case 'NOT_CONFIGURED':
      return 'Not configured';
    case 'CONFIGURED':
      return 'Configured';
    case 'SCHEDULED':
      return 'Scheduled';
    case 'STARTING':
      return 'Starting';
    case 'CONNECTING':
      return 'Connecting';
    case 'LIVE':
      return 'Live';
    case 'RECONNECTING':
      return 'Reconnecting';
    case 'ENDED':
      return 'Ended';
    case 'FAILED':
      return 'Unavailable';
  }
}
