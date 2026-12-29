// ============================================================================
// CLOUDFLARE WORKER API ROUTER (ZERO THIRD-PARTY RUNTIME DEPENDENCIES)
// Routes all sensitive, authoritative quiz & examination mutations off the
// browser while preserving Firebase Hosting, Firebase Auth, and Cloud Firestore.
// ============================================================================

import { authenticateRequest, type PublicKeyResolver } from './auth/firebaseAuth';
import {
  assertWorkerFirestoreConfig,
  createFirestoreRestStore,
  getGoogleAccessToken,
} from './firestore/restClient';
import {
  handleOpenExamQuestion,
  handleStartExam,
  handleSubmitExamAnswer,
  handleSubmitExamSession,
} from './handlers/examHandlers';
import {
  handleAdminReviewIntegritySession,
  handleListQuizAppeals,
  handleLogIntegrityEvent,
  handleResolveAppeal,
  handleSubmitAppeal,
} from './handlers/integrityHandlers';
import {
  handleJoinLiveQuiz,
  handleLiveHostAction,
  handleSubmitLiveAnswer,
} from './handlers/liveHandlers';
import {
  handleConfigureEventZoom,
  handleCreateZoomSignature,
  handleEndEventZoomSession,
  handleGetEventZoomStatus,
  handleRecordZoomAttendanceEvent,
  handleStartEventZoomSession,
} from './handlers/zoomHandlers';
import {
  handleDeleteContactMessage,
  handleListContactMessages,
  handleReviewContactMessage,
  handleSubmitContactMessage,
} from './handlers/contactHandlers';
import {
  handleDeleteTeamMember,
  handleListPublicTeamMembers,
  handleReorderTeamMembers,
  handleSaveTeamMember,
} from './handlers/teamHandlers';
import {
  handleAdminBanOrUnbanUser,
  handleAdminDeleteUser,
} from './handlers/adminUserHandlers';
import {
  handleBatchDecryptMobiles,
  handleEncryptOrUpdateMobile,
  handleGetMaskedMobile,
  handleLookupByExactMobile,
  handleMigrateMobilePii,
  handleRevealMobile,
} from './handlers/piiHandlers';
import {
  handleAuditExportAction,
  handleCancelEventRegistration,
  handleGetWebinarJoinLink,
  handleImportWebinarAttendance,
  handleListEventAttendance,
  handleMarkWebinarAttendance,
  handleSaveWebinarJoinLink,
  handleValidateEventCoordinators,
} from './handlers/eventHandlers';
import {
  handleControlQuiz,
  handleDecideQuizReport,
  handleGetParticipantResults,
  handlePrepareQuizResults,
  handleRegisterForQuiz,
} from './handlers/resultsAndCatalogHandlers';
import { assertAllowedOrigin, resolveCorsHeaders } from './middleware/cors';
import {
  handleCreateHoneytoken,
  handleGetSecurityConfig,
  handleGetSecurityEventDetail,
  handleGetSecurityOverview,
  handleListHoneytokens,
  handleListSecurityEvents,
  handleRevokeHoneytoken,
  handleRotateHoneytoken,
  handleUpdateSecurityConfig,
  handleUpdateSecurityEvent,
} from './handlers/securityHandlers';
import {
  handleAdminD1Status,
  handleD1AdjustTimer,
  handleD1CalculateResults,
  handleD1CancelEnrollment,
  handleD1Enroll,
  handleD1ExportResults,
  handleD1FinalizeAttempt,
  handleD1HealthCheck,
  handleD1JoinSession,
  handleD1Leaderboard,
  handleD1MyResult,
  handleD1StartOrRecoverAttempt,
  handleD1SubmitResponse,
  handleD1UpsertSession,
} from './handlers/d1Handlers';
import { checkQuizD1Health, resolveQuizDbMode } from './db/quizD1';
import {
  classifyDecoyEndpointCategory,
  createRequestId,
  extractCandidateHoneytoken,
  getActiveCooldown,
  loadAdaptiveSecurityConfig,
  observeEndpointBehavior,
  recordAdaptiveSecurityEvent,
  validateHoneytoken,
} from './security/adaptiveSecurity';
import {
  RECON_LIMITS,
  hashClientKey,
  isSyntheticCanaryId,
  matchDecoyEndpoint,
  recordCanaryHit,
  recordDecoyHit,
  recordResourceAccess,
  recordUnknownRouteProbe,
} from './security/reconGuard';
import type { AuthenticatedActor, FirestoreStore, WorkerEnv } from './types';
import { WorkerHttpError, errorResponse, jsonResponse } from './utils/errors';

const MAX_JSON_BODY_BYTES = 256 * 1024; // 256 KB strict payload cap

export interface WorkerDependencies {
  envOverride?: Partial<WorkerEnv>;
  storeFactory?: (env: WorkerEnv) => FirestoreStore;
  fetchFn?: typeof fetch;
  resolvePublicKey?: PublicKeyResolver;
  nowFn?: () => number;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const contentLengthHeader = request.headers.get('Content-Length');
  if (contentLengthHeader) {
    const declaredLen = Number(contentLengthHeader);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_JSON_BODY_BYTES) {
      throw new WorkerHttpError('Request payload exceeds maximum allowed size.', 413);
    }
  }

  const text = await request.text();
  if (!text.trim()) {
    return {};
  }
  const byteLength = new TextEncoder().encode(text).byteLength;
  if (byteLength > MAX_JSON_BODY_BYTES) {
    throw new WorkerHttpError('Request payload exceeds maximum allowed size.', 413);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new WorkerHttpError('Malformed JSON request body.', 400);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WorkerHttpError('JSON request body must be an object.', 400);
  }
  return parsed as Record<string, unknown>;
}

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

function safeDecodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new WorkerHttpError('Malformed URL path encoding.', 400);
  }
}

