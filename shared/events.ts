// ============================================================================
// UNIFIED EVENT CONSTANTS, SUBJECT LIST & HIERARCHY HELPERS
// Supports Quiz, Webinar, and Offline Event types while keeping full backward
// compatibility with legacy Quiz documents that omit `eventType`.
// ============================================================================

import type {
  EventCoordinatorAssignment,
  EventCoordinatorRole,
  EventType,
  PublicUser,
  QuizEvent,
} from './types';

export const MEDICAL_SUBJECTS = [
  'Anatomy',
  'Physiology',
  'Biochemistry',
  'Pathology',
  'Microbiology',
  'Pharmacology',
  'Forensic Medicine and Toxicology (FMT)',
  'Community Medicine',
  'General Medicine',
  'Paediatrics',
  'Psychiatry',
  'Dermatology, Venereology and Leprosy (DVL)',
  'General Surgery',
  'Orthopaedics',
  'Ophthalmology',
  'Otorhinolaryngology (ENT)',
  'Obstetrics and Gynaecology (OBG)',
  'Anaesthesiology',
  'Radiodiagnosis',
] as const;

export type MedicalSubject = (typeof MEDICAL_SUBJECTS)[number];

export const EVENT_TYPE_OPTIONS: ReadonlyArray<{
  value: EventType;
  label: string;
  shortLabel: string;
  description: string;
}> = [
  {
    value: 'QUIZ',
    label: 'Quiz',
    shortLabel: 'Quiz',
    description: 'Timed online or live synchronized examination with question bank, scoring, and integrity controls.',
  },
  {
    value: 'WEBINAR',
    label: 'Webinar',
    shortLabel: 'Webinar',
    description: 'Online educational session hosted on Zoom, YouTube Live, or another platform with attendance tracking.',
  },
  {
    value: 'OFFLINE',
    label: 'Offline Event',
    shortLabel: 'Offline',
    description: 'In-person conference, workshop, or academic event with venue details and capacity management.',
  },
];

export const COORDINATOR_ROLE_LABELS: Record<EventCoordinatorRole, string> = {
  QUIZ_MASTER: 'Coordinator',
  QUIZ_COORDINATOR: 'Quiz Coordinator',
  WEBINAR_HOST: 'Webinar Host',
  WEBINAR_SPEAKER: 'Webinar Speaker',
  WEBINAR_COORDINATOR: 'Webinar Coordinator',
  OFFLINE_COORDINATOR: 'Offline Event Coordinator',
};

export function getEffectiveEventType(event?: Pick<QuizEvent, 'eventType'> | null): EventType {
  if (event?.eventType === 'WEBINAR' || event?.eventType === 'OFFLINE') {
    return event.eventType;
  }
  return 'QUIZ';
}

export function getEventTypeLabel(type?: EventType | null): string {
  if (type === 'WEBINAR') return 'Webinar';
  if (type === 'OFFLINE') return 'Offline Event';
  return 'Quiz';
}

export function getEventLevelLabel(scope?: QuizEvent['competitionScope'] | null): string {
  if (scope === 'STATE_LEVEL') return 'State Level';
  if (scope === 'INTERCOLLEGE') return 'College / Institution Level';
  return 'National Council';
}

/**
 * Checks whether a candidate user matches the event's organizational level scope.
 * - NATIONAL_COUNCIL: all authorized users
 * - STATE_LEVEL: users whose state or adminStateScope matches `stateScope` (case-insensitive)
 * - INTERCOLLEGE: users whose college matches `collegeScope` (case-insensitive substring/exact)
 */
export function isUserEligibleForEventLevel(
  candidate: Pick<PublicUser, 'role' | 'state' | 'college' | 'adminStateScope'>,
  scope: QuizEvent['competitionScope'],
  stateScope?: string,
  collegeScope?: string
): boolean {
  if (scope === 'NATIONAL_COUNCIL') return true;
  if (scope === 'STATE_LEVEL') {
    const target = (stateScope ?? '').trim().toLowerCase();
    if (!target) return true;
    const candidateState = (candidate.state ?? '').trim().toLowerCase();
    const candidateAdminScope = (candidate.adminStateScope ?? '').trim().toLowerCase();
    return candidateState === target || candidateAdminScope === target;
  }
  if (scope === 'INTERCOLLEGE') {
    const target = (collegeScope ?? '').trim().toLowerCase();
    if (!target) return true;
    const candidateCollege = (candidate.college ?? '').trim().toLowerCase();
    return candidateCollege === target || candidateCollege.includes(target);
  }
  return true;
}

/**
 * Returns every authoritative user ID assigned to coordinate/host/run an event.
 */
export function getAllEventCoordinatorIds(event: QuizEvent): string[] {
  const ids = new Set<string>();
  for (const id of event.assignedQuizMasterIds ?? []) {
    if (id) ids.add(id);
  }
  for (const id of event.quizCoordinatorIds ?? []) {
    if (id) ids.add(id);
  }
  for (const id of event.webinarConfig?.hostIds ?? []) {
    if (id) ids.add(id);
  }
  for (const id of event.webinarConfig?.speakerIds ?? []) {
    if (id) ids.add(id);
  }
  for (const id of event.webinarConfig?.coordinatorIds ?? []) {
    if (id) ids.add(id);
  }
  for (const id of event.offlineConfig?.coordinatorIds ?? []) {
    if (id) ids.add(id);
  }
  return Array.from(ids);
}

/**
 * Checks whether an event's registration window is currently open based on both the
 * manual toggle and optional `registrationOpensAt` / `registrationClosesAt` timestamps.
 */
/**
 * Parses event scheduling values. New admin saves use explicit UTC ISO strings.
 * Legacy datetime-local values have no timezone suffix; because IMA MSN events
 * are scheduled in India, interpret those older values as Asia/Kolkata (IST),
 * not as UTC (the Cloudflare Worker runtime timezone).
 */
function parseEventScheduleTimestamp(value: string): number {
  const trimmed = value.trim();
  if (!trimmed) return Number.NaN;
  const isLegacyLocalDateTime =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(trimmed);
  return Date.parse(isLegacyLocalDateTime ? `${trimmed}+05:30` : trimmed);
}

export function checkRegistrationWindow(
  event: Pick<
    QuizEvent,
    'status' | 'registrationOpen' | 'registrationOpensAt' | 'registrationClosesAt'
  >,
  nowMs: number
): { open: boolean; reason?: string } {
  if (!['PUBLISHED', 'READY', 'LIVE'].includes(event.status) || !event.registrationOpen) {
    return { open: false, reason: 'Registrations are currently closed for this event.' };
  }
  if (event.registrationOpensAt) {
    const opensMs = parseEventScheduleTimestamp(event.registrationOpensAt);
    if (Number.isFinite(opensMs) && nowMs < opensMs) {
      return { open: false, reason: 'Registration has not opened yet for this event.' };
    }
  }
  if (event.registrationClosesAt) {
    const closesMs = parseEventScheduleTimestamp(event.registrationClosesAt);
    if (Number.isFinite(closesMs) && nowMs > closesMs) {
      return { open: false, reason: 'The registration deadline for this event has passed.' };
    }
  }
  return { open: true };
}

/**
 * Sanitizes public coordinator directory entries so no email/phone/PII leaks onto public pages.
 */
export function sanitizeCoordinatorDirectory(
  raw: unknown
): EventCoordinatorAssignment[] {
  if (!Array.isArray(raw)) return [];
  const validRoles = new Set<EventCoordinatorRole>([
    'QUIZ_MASTER',
    'QUIZ_COORDINATOR',
    'WEBINAR_HOST',
    'WEBINAR_SPEAKER',
    'WEBINAR_COORDINATOR',
    'OFFLINE_COORDINATOR',
  ]);
  const out: EventCoordinatorAssignment[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const userId = typeof obj.userId === 'string' ? obj.userId.trim() : '';
    const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 140) : '';
    const role = typeof obj.role === 'string' ? (obj.role as EventCoordinatorRole) : undefined;
    if (!userId || !name || !role || !validRoles.has(role)) continue;
    const key = `${role}:${userId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      userId,
      name,
      role,
      ...(typeof obj.designation === 'string' && obj.designation.trim()
        ? { designation: obj.designation.trim().slice(0, 140) }
        : {}),
      ...(typeof obj.state === 'string' && obj.state.trim()
        ? { state: obj.state.trim().slice(0, 80) }
        : {}),
      ...(typeof obj.college === 'string' && obj.college.trim()
        ? { college: obj.college.trim().slice(0, 160) }
        : {}),
    });
  }
  return out;
}

export function buildSafeExportFilename(title: string, suffix: string, ext = 'xlsx'): string {
  const cleaned = title
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return `${cleaned || 'Event'}_${suffix}.${ext}`;
}