function matchPath(
  pathname: string,
  method: string
):
  | { handler: 'HEALTH' }
  | { handler: 'HEALTH_READY' }
  | { handler: 'EXAM_START'; quizId: string }
  | { handler: 'EXAM_OPEN_QUESTION'; quizId: string }
  | { handler: 'EXAM_ANSWER'; quizId: string }
  | { handler: 'EXAM_SUBMIT'; quizId: string }
  | { handler: 'LIVE_JOIN'; quizId: string }
  | { handler: 'LIVE_ANSWER'; quizId: string }
  | { handler: 'LIVE_HOST_ACTION'; quizId: string }
  | { handler: 'LIVE_ZOOM_SIGNATURE'; quizId: string }
  | { handler: 'PARTICIPANT_REGISTER'; quizId: string }
  | { handler: 'PARTICIPANT_RESULTS'; quizId: string }
  | { handler: 'QM_CONTROL'; quizId: string }
  | { handler: 'QM_PREPARE_RESULTS'; quizId: string }
  | { handler: 'ADMIN_DECIDE_REPORT'; quizId: string }
  | { handler: 'INTEGRITY_LOG_EVENT' }
  | { handler: 'INTEGRITY_LIST_APPEALS' }
  | { handler: 'INTEGRITY_SUBMIT_APPEAL' }
  | { handler: 'INTEGRITY_RESOLVE_APPEAL'; appealId: string }
  | { handler: 'ADMIN_REVIEW_INTEGRITY'; sessionId: string }
  | { handler: 'ADMIN_SECURITY_OVERVIEW' }
  | { handler: 'ADMIN_SECURITY_EVENTS_LIST' }
  | { handler: 'ADMIN_SECURITY_EVENT_DETAIL'; eventId: string }
  | { handler: 'ADMIN_SECURITY_EVENT_UPDATE'; eventId: string }
  | { handler: 'ADMIN_SECURITY_HONEYTOKENS_LIST' }
  | { handler: 'ADMIN_SECURITY_HONEYTOKENS_CREATE' }
  | { handler: 'ADMIN_SECURITY_HONEYTOKENS_REVOKE'; tokenId: string }
  | { handler: 'ADMIN_SECURITY_HONEYTOKENS_ROTATE'; tokenId: string }
  | { handler: 'ADMIN_SECURITY_CONFIG_GET' }
  | { handler: 'ADMIN_SECURITY_CONFIG_UPDATE' }
  | { handler: 'CONTACT_SUBMIT' }
  | { handler: 'ADMIN_CONTACT_LIST' }
  | { handler: 'ADMIN_CONTACT_REVIEW'; messageId: string }
  | { handler: 'ADMIN_CONTACT_DELETE'; messageId: string }
  | { handler: 'TEAM_LIST' }
  | { handler: 'ADMIN_TEAM_SAVE' }
  | { handler: 'ADMIN_TEAM_REORDER' }
  | { handler: 'ADMIN_TEAM_DELETE'; memberId: string }
  | { handler: 'PII_MOBILE_ENCRYPT' }
  | { handler: 'PII_MOBILE_UPDATE' }
  | { handler: 'PII_MOBILE_MASKED'; userId: string }
  | { handler: 'PII_MOBILE_REVEAL' }
  | { handler: 'PII_MOBILE_LOOKUP' }
  | { handler: 'PII_MOBILE_BATCH_DECRYPT' }
  | { handler: 'PII_MOBILE_MIGRATE' }
  | { handler: 'ADMIN_USER_DELETE'; userId: string }
  | { handler: 'ADMIN_USER_BAN'; userId: string }
  | { handler: 'EVENT_CANCEL_REGISTRATION'; eventId: string }
  | { handler: 'EVENT_SAVE_JOIN_LINK'; eventId: string }
  | { handler: 'EVENT_GET_JOIN_LINK'; eventId: string }
  | { handler: 'EVENT_ATTENDANCE_LIST'; eventId: string }
  | { handler: 'EVENT_ATTENDANCE_MARK'; eventId: string }
  | { handler: 'EVENT_ATTENDANCE_IMPORT'; eventId: string }
  | { handler: 'EVENT_AUDIT_EXPORT'; eventId: string }
  | { handler: 'EVENT_ZOOM_CONFIG'; eventId: string }
  | { handler: 'EVENT_ZOOM_STATUS'; eventId: string }
  | { handler: 'EVENT_ZOOM_START'; eventId: string }
  | { handler: 'EVENT_ZOOM_END'; eventId: string }
  | { handler: 'EVENT_ZOOM_ATTENDANCE'; eventId: string }
  | { handler: 'ADMIN_VALIDATE_COORDINATORS' }
  | { handler: 'D1_HEALTH' }
  | { handler: 'ADMIN_D1_STATUS' }
  | { handler: 'D1_ENROLL'; quizId: string }
  | { handler: 'D1_CANCEL_ENROLLMENT'; quizId: string }
  | { handler: 'D1_UPSERT_SESSION'; quizId: string }
  | { handler: 'D1_JOIN_SESSION'; quizId: string; sessionId: string }
  | { handler: 'D1_ADJUST_TIMER'; quizId: string; sessionId: string }
  | { handler: 'D1_START_ATTEMPT'; quizId: string; sessionId: string }
  | { handler: 'D1_SUBMIT_RESPONSE'; quizId: string; sessionId: string }
  | { handler: 'D1_FINALIZE_ATTEMPT'; quizId: string; sessionId: string }
  | { handler: 'D1_CALCULATE_RESULTS'; quizId: string }
  | { handler: 'D1_LEADERBOARD'; quizId: string }
  | { handler: 'D1_MY_RESULT'; quizId: string }
  | { handler: 'D1_EXPORT_RESULTS'; quizId: string }
  | null {
  const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;

  if (normalized === '/health' && method === 'GET') {
    return { handler: 'HEALTH' };
  }

  if (normalized === '/api/health/ready' && method === 'GET') {
    return { handler: 'HEALTH_READY' };
  }

  const examStart = /^\/api\/exam\/([^/]+)\/start$/.exec(normalized);
  if (examStart && method === 'POST') {
    return { handler: 'EXAM_START', quizId: safeDecodePathSegment(examStart[1]) };
  }

  const examOpen = /^\/api\/exam\/([^/]+)\/open-question$/.exec(normalized);
  if (examOpen && method === 'POST') {
    return { handler: 'EXAM_OPEN_QUESTION', quizId: safeDecodePathSegment(examOpen[1]) };
  }

  const examAnswer = /^\/api\/exam\/([^/]+)\/answer$/.exec(normalized);
  if (examAnswer && method === 'POST') {
    return { handler: 'EXAM_ANSWER', quizId: safeDecodePathSegment(examAnswer[1]) };
  }

  const examSubmit = /^\/api\/exam\/([^/]+)\/submit$/.exec(normalized);
  if (examSubmit && method === 'POST') {
    return { handler: 'EXAM_SUBMIT', quizId: safeDecodePathSegment(examSubmit[1]) };
  }

  const liveJoin = /^\/api\/live\/([^/]+)\/join$/.exec(normalized);
  if (liveJoin && method === 'POST') {
    return { handler: 'LIVE_JOIN', quizId: safeDecodePathSegment(liveJoin[1]) };
  }

  const liveAnswer = /^\/api\/live\/([^/]+)\/answer$/.exec(normalized);
  if (liveAnswer && method === 'POST') {
    return { handler: 'LIVE_ANSWER', quizId: safeDecodePathSegment(liveAnswer[1]) };
  }

  const liveHost = /^\/api\/live\/([^/]+)\/host-action$/.exec(normalized);
  if (liveHost && method === 'POST') {
    return { handler: 'LIVE_HOST_ACTION', quizId: safeDecodePathSegment(liveHost[1]) };
  }

  const liveZoomSig = /^\/api\/live\/([^/]+)\/zoom-signature$/.exec(normalized);
  if (liveZoomSig && method === 'POST') {
    return { handler: 'LIVE_ZOOM_SIGNATURE', quizId: safeDecodePathSegment(liveZoomSig[1]) };
  }

  const adminZoomConfig = /^\/api\/admin\/events\/([^/]+)\/zoom\/config$/.exec(normalized);
  if (adminZoomConfig && method === 'POST') {
    return { handler: 'EVENT_ZOOM_CONFIG', eventId: safeDecodePathSegment(adminZoomConfig[1]) };
  }

  const eventZoomStatus = /^\/api\/events\/([^/]+)\/zoom\/status$/.exec(normalized);
  if (eventZoomStatus && method === 'GET') {
    return { handler: 'EVENT_ZOOM_STATUS', eventId: safeDecodePathSegment(eventZoomStatus[1]) };
  }

  const eventZoomStart = /^\/api\/events\/([^/]+)\/zoom\/start$/.exec(normalized);
  if (eventZoomStart && method === 'POST') {
    return { handler: 'EVENT_ZOOM_START', eventId: safeDecodePathSegment(eventZoomStart[1]) };
  }

  const eventZoomEnd = /^\/api\/events\/([^/]+)\/zoom\/end$/.exec(normalized);
  if (eventZoomEnd && method === 'POST') {
    return { handler: 'EVENT_ZOOM_END', eventId: safeDecodePathSegment(eventZoomEnd[1]) };
  }

  const eventZoomAttendance = /^\/api\/events\/([^/]+)\/zoom\/attendance$/.exec(normalized);
  if (eventZoomAttendance && method === 'POST') {
    return {
      handler: 'EVENT_ZOOM_ATTENDANCE',
      eventId: safeDecodePathSegment(eventZoomAttendance[1]),
    };
  }

  const partRegister = /^\/api\/participant\/quizzes\/([^/]+)\/register$/.exec(normalized);
  if (partRegister && method === 'POST') {
    return { handler: 'PARTICIPANT_REGISTER', quizId: safeDecodePathSegment(partRegister[1]) };
  }

  const partResults = /^\/api\/participant\/quizzes\/([^/]+)\/results$/.exec(normalized);
  if (partResults && method === 'GET') {
    return { handler: 'PARTICIPANT_RESULTS', quizId: safeDecodePathSegment(partResults[1]) };
  }

  const qmControl = /^\/api\/qm\/quizzes\/([^/]+)\/control$/.exec(normalized);
  if (qmControl && method === 'POST') {
    return { handler: 'QM_CONTROL', quizId: safeDecodePathSegment(qmControl[1]) };
  }

  const qmPrepare = /^\/api\/qm\/quizzes\/([^/]+)\/prepare-results$/.exec(normalized);
  if (qmPrepare && method === 'POST') {
    return { handler: 'QM_PREPARE_RESULTS', quizId: safeDecodePathSegment(qmPrepare[1]) };
  }

  const adminDecide = /^\/api\/admin\/reports\/([^/]+)\/decide$/.exec(normalized);
  if (adminDecide && method === 'POST') {
    return { handler: 'ADMIN_DECIDE_REPORT', quizId: safeDecodePathSegment(adminDecide[1]) };
  }

  if (normalized === '/api/integrity/events' && method === 'POST') {
    return { handler: 'INTEGRITY_LOG_EVENT' };
  }

  if (normalized === '/api/integrity/appeals' && method === 'GET') {
    return { handler: 'INTEGRITY_LIST_APPEALS' };
  }

  if (normalized === '/api/integrity/appeals' && method === 'POST') {
    return { handler: 'INTEGRITY_SUBMIT_APPEAL' };
  }

  const resolveAppeal = /^\/api\/integrity\/appeals\/([^/]+)\/resolve$/.exec(normalized);
  if (resolveAppeal && method === 'POST') {
    return {
      handler: 'INTEGRITY_RESOLVE_APPEAL',
      appealId: safeDecodePathSegment(resolveAppeal[1]),
    };
  }

  const adminIntegrityReview = /^\/api\/admin\/integrity\/([^/]+)\/review$/.exec(normalized);
  if (adminIntegrityReview && method === 'POST') {
    return {
      handler: 'ADMIN_REVIEW_INTEGRITY',
      sessionId: safeDecodePathSegment(adminIntegrityReview[1]),
    };
  }

  if (normalized === '/api/admin/security/overview' && method === 'GET') {
    return { handler: 'ADMIN_SECURITY_OVERVIEW' };
  }
  if (normalized === '/api/admin/security/events' && method === 'GET') {
    return { handler: 'ADMIN_SECURITY_EVENTS_LIST' };
  }
  const secEventDetail = /^\/api\/admin\/security\/events\/([^/]+)$/.exec(normalized);
  if (secEventDetail && method === 'GET') {
    return {
      handler: 'ADMIN_SECURITY_EVENT_DETAIL',
      eventId: safeDecodePathSegment(secEventDetail[1]),
    };
  }
  const secEventUpdate = /^\/api\/admin\/security\/events\/([^/]+)\/investigate$/.exec(normalized);
  if (secEventUpdate && method === 'POST') {
    return {
      handler: 'ADMIN_SECURITY_EVENT_UPDATE',
      eventId: safeDecodePathSegment(secEventUpdate[1]),
    };
  }
  if (normalized === '/api/admin/security/honeytokens' && method === 'GET') {
    return { handler: 'ADMIN_SECURITY_HONEYTOKENS_LIST' };
  }
  if (normalized === '/api/admin/security/honeytokens' && method === 'POST') {
    return { handler: 'ADMIN_SECURITY_HONEYTOKENS_CREATE' };
  }
  const htRevoke = /^\/api\/admin\/security\/honeytokens\/([^/]+)\/revoke$/.exec(normalized);
  if (htRevoke && method === 'POST') {
    return {
      handler: 'ADMIN_SECURITY_HONEYTOKENS_REVOKE',
      tokenId: safeDecodePathSegment(htRevoke[1]),
    };
  }
  const htRotate = /^\/api\/admin\/security\/honeytokens\/([^/]+)\/rotate$/.exec(normalized);
  if (htRotate && method === 'POST') {
    return {
      handler: 'ADMIN_SECURITY_HONEYTOKENS_ROTATE',
      tokenId: safeDecodePathSegment(htRotate[1]),
    };
  }
  if (normalized === '/api/admin/security/config' && method === 'GET') {
    return { handler: 'ADMIN_SECURITY_CONFIG_GET' };
  }
  if (normalized === '/api/admin/security/config' && method === 'POST') {
    return { handler: 'ADMIN_SECURITY_CONFIG_UPDATE' };
  }

  if (normalized === '/api/contact' && method === 'POST') {
    return { handler: 'CONTACT_SUBMIT' };
  }

  if (normalized === '/api/admin/contact' && method === 'GET') {
    return { handler: 'ADMIN_CONTACT_LIST' };
  }

  const adminContactReview = /^\/api\/admin\/contact\/([^/]+)\/review$/.exec(normalized);
  if (adminContactReview && method === 'POST') {
    return {
      handler: 'ADMIN_CONTACT_REVIEW',
      messageId: safeDecodePathSegment(adminContactReview[1]),
    };
  }

  const adminContactDelete = /^\/api\/admin\/contact\/([^/]+)\/delete$/.exec(normalized);
  if (adminContactDelete && method === 'POST') {
    return {
      handler: 'ADMIN_CONTACT_DELETE',
      messageId: safeDecodePathSegment(adminContactDelete[1]),
    };
  }

  if (normalized === '/api/team' && method === 'GET') {
    return { handler: 'TEAM_LIST' };
  }

  if (normalized === '/api/admin/team' && method === 'POST') {
    return { handler: 'ADMIN_TEAM_SAVE' };
  }

  if (normalized === '/api/admin/team/reorder' && method === 'POST') {
    return { handler: 'ADMIN_TEAM_REORDER' };
  }

  const adminTeamDelete = /^\/api\/admin\/team\/([^/]+)\/delete$/.exec(normalized);
  if (adminTeamDelete && method === 'POST') {
    return {
      handler: 'ADMIN_TEAM_DELETE',
      memberId: safeDecodePathSegment(adminTeamDelete[1]),
    };
  }

  const adminUserDelete = /^\/api\/admin\/users\/([^/]+)\/delete$/.exec(normalized);
  if (adminUserDelete && method === 'POST') {
    return {
      handler: 'ADMIN_USER_DELETE',
      userId: safeDecodePathSegment(adminUserDelete[1]),
    };
  }

  const adminUserBan = /^\/api\/admin\/users\/([^/]+)\/ban$/.exec(normalized);
  if (adminUserBan && method === 'POST') {
    return {
      handler: 'ADMIN_USER_BAN',
      userId: safeDecodePathSegment(adminUserBan[1]),
    };
  }

  if (normalized === '/api/pii/mobile/encrypt' && method === 'POST') {
    return { handler: 'PII_MOBILE_ENCRYPT' };
  }
  if (normalized === '/api/pii/mobile/update' && method === 'POST') {
    return { handler: 'PII_MOBILE_UPDATE' };
  }
  const piiMasked = /^\/api\/pii\/mobile\/([^/]+)\/masked$/.exec(normalized);
  if (piiMasked && method === 'GET') {
    return { handler: 'PII_MOBILE_MASKED', userId: safeDecodePathSegment(piiMasked[1]) };
  }
  if (normalized === '/api/pii/mobile/reveal' && method === 'POST') {
    return { handler: 'PII_MOBILE_REVEAL' };
  }
  if (normalized === '/api/pii/mobile/lookup' && method === 'POST') {
    return { handler: 'PII_MOBILE_LOOKUP' };
  }
  if (normalized === '/api/pii/mobile/batch-decrypt' && method === 'POST') {
    return { handler: 'PII_MOBILE_BATCH_DECRYPT' };
  }
  if (normalized === '/api/pii/mobile/migrate' && method === 'POST') {
    return { handler: 'PII_MOBILE_MIGRATE' };
  }

  const eventCancel = /^\/api\/participant\/events\/([^/]+)\/cancel$/.exec(normalized);
  if (eventCancel && method === 'POST') {
    return { handler: 'EVENT_CANCEL_REGISTRATION', eventId: safeDecodePathSegment(eventCancel[1]) };
  }

  const adminSaveJoinLink = /^\/api\/admin\/events\/([^/]+)\/join-link$/.exec(normalized);
  if (adminSaveJoinLink && method === 'POST') {
    return { handler: 'EVENT_SAVE_JOIN_LINK', eventId: safeDecodePathSegment(adminSaveJoinLink[1]) };
  }

  const eventGetJoinLink = /^\/api\/events\/([^/]+)\/join-link$/.exec(normalized);
  if (eventGetJoinLink && method === 'GET') {
    return { handler: 'EVENT_GET_JOIN_LINK', eventId: safeDecodePathSegment(eventGetJoinLink[1]) };
  }

  const eventAttendanceList = /^\/api\/events\/([^/]+)\/attendance$/.exec(normalized);
  if (eventAttendanceList && method === 'GET') {
    return { handler: 'EVENT_ATTENDANCE_LIST', eventId: safeDecodePathSegment(eventAttendanceList[1]) };
  }

  const eventAttendanceMark = /^\/api\/events\/([^/]+)\/attendance\/mark$/.exec(normalized);
  if (eventAttendanceMark && method === 'POST') {
    return { handler: 'EVENT_ATTENDANCE_MARK', eventId: safeDecodePathSegment(eventAttendanceMark[1]) };
  }

  const eventAttendanceImport = /^\/api\/events\/([^/]+)\/attendance\/import$/.exec(normalized);
  if (eventAttendanceImport && method === 'POST') {
    return { handler: 'EVENT_ATTENDANCE_IMPORT', eventId: safeDecodePathSegment(eventAttendanceImport[1]) };
  }

  const eventAuditExport = /^\/api\/events\/([^/]+)\/audit-export$/.exec(normalized);
  if (eventAuditExport && method === 'POST') {
    return { handler: 'EVENT_AUDIT_EXPORT', eventId: safeDecodePathSegment(eventAuditExport[1]) };
  }

  if (normalized === '/api/admin/events/validate-coordinators' && method === 'POST') {
    return { handler: 'ADMIN_VALIDATE_COORDINATORS' };
  }

  if (normalized === '/api/d1/health' && method === 'GET') {
    return { handler: 'D1_HEALTH' };
  }
  if (normalized === '/api/admin/d1/status' && method === 'GET') {
    return { handler: 'ADMIN_D1_STATUS' };
  }
  const d1Enroll = /^\/api\/d1\/quizzes\/([^/]+)\/enroll$/.exec(normalized);
  if (d1Enroll && method === 'POST') {
    return { handler: 'D1_ENROLL', quizId: safeDecodePathSegment(d1Enroll[1]) };
  }
  const d1CancelEnroll = /^\/api\/d1\/quizzes\/([^/]+)\/cancel-enrollment$/.exec(normalized);
  if (d1CancelEnroll && method === 'POST') {
    return { handler: 'D1_CANCEL_ENROLLMENT', quizId: safeDecodePathSegment(d1CancelEnroll[1]) };
  }
  const d1Sessions = /^\/api\/d1\/quizzes\/([^/]+)\/sessions$/.exec(normalized);
  if (d1Sessions && method === 'POST') {
    return { handler: 'D1_UPSERT_SESSION', quizId: safeDecodePathSegment(d1Sessions[1]) };
  }
  const d1Join = /^\/api\/d1\/quizzes\/([^/]+)\/sessions\/([^/]+)\/join$/.exec(normalized);
  if (d1Join && method === 'POST') {
    return {
      handler: 'D1_JOIN_SESSION',
      quizId: safeDecodePathSegment(d1Join[1]),
      sessionId: safeDecodePathSegment(d1Join[2]),
    };
  }
  const d1Timer = /^\/api\/d1\/quizzes\/([^/]+)\/sessions\/([^/]+)\/timer$/.exec(normalized);
  if (d1Timer && method === 'POST') {
    return {
      handler: 'D1_ADJUST_TIMER',
      quizId: safeDecodePathSegment(d1Timer[1]),
      sessionId: safeDecodePathSegment(d1Timer[2]),
    };
  }
  const d1Attempt = /^\/api\/d1\/quizzes\/([^/]+)\/sessions\/([^/]+)\/attempt$/.exec(normalized);
  if (d1Attempt && method === 'POST') {
    return {
      handler: 'D1_START_ATTEMPT',
      quizId: safeDecodePathSegment(d1Attempt[1]),
      sessionId: safeDecodePathSegment(d1Attempt[2]),
    };
  }
  const d1Response = /^\/api\/d1\/quizzes\/([^/]+)\/sessions\/([^/]+)\/responses$/.exec(normalized);
  if (d1Response && method === 'POST') {
    return {
      handler: 'D1_SUBMIT_RESPONSE',
      quizId: safeDecodePathSegment(d1Response[1]),
      sessionId: safeDecodePathSegment(d1Response[2]),
    };
  }
  const d1Finalize = /^\/api\/d1\/quizzes\/([^/]+)\/sessions\/([^/]+)\/finalize$/.exec(normalized);
  if (d1Finalize && method === 'POST') {
    return {
      handler: 'D1_FINALIZE_ATTEMPT',
      quizId: safeDecodePathSegment(d1Finalize[1]),
      sessionId: safeDecodePathSegment(d1Finalize[2]),
    };
  }
  const d1CalcResults = /^\/api\/d1\/quizzes\/([^/]+)\/results\/calculate$/.exec(normalized);
  if (d1CalcResults && method === 'POST') {
    return { handler: 'D1_CALCULATE_RESULTS', quizId: safeDecodePathSegment(d1CalcResults[1]) };
  }
  const d1Leaderboard = /^\/api\/d1\/quizzes\/([^/]+)\/leaderboard$/.exec(normalized);
  if (d1Leaderboard && method === 'GET') {
    return { handler: 'D1_LEADERBOARD', quizId: safeDecodePathSegment(d1Leaderboard[1]) };
  }
  const d1MyResult = /^\/api\/d1\/quizzes\/([^/]+)\/my-result$/.exec(normalized);
  if (d1MyResult && method === 'GET') {
    return { handler: 'D1_MY_RESULT', quizId: safeDecodePathSegment(d1MyResult[1]) };
  }
  const d1Export = /^\/api\/d1\/quizzes\/([^/]+)\/results\/export$/.exec(normalized);
  if (d1Export && method === 'GET') {
    return { handler: 'D1_EXPORT_RESULTS', quizId: safeDecodePathSegment(d1Export[1]) };
  }

  return null;
}

export function createWorkerFetchHandler(deps?: WorkerDependencies) {
  return async function handleFetch(request: Request, rawEnv: WorkerEnv): Promise<Response> {
    const env: WorkerEnv = {
      ...rawEnv,
      ...deps?.envOverride,
    };

    let corsHeaders: Record<string, string> = {};
    try {
      if (request.method === 'OPTIONS') {
        const cors = resolveCorsHeaders(request, env);
        if (!cors.originAllowed) {
          return jsonResponse({ error: 'Origin is not permitted by CORS policy.' }, 403, cors.headers);
        }
        return new Response(null, {
          status: 204,
          headers: {
            ...cors.headers,
            'Cache-Control': 'no-store',
          },
        });
      }

      corsHeaders = {
        ...assertAllowedOrigin(request, env),
        'X-Request-Id': createRequestId(request),
      };
      const requestId = corsHeaders['X-Request-Id'];

      const url = new URL(request.url);
      const allowLocalForwardedIp = env.ALLOW_LOCAL_FORWARDED_IP === 'true';
      const nowForRecon = deps?.nowFn ? deps.nowFn() : Date.now();
      const decoy = matchDecoyEndpoint(url.pathname);
      if (decoy) {
        const reconStore = deps?.storeFactory ? deps.storeFactory(env) : undefined;
        const decision = await recordDecoyHit({
          request,
          decoy,
          now: nowForRecon,
          store: reconStore,
          allowLocalForwardedIp,
        });

        const adaptiveCfg = await loadAdaptiveSecurityConfig(reconStore, env, nowForRecon);
        const candidateToken = adaptiveCfg.honeytokenDetectionEnabled
          ? extractCandidateHoneytoken(request, url)
          : null;

        let adaptiveOutcome: { shouldBlock: boolean; retryAfterSeconds: number } = {
          shouldBlock: false,
          retryAfterSeconds: 0,
        };
        if (candidateToken && reconStore) {
          const check = await validateHoneytoken({
            store: reconStore,
            env,
            candidateToken,
            now: nowForRecon,
          });
          adaptiveOutcome = await recordAdaptiveSecurityEvent({
            store: reconStore,
            env,
            request,
            requestId,
            eventType: check.matched ? 'HONEYTOKEN_TRIGGERED' : 'DECOY_ENDPOINT_HIT',
            detectionMethod: check.matched ? 'HONEYTOKEN_VALIDATION' : 'DECOY_ROUTE_MATCH',
            endpointCategory: classifyDecoyEndpointCategory(decoy.path),
            endpointId: decoy.id,
            now: nowForRecon,
            tokenRecord: check.token,
            tokenStatus: check.effectiveStatus,
            bypassCooldown: check.matched,
            allowLocalForwardedIp,
          });
        } else {
          adaptiveOutcome = await recordAdaptiveSecurityEvent({
            store: reconStore,
            env,
            request,
            requestId,
            eventType: 'DECOY_ENDPOINT_HIT',
            detectionMethod: 'DECOY_ROUTE_MATCH',
            endpointCategory: classifyDecoyEndpointCategory(decoy.path),
            endpointId: decoy.id,
            now: nowForRecon,
            allowLocalForwardedIp,
          });
        }

        if (decision.throttled || adaptiveOutcome.shouldBlock) {
          const retryAfter = Math.max(
            RECON_LIMITS.retryAfterSeconds,
            adaptiveOutcome.retryAfterSeconds || 0
          );
          return jsonResponse(
            { error: 'Too many requests. Please try again later.' },
            429,
            { ...corsHeaders, 'Retry-After': String(retryAfter) }
          );
        }
        // Always return generic decoy response so token validity is never disclosed.
        return jsonResponse({ error: decoy.responseMessage }, decoy.responseStatus, corsHeaders);
      }

      const route = matchPath(url.pathname, request.method.toUpperCase());

      if (!route) {
        const reconStore = deps?.storeFactory ? deps.storeFactory(env) : undefined;
        const decision = await recordUnknownRouteProbe({
          request,
          pathname: url.pathname,
          now: nowForRecon,
          store: reconStore,
          allowLocalForwardedIp,
        });
        if (decision.alerted) {
          await recordAdaptiveSecurityEvent({
            store: reconStore,
            env,
            request,
            requestId,
            eventType: 'ENDPOINT_ENUMERATION_DETECTED',
            detectionMethod: 'ENUMERATION_HEURISTIC',
            endpointCategory: 'UNKNOWN',
            endpointId: 'unknown_route_probe',
            now: nowForRecon,
            extraMetadata: {
              distinctPaths: decision.logEntry?.distinctPaths,
              countInWindow: decision.logEntry?.countInWindow,
            },
            allowLocalForwardedIp,
          });
        }
        if (decision.throttled) {
          return jsonResponse(
            { error: 'Too many requests. Please try again later.' },
            429,
            { ...corsHeaders, 'Retry-After': String(RECON_LIMITS.retryAfterSeconds) }
          );
        }
        throw new WorkerHttpError('Requested API route was not found.', 404);
      }

      if (route.handler === 'HEALTH') {
        return jsonResponse(
          {
            status: 'ok',
            service: 'ima-msn-quiz-api',
            zeroCostWorker: true,
          },
          200,
          corsHeaders
        );
      }

      if (route.handler === 'HEALTH_READY') {
        const expectedSecret =
          typeof env.WORKER_HEALTH_CHECK_SECRET === 'string'
            ? env.WORKER_HEALTH_CHECK_SECRET
            : '';
        const providedSecret = request.headers.get('X-Health-Check-Secret') ?? '';
        if (!expectedSecret || !providedSecret || !timingSafeEqual(providedSecret, expectedSecret)) {
          return jsonResponse({ error: 'Unauthorized.' }, 401, corsHeaders);
        }

        try {
          if (deps?.storeFactory) {
            const store = deps.storeFactory(env);
            await store.queryCollection('users', [], { limit: 1 });
          } else {
            assertWorkerFirestoreConfig(env);
            await getGoogleAccessToken(env, deps?.fetchFn);
            const store = createFirestoreRestStore(env, deps?.fetchFn);
            await store.queryCollection('users', [], { limit: 1 });
          }
          if (env.QUIZ_DB) {
            const d1 = await checkQuizD1Health(env.QUIZ_DB, { mode: resolveQuizDbMode(env) });
            return jsonResponse(
              { status: d1.ok ? 'ready' : 'not_ready', d1 },
              d1.ok ? 200 : 503,
              corsHeaders
            );
          }
          return jsonResponse({ status: 'ready' }, 200, corsHeaders);
        } catch (err) {
          if (err instanceof WorkerHttpError) {
            const code = err.code ?? 'FIRESTORE_READINESS_FAILED';
            const status = err.status >= 400 && err.status < 600 ? err.status : 503;
            console.error('[health-ready]', JSON.stringify({ code, status }));
            return jsonResponse(
              {
                status: 'not_ready',
                code,
                error: err.message,
              },
              status,
              corsHeaders
            );
          }
          console.error(
            '[health-ready]',
            JSON.stringify({ code: 'FIRESTORE_READINESS_FAILED', status: 503 })
          );
          return jsonResponse(
            {
              status: 'not_ready',
              code: 'FIRESTORE_READINESS_FAILED',
              error: 'Firestore readiness check failed.',
            },
            503,
            corsHeaders
          );
        }
      }

      if (route.handler === 'D1_HEALTH') {
        const expectedSecret =
          typeof env.WORKER_HEALTH_CHECK_SECRET === 'string'
            ? env.WORKER_HEALTH_CHECK_SECRET
            : '';
        const providedSecret = request.headers.get('X-Health-Check-Secret') ?? '';
        if (expectedSecret && providedSecret && timingSafeEqual(providedSecret, expectedSecret)) {
          const data = await handleD1HealthCheck({ env, includeCounts: true });
          return jsonResponse(data, 200, corsHeaders);
        }
        // Otherwise require Global Admin Bearer auth (handled below via authenticateRequest)
      }

      const now = deps?.nowFn ? deps.nowFn() : Date.now();
      const nowSec = Math.floor(now / 1000);
      const store = deps?.storeFactory
        ? deps.storeFactory(env)
        : createFirestoreRestStore(env, deps?.fetchFn);

      if (route.handler === 'TEAM_LIST') {
        const cacheKey = `${env.FIREBASE_PROJECT_ID}:${env.FIREBASE_DATABASE_ID}`;
        const data = await handleListPublicTeamMembers({ store, cacheKey });
        return jsonResponse(data, 200, {
          ...corsHeaders,
          'Cache-Control': 'public, max-age=0, must-revalidate',
        });
      }

      if (route.handler === 'CONTACT_SUBMIT') {
        let optionalActor: AuthenticatedActor | null = null;
        if (request.headers.get('Authorization')?.trim()) {
          try {
            optionalActor = await authenticateRequest(
              request,
              env,
              store,
              deps?.resolvePublicKey,
              nowSec
            );
          } catch {
            // Public endpoint: ignore expired/invalid optional tokens without trusting client identity
            optionalActor = null;
          }
        }
        const body = await readJsonBody(request);
        const data = await handleSubmitContactMessage({
          store,
          request,
          actor: optionalActor,
          body,
          now,
          allowLocalForwardedIp,
        });
        return jsonResponse(data, 200, corsHeaders);
      }

      const actor = await authenticateRequest(
        request,
        env,
        store,
        deps?.resolvePublicKey,
        nowSec
      );

      // Temporary scoped containment check (inactive in default MONITOR-ONLY mode).
      const adaptiveConfig = await loadAdaptiveSecurityConfig(store, env, now);
      if (!adaptiveConfig.monitorOnly && adaptiveConfig.autoContainmentEnabled) {
        const clientKeyHash = await hashClientKey(request, actor.uid, allowLocalForwardedIp);
        const cooldown = getActiveCooldown(clientKeyHash, now);
        if (cooldown && !route.handler.startsWith('ADMIN_SECURITY_')) {
          const retryAfter = Math.max(1, Math.ceil((cooldown.expiresAt - now) / 1000));
          return jsonResponse(
            { error: 'Temporary request cooldown active. Please retry shortly.' },
            429,
            { ...corsHeaders, 'Retry-After': String(retryAfter) }
          );
        }
      }

      // Monitor synthetic server-side canary identifiers and high-cardinality scraping.
      const routeResourceId =
        'quizId' in route
          ? route.quizId
          : 'userId' in route
            ? route.userId
            : 'sessionId' in route
              ? route.sessionId
              : 'appealId' in route
                ? route.appealId
                : 'messageId' in route
                  ? route.messageId
                  : 'memberId' in route
                    ? route.memberId
                    : undefined;
      if (routeResourceId) {
        if (isSyntheticCanaryId(routeResourceId)) {
          await recordCanaryHit({
            request,
            endpointId: route.handler,
            now,
            store,
            actorUid: actor.uid,
            allowLocalForwardedIp,
          });
          await recordAdaptiveSecurityEvent({
            store,
            env,
            request,
            requestId,
            eventType: 'CANARY_ACCESS_ATTEMPT',
            detectionMethod: 'CANARY_ID_MATCH',
            endpointCategory: route.handler.startsWith('ADMIN_') ? 'ADMIN_API' : 'EXAM_API',
            endpointId: route.handler,
            now,
            actorUid: actor.uid,
            actorRole: actor.role,
            allowLocalForwardedIp,
          });
          return jsonResponse({ error: 'Requested resource was not found.' }, 404, corsHeaders);
        }
        await recordResourceAccess({
          request,
          endpointId: route.handler,
          resourceId: routeResourceId,
          actorUid: actor.uid,
          now,
          store,
          allowLocalForwardedIp,
        });
      }

      await observeEndpointBehavior({
        store,
        env,
        request,
        requestId,
        url,
        handler: route.handler,
        actorUid: actor.uid,
        actorRole: actor.role,
        now,
        allowLocalForwardedIp,
      });

      switch (route.handler) {
        case 'EXAM_START': {
          const body = await readJsonBody(request);
          const data = await handleStartExam({ store, actor, quizId: route.quizId, body, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'EXAM_OPEN_QUESTION': {
          const body = await readJsonBody(request);
          const data = await handleOpenExamQuestion({
            store,
            actor,
            quizId: route.quizId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'EXAM_ANSWER': {
          const body = await readJsonBody(request);
          const data = await handleSubmitExamAnswer({
            store,
            actor,
            quizId: route.quizId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'EXAM_SUBMIT': {
          const body = await readJsonBody(request);
          const data = await handleSubmitExamSession({
            store,
            actor,
            quizId: route.quizId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'LIVE_JOIN': {
          const body = await readJsonBody(request);
          const data = await handleJoinLiveQuiz({ store, actor, quizId: route.quizId, body, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'LIVE_ANSWER': {
          const body = await readJsonBody(request);
          const data = await handleSubmitLiveAnswer({
            store,
            actor,
            quizId: route.quizId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'LIVE_HOST_ACTION': {
          const body = await readJsonBody(request);
          const data = await handleLiveHostAction({
            store,
            actor,
            quizId: route.quizId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'LIVE_ZOOM_SIGNATURE': {
          const body = await readJsonBody(request);
          const data = await handleCreateZoomSignature({
            store,
            env,
            actor,
            quizId: route.quizId,
            body,
            fetchFn: deps?.fetchFn,
            now,
          });
          return jsonResponse(data, 200, {
            ...corsHeaders,
            'Cache-Control': 'no-store',
          });
        }
        case 'EVENT_ZOOM_CONFIG': {
          const body = await readJsonBody(request);
          const data = await handleConfigureEventZoom({
            store,
            env,
            actor,
            eventId: route.eventId,
            body,
            fetchFn: deps?.fetchFn,
            now,
          });
          return jsonResponse(data, 200, {
            ...corsHeaders,
            'Cache-Control': 'no-store',
          });
        }
        case 'EVENT_ZOOM_STATUS': {
          const data = await handleGetEventZoomStatus({
            store,
            env,
            actor,
            eventId: route.eventId,
          });
          return jsonResponse(data, 200, {
            ...corsHeaders,
            'Cache-Control': 'no-store',
          });
        }
        case 'EVENT_ZOOM_START': {
          const body = await readJsonBody(request);
          const data = await handleStartEventZoomSession({
            store,
            env,
            actor,
            eventId: route.eventId,
            body,
            fetchFn: deps?.fetchFn,
            now,
          });
          return jsonResponse(data, 200, {
            ...corsHeaders,
            'Cache-Control': 'no-store',
          });
        }
        case 'EVENT_ZOOM_END': {
          const data = await handleEndEventZoomSession({
            store,
            env,
            actor,
            eventId: route.eventId,
            fetchFn: deps?.fetchFn,
            now,
          });
          return jsonResponse(data, 200, {
            ...corsHeaders,
            'Cache-Control': 'no-store',
          });
        }
        case 'EVENT_ZOOM_ATTENDANCE': {
          const body = await readJsonBody(request);
          const data = await handleRecordZoomAttendanceEvent({
            store,
            actor,
            eventId: route.eventId,
            body,
            now,
          });
          return jsonResponse(data, 200, {
            ...corsHeaders,
            'Cache-Control': 'no-store',
          });
        }
        case 'PARTICIPANT_REGISTER': {
          const body = await readJsonBody(request);
          const data = await handleRegisterForQuiz({
            store,
            env,
            actor,
            quizId: route.quizId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'PARTICIPANT_RESULTS': {
          const data = await handleGetParticipantResults({
            store,
            actor,
            quizId: route.quizId,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'QM_CONTROL': {
          const body = await readJsonBody(request);
          const data = await handleControlQuiz({ store, actor, quizId: route.quizId, body, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'QM_PREPARE_RESULTS': {
          const data = await handlePrepareQuizResults({ store, actor, quizId: route.quizId, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_DECIDE_REPORT': {
          const body = await readJsonBody(request);
          const data = await handleDecideQuizReport({
            store,
            actor,
            quizId: route.quizId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'INTEGRITY_LOG_EVENT': {
          const body = await readJsonBody(request);
          const data = await handleLogIntegrityEvent({ store, actor, body, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'INTEGRITY_LIST_APPEALS': {
          const data = await handleListQuizAppeals({ store, actor, url });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'INTEGRITY_SUBMIT_APPEAL': {
          const body = await readJsonBody(request);
          const data = await handleSubmitAppeal({ store, actor, body, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'INTEGRITY_RESOLVE_APPEAL': {
          const body = await readJsonBody(request);
          const data = await handleResolveAppeal({
            store,
            actor,
            appealId: route.appealId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_REVIEW_INTEGRITY': {
          const body = await readJsonBody(request);
          const data = await handleAdminReviewIntegritySession({
            store,
            actor,
            sessionId: route.sessionId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_SECURITY_OVERVIEW': {
          const data = await handleGetSecurityOverview({ store, env, actor, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_SECURITY_EVENTS_LIST': {
          const data = await handleListSecurityEvents({ store, actor, url });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_SECURITY_EVENT_DETAIL': {
          const data = await handleGetSecurityEventDetail({
            store,
            actor,
            eventId: route.eventId,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_SECURITY_EVENT_UPDATE': {
          const body = await readJsonBody(request);
          const data = await handleUpdateSecurityEvent({
            store,
            actor,
            eventId: route.eventId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_SECURITY_HONEYTOKENS_LIST': {
          const data = await handleListHoneytokens({ store, actor, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_SECURITY_HONEYTOKENS_CREATE': {
          const body = await readJsonBody(request);
          const data = await handleCreateHoneytoken({ store, env, actor, body, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_SECURITY_HONEYTOKENS_REVOKE': {
          const data = await handleRevokeHoneytoken({
            store,
            actor,
            tokenId: route.tokenId,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_SECURITY_HONEYTOKENS_ROTATE': {
          const data = await handleRotateHoneytoken({
            store,
            env,
            actor,
            tokenId: route.tokenId,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_SECURITY_CONFIG_GET': {
          const data = await handleGetSecurityConfig({ store, env, actor, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_SECURITY_CONFIG_UPDATE': {
          const body = await readJsonBody(request);
          const data = await handleUpdateSecurityConfig({ store, env, actor, body, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_CONTACT_LIST': {
          const data = await handleListContactMessages({
            store,
            actor,
            url,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_CONTACT_REVIEW': {
          const body = await readJsonBody(request);
          const data = await handleReviewContactMessage({
            store,
            actor,
            messageId: route.messageId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_CONTACT_DELETE': {
          const data = await handleDeleteContactMessage({
            store,
            actor,
            messageId: route.messageId,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_TEAM_SAVE': {
          const body = await readJsonBody(request);
          const data = await handleSaveTeamMember({
            store,
            actor,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_TEAM_REORDER': {
          const body = await readJsonBody(request);
          const data = await handleReorderTeamMembers({
            store,
            actor,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_TEAM_DELETE': {
          const data = await handleDeleteTeamMember({
            store,
            actor,
            memberId: route.memberId,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'PII_MOBILE_ENCRYPT':
        case 'PII_MOBILE_UPDATE': {
          const body = await readJsonBody(request);
          const data = await handleEncryptOrUpdateMobile({ store, env, actor, body, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'PII_MOBILE_MASKED': {
          const data = await handleGetMaskedMobile({ store, actor, userId: route.userId, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'PII_MOBILE_REVEAL': {
          const body = await readJsonBody(request);
          const data = await handleRevealMobile({ store, env, actor, body, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'PII_MOBILE_LOOKUP': {
          const body = await readJsonBody(request);
          const data = await handleLookupByExactMobile({ store, env, actor, body, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'PII_MOBILE_BATCH_DECRYPT': {
          const body = await readJsonBody(request);
          const data = await handleBatchDecryptMobiles({ store, env, actor, body, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'PII_MOBILE_MIGRATE': {
          const body = await readJsonBody(request);
          const data = await handleMigrateMobilePii({ store, env, actor, body, now });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_USER_DELETE': {
          const body = await readJsonBody(request);
          const data = await handleAdminDeleteUser({
            store,
            env,
            actor,
            userId: route.userId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_USER_BAN': {
          const body = await readJsonBody(request);
          const data = await handleAdminBanOrUnbanUser({
            store,
            env,
            actor,
            userId: route.userId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'EVENT_CANCEL_REGISTRATION': {
          const data = await handleCancelEventRegistration({
            store,
            actor,
            eventId: route.eventId,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'EVENT_SAVE_JOIN_LINK': {
          const body = await readJsonBody(request);
          const data = await handleSaveWebinarJoinLink({
            store,
            actor,
            eventId: route.eventId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'EVENT_GET_JOIN_LINK': {
          const data = await handleGetWebinarJoinLink({
            store,
            actor,
            eventId: route.eventId,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'EVENT_ATTENDANCE_LIST': {
          const data = await handleListEventAttendance({
            store,
            actor,
            eventId: route.eventId,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'EVENT_ATTENDANCE_MARK': {
          const body = await readJsonBody(request);
          const data = await handleMarkWebinarAttendance({
            store,
            actor,
            eventId: route.eventId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'EVENT_ATTENDANCE_IMPORT': {
          const body = await readJsonBody(request);
          const data = await handleImportWebinarAttendance({
            store,
            actor,
            eventId: route.eventId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'EVENT_AUDIT_EXPORT': {
          const body = await readJsonBody(request);
          const data = await handleAuditExportAction({
            store,
            actor,
            eventId: route.eventId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'ADMIN_VALIDATE_COORDINATORS': {
          const body = await readJsonBody(request);
          const data = await handleValidateEventCoordinators({
            store,
            actor,
            body,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'D1_HEALTH': {
          // Reached only when X-Health-Check-Secret was not matched; requires Global Admin
          const status = await handleAdminD1Status({ env, actor });
          if (!status.bound || !status.ok) {
            return jsonResponse({ status: 'not_ready', ...status }, 503, corsHeaders);
          }
          return jsonResponse({ status: 'ready', ...status }, 200, corsHeaders);
        }
        case 'ADMIN_D1_STATUS': {
          const data = await handleAdminD1Status({ env, actor });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'D1_ENROLL': {
          const body = await readJsonBody(request);
          const data = await handleD1Enroll({
            env,
            store,
            actor,
            quizId: route.quizId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'D1_CANCEL_ENROLLMENT': {
          const data = await handleD1CancelEnrollment({
            env,
            actor,
            quizId: route.quizId,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'D1_UPSERT_SESSION': {
          const body = await readJsonBody(request);
          const data = await handleD1UpsertSession({
            env,
            store,
            actor,
            quizId: route.quizId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'D1_JOIN_SESSION': {
          const body = await readJsonBody(request);
          const data = await handleD1JoinSession({
            env,
            store,
            actor,
            quizId: route.quizId,
            sessionId: route.sessionId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'D1_ADJUST_TIMER': {
          const body = await readJsonBody(request);
          const data = await handleD1AdjustTimer({
            env,
            store,
            actor,
            quizId: route.quizId,
            sessionId: route.sessionId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'D1_START_ATTEMPT': {
          const data = await handleD1StartOrRecoverAttempt({
            env,
            store,
            actor,
            quizId: route.quizId,
            sessionId: route.sessionId,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'D1_SUBMIT_RESPONSE': {
          const body = await readJsonBody(request);
          const data = await handleD1SubmitResponse({
            env,
            actor,
            quizId: route.quizId,
            sessionId: route.sessionId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'D1_FINALIZE_ATTEMPT': {
          const body = await readJsonBody(request);
          const data = await handleD1FinalizeAttempt({
            env,
            actor,
            quizId: route.quizId,
            sessionId: route.sessionId,
            body,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'D1_CALCULATE_RESULTS': {
          const data = await handleD1CalculateResults({
            env,
            store,
            actor,
            quizId: route.quizId,
            now,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'D1_LEADERBOARD': {
          const data = await handleD1Leaderboard({
            env,
            store,
            actor,
            quizId: route.quizId,
            url,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'D1_MY_RESULT': {
          const data = await handleD1MyResult({
            env,
            store,
            actor,
            quizId: route.quizId,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
        case 'D1_EXPORT_RESULTS': {
          const data = await handleD1ExportResults({
            env,
            store,
            actor,
            quizId: route.quizId,
          });
          return jsonResponse(data, 200, corsHeaders);
        }
      }
    } catch (err) {
      return errorResponse(err, corsHeaders);
    }
  };
}
