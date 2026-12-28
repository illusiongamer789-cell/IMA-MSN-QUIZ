// ============================================================================
// ADMIN SECURITY CENTRE HANDLERS (GLOBAL / NATIONAL & SUPER ADMIN ONLY)
// Zero plaintext honeytoken persistence or exposure after creation.
// Every administrative action is written atomically to `audit_logs`.
// ============================================================================

import {
  DEFAULT_ADAPTIVE_SECURITY_THRESHOLDS,
  DEFAULT_ADAPTIVE_SECURITY_WEIGHTS,
  type AdaptiveSecurityConfig,
  type AdaptiveSecurityOverviewStats,
  type HoneytokenDecoyType,
  type PublicHoneytokenView,
  type SecurityEventRecord,
  type SecurityInvestigationStatus,
  type SecuritySeverity,
  type StoredHoneytokenRecord,
} from '../../../shared/adaptiveSecurity';
import {
  countActiveCooldowns,
  generateHoneytoken,
  invalidateAdaptiveConfigCache,
  loadAdaptiveSecurityConfig,
  sanitizeHoneytokenView,
} from '../security/adaptiveSecurity';
import type { AuthenticatedActor, FirestoreStore, WorkerEnv } from '../types';
import { WorkerHttpError } from '../utils/errors';
import {
  assertGlobalAdmin,
  assertValidDocId,
  buildAuditLogOp,
  genId,
  stripUndefined,
} from '../utils/helpers';

const ALLOWED_DECOY_TYPES = new Set<HoneytokenDecoyType>([
  'ADMIN_EXPORT_API',
  'INTERNAL_CONFIG_API',
  'QUESTION_BANK_DECOY',
  'CRAWLER_HONEYPOT_HEADER',
  'BACKUP_ENDPOINT_DECOY',
]);

const ALLOWED_INVESTIGATION_STATUSES = new Set<SecurityInvestigationStatus>([
  'OPEN',
  'INVESTIGATING',
  'RESOLVED',
  'FALSE_POSITIVE',
]);

const ALLOWED_SEVERITIES = new Set<SecuritySeverity>([
  'INFORMATIONAL',
  'LOW',
  'MEDIUM',
  'HIGH',
  'CRITICAL',
]);

const MS_DAY = 24 * 60 * 60 * 1000;

export async function handleGetSecurityOverview(params: {
  store: FirestoreStore;
  env: WorkerEnv;
  actor: AuthenticatedActor;
  now: number;
}): Promise<AdaptiveSecurityOverviewStats> {
  assertGlobalAdmin(params.actor);

  const [config, eventsDocs, tokenDocs] = await Promise.all([
    loadAdaptiveSecurityConfig(params.store, params.env, params.now),
    params.store.queryCollection<SecurityEventRecord>('security_events', [], { limit: 300 }),
    params.store.queryCollection<StoredHoneytokenRecord>('security_honeytokens', [], { limit: 100 }),
  ]);

  const cutoff24h = params.now - MS_DAY;
  const cutoff7d = params.now - 7 * MS_DAY;

  let totalEvents24h = 0;
  let totalEvents7d = 0;
  let honeytokenTriggers24h = 0;
  let suspiciousRequests24h = 0;
  let highOrCritical24h = 0;
  let openInvestigationsCount = 0;
  const severityCounts: Record<SecuritySeverity, number> = {
    INFORMATIONAL: 0,
    LOW: 0,
    MEDIUM: 0,
    HIGH: 0,
    CRITICAL: 0,
  };

  for (const doc of eventsDocs) {
    const e = doc.data;
    if (e.investigationStatus === 'OPEN' || e.investigationStatus === 'INVESTIGATING') {
      openInvestigationsCount += 1;
    }
    if (e.timestamp >= cutoff7d) {
      totalEvents7d += 1;
      if (e.severity in severityCounts) {
        severityCounts[e.severity] += 1;
      }
    }
    if (e.timestamp >= cutoff24h) {
      totalEvents24h += 1;
      if (e.eventType === 'HONEYTOKEN_TRIGGERED') {
        honeytokenTriggers24h += 1;
      }
      if (
        e.severity === 'MEDIUM' ||
        e.severity === 'HIGH' ||
        e.severity === 'CRITICAL'
      ) {
        suspiciousRequests24h += 1;
      }
      if (e.severity === 'HIGH' || e.severity === 'CRITICAL') {
        highOrCritical24h += 1;
      }
    }
  }

  let activeHoneytokens = 0;
  for (const doc of tokenDocs) {
    const t = doc.data;
    const isExpired = typeof t.expiresAt === 'number' && t.expiresAt <= params.now;
    if (t.status === 'ACTIVE' && !isExpired) {
      activeHoneytokens += 1;
    }
  }

  return {
    totalEvents24h,
    totalEvents7d,
    honeytokenTriggers24h,
    suspiciousRequests24h,
    highOrCritical24h,
    openInvestigationsCount,
    activeContainmentCount: countActiveCooldowns(params.now),
    activeHoneytokens,
    severityCounts,
    config,
  };
}

export async function handleListSecurityEvents(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  url: URL;
}): Promise<{
  items: SecurityEventRecord[];
  nextCursor: string | null;
  hasMore: boolean;
}> {
  assertGlobalAdmin(params.actor);

  const severity = (params.url.searchParams.get('severity') ?? '').trim().toUpperCase();
  const eventType = (params.url.searchParams.get('eventType') ?? '').trim().toUpperCase();
  const status = (params.url.searchParams.get('status') ?? '').trim().toUpperCase();
  const fromMs = Number(params.url.searchParams.get('from') ?? '0');
  const toMs = Number(params.url.searchParams.get('to') ?? '0');
  const rawLimit = Number(params.url.searchParams.get('limit') ?? '25');
  const pageLimit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 25;
  const cursor = (params.url.searchParams.get('cursor') ?? '').trim() || null;

  const docs = await params.store.queryCollection<SecurityEventRecord>('security_events', [], {
    limit: 300,
  });

  const filtered = docs
    .map((d) => d.data)
    .filter((e) => {
      if (severity && ALLOWED_SEVERITIES.has(severity as SecuritySeverity) && e.severity !== severity) {
        return false;
      }
      if (eventType && e.eventType !== eventType) {
        return false;
      }
      if (
        status &&
        ALLOWED_INVESTIGATION_STATUSES.has(status as SecurityInvestigationStatus) &&
        e.investigationStatus !== status
      ) {
        return false;
      }
      if (Number.isFinite(fromMs) && fromMs > 0 && e.timestamp < fromMs) {
        return false;
      }
      if (Number.isFinite(toMs) && toMs > 0 && e.timestamp > toMs) {
        return false;
      }
      return true;
    })
    .sort((a, b) => b.timestamp - a.timestamp || b.eventId.localeCompare(a.eventId));

  let startIndex = 0;
  if (cursor) {
    const idx = filtered.findIndex((item) => item.eventId === cursor);
    if (idx >= 0) startIndex = idx + 1;
  }

  const items = filtered.slice(startIndex, startIndex + pageLimit);
  const hasMore = startIndex + pageLimit < filtered.length;

  return {
    items,
    nextCursor: hasMore && items.length > 0 ? items[items.length - 1].eventId : null,
    hasMore,
  };
}

export async function handleGetSecurityEventDetail(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  eventId: string;
}): Promise<{
  event: SecurityEventRecord;
  relatedEvents: SecurityEventRecord[];
}> {
  assertGlobalAdmin(params.actor);
  assertValidDocId(params.eventId, 'Event ID');

  const snap = await params.store.getDoc<SecurityEventRecord>(`security_events/${params.eventId}`);
  if (!snap) {
    throw new WorkerHttpError('Security event not found.', 404);
  }

  const relatedDocs = await params.store.queryCollection<SecurityEventRecord>(
    'security_events',
    [{ field: 'clientKeyHash', op: 'EQUAL', value: snap.data.clientKeyHash }],
    { limit: 25 }
  );

  const relatedEvents = relatedDocs
    .map((d) => d.data)
    .filter((e) => e.eventId !== snap.data.eventId)
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 12);

  return { event: snap.data, relatedEvents };
}

export async function handleUpdateSecurityEvent(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  eventId: string;
  body: Record<string, unknown>;
  now: number;
}): Promise<{ event: SecurityEventRecord }> {
  assertGlobalAdmin(params.actor);
  assertValidDocId(params.eventId, 'Event ID');

  const snap = await params.store.getDoc<SecurityEventRecord>(`security_events/${params.eventId}`);
  if (!snap) {
    throw new WorkerHttpError('Security event not found.', 404);
  }

  const rawStatus =
    typeof params.body.investigationStatus === 'string'
      ? params.body.investigationStatus.trim().toUpperCase()
      : snap.data.investigationStatus;
  if (!ALLOWED_INVESTIGATION_STATUSES.has(rawStatus as SecurityInvestigationStatus)) {
    throw new WorkerHttpError(
      'Invalid investigation status. Use OPEN, INVESTIGATING, RESOLVED, or FALSE_POSITIVE.',
      400
    );
  }
  const status = rawStatus as SecurityInvestigationStatus;

  const notes =
    typeof params.body.investigationNotes === 'string'
      ? params.body.investigationNotes.trim().slice(0, 1500)
      : snap.data.investigationNotes ?? '';

  const updated: SecurityEventRecord = stripUndefined({
    ...snap.data,
    investigationStatus: status,
    investigationNotes: notes,
    investigatedBy: params.actor.uid,
    investigatedByName: params.actor.user.fullName,
    investigatedAt: params.now,
  });

  await params.store.batchWrite([
    {
      type: 'patch',
      path: `security_events/${params.eventId}`,
      data: stripUndefined({
        investigationStatus: status,
        investigationNotes: notes,
        investigatedBy: params.actor.uid,
        investigatedByName: params.actor.user.fullName,
        investigatedAt: params.now,
      }),
    },
    buildAuditLogOp({
      actorId: params.actor.uid,
      actorName: params.actor.user.fullName,
      actorRole: params.actor.role,
      action: 'SECURITY_EVENT_UPDATED',
      targetType: 'SYSTEM',
      targetId: params.eventId,
      summary: `Updated security event ${params.eventId} status to ${status}.`,
      metadata: {
        status,
        hasNotes: Boolean(notes),
      },
      now: params.now,
    }),
  ]);

  return { event: updated };
}

export async function handleListHoneytokens(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  now: number;
}): Promise<{
  tokens: PublicHoneytokenView[];
  recentTriggers: SecurityEventRecord[];
}> {
  assertGlobalAdmin(params.actor);

  const [tokenDocs, triggerDocs] = await Promise.all([
    params.store.queryCollection<StoredHoneytokenRecord>('security_honeytokens', [], { limit: 100 }),
    params.store.queryCollection<SecurityEventRecord>(
      'security_events',
      [{ field: 'eventType', op: 'EQUAL', value: 'HONEYTOKEN_TRIGGERED' }],
      { limit: 50 }
    ),
  ]);

  const tokens = tokenDocs
    .map((d) => {
      const rec = d.data;
      const effectiveStatus =
        rec.status === 'ACTIVE' && typeof rec.expiresAt === 'number' && rec.expiresAt <= params.now
          ? 'EXPIRED'
          : rec.status;
      return sanitizeHoneytokenView({ ...rec, status: effectiveStatus });
    })
    .sort((a, b) => b.createdAt - a.createdAt);

  const recentTriggers = triggerDocs
    .map((d) => d.data)
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 25);

  return { tokens, recentTriggers };
}

export async function handleCreateHoneytoken(params: {
  store: FirestoreStore;
  env: WorkerEnv;
  actor: AuthenticatedActor;
  body: Record<string, unknown>;
  now: number;
}): Promise<{
  token: PublicHoneytokenView;
  oneTimePlaintextToken: string;
}> {
  assertGlobalAdmin(params.actor);

  const label = typeof params.body.label === 'string' ? params.body.label.trim().slice(0, 120) : '';
  if (label.length < 3) {
    throw new WorkerHttpError('Provide a descriptive label (at least 3 characters).', 400);
  }

  const rawType =
    typeof params.body.decoyType === 'string'
      ? params.body.decoyType.trim().toUpperCase()
      : 'INTERNAL_CONFIG_API';
  if (!ALLOWED_DECOY_TYPES.has(rawType as HoneytokenDecoyType)) {
    throw new WorkerHttpError('Unsupported decoy type.', 400);
  }
  const decoyType = rawType as HoneytokenDecoyType;

  const notes = typeof params.body.notes === 'string' ? params.body.notes.trim().slice(0, 500) : undefined;

  let expiresAt: number | undefined;
  if (params.body.expiresInDays !== undefined && params.body.expiresInDays !== null && params.body.expiresInDays !== '') {
    const days = Number(params.body.expiresInDays);
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      throw new WorkerHttpError('Expiry must be between 1 and 365 days.', 400);
    }
    expiresAt = params.now + Math.floor(days) * MS_DAY;
  }

  const { plaintextToken, tokenHash, tokenHint } = await generateHoneytoken(params.env);
  const tokenId = genId('htok');

  const stored: StoredHoneytokenRecord = stripUndefined({
    tokenId,
    label,
    decoyType,
    tokenHash,
    tokenHint,
    status: 'ACTIVE',
    createdAt: params.now,
    createdBy: params.actor.uid,
    createdByName: params.actor.user.fullName,
    ...(expiresAt ? { expiresAt } : {}),
    triggerCount: 0,
    ...(notes ? { notes } : {}),
  });

  await params.store.batchWrite([
    {
      type: 'set',
      path: `security_honeytokens/${tokenId}`,
      data: stored as unknown as Record<string, unknown>,
      precondition: { exists: false },
    },
    buildAuditLogOp({
      actorId: params.actor.uid,
      actorName: params.actor.user.fullName,
      actorRole: params.actor.role,
      action: 'HONEYTOKEN_CREATED',
      targetType: 'SYSTEM',
      targetId: tokenId,
      summary: `Created honeytoken "${label}" (${tokenHint}) for ${decoyType}.`,
      metadata: {
        decoyType,
        hasExpiry: Boolean(expiresAt),
      },
      now: params.now,
    }),
  ]);

  return {
    token: sanitizeHoneytokenView(stored),
    oneTimePlaintextToken: plaintextToken,
  };
}

export async function handleRevokeHoneytoken(params: {
  store: FirestoreStore;
  actor: AuthenticatedActor;
  tokenId: string;
  now: number;
}): Promise<{ token: PublicHoneytokenView }> {
  assertGlobalAdmin(params.actor);
  assertValidDocId(params.tokenId, 'Token ID');

  const snap = await params.store.getDoc<StoredHoneytokenRecord>(
    `security_honeytokens/${params.tokenId}`
  );
  if (!snap) {
    throw new WorkerHttpError('Honeytoken not found.', 404);
  }
  if (snap.data.status === 'REVOKED') {
    return { token: sanitizeHoneytokenView(snap.data) };
  }

  const updated: StoredHoneytokenRecord = {
    ...snap.data,
    status: 'REVOKED',
    revokedAt: params.now,
    revokedBy: params.actor.uid,
    revokedByName: params.actor.user.fullName,
  };

  await params.store.batchWrite([
    {
      type: 'patch',
      path: `security_honeytokens/${params.tokenId}`,
      data: {
        status: 'REVOKED',
        revokedAt: params.now,
        revokedBy: params.actor.uid,
        revokedByName: params.actor.user.fullName,
      },
    },
    buildAuditLogOp({
      actorId: params.actor.uid,
      actorName: params.actor.user.fullName,
      actorRole: params.actor.role,
      action: 'HONEYTOKEN_REVOKED',
      targetType: 'SYSTEM',
      targetId: params.tokenId,
      summary: `Revoked honeytoken "${snap.data.label}" (${snap.data.tokenHint}).`,
      metadata: {
        decoyType: snap.data.decoyType,
      },
      now: params.now,
    }),
  ]);

  return { token: sanitizeHoneytokenView(updated) };
}

export async function handleRotateHoneytoken(params: {
  store: FirestoreStore;
  env: WorkerEnv;
  actor: AuthenticatedActor;
  tokenId: string;
  now: number;
}): Promise<{
  previousToken: PublicHoneytokenView;
  newToken: PublicHoneytokenView;
  oneTimePlaintextToken: string;
}> {
  assertGlobalAdmin(params.actor);
  assertValidDocId(params.tokenId, 'Token ID');

  const snap = await params.store.getDoc<StoredHoneytokenRecord>(
    `security_honeytokens/${params.tokenId}`
  );
  if (!snap) {
    throw new WorkerHttpError('Honeytoken not found.', 404);
  }
  if (snap.data.status !== 'ACTIVE') {
    throw new WorkerHttpError('Only active honeytokens can be rotated.', 409);
  }

  const { plaintextToken, tokenHash, tokenHint } = await generateHoneytoken(params.env);
  const newTokenId = genId('htok');

  const newStored: StoredHoneytokenRecord = stripUndefined({
    tokenId: newTokenId,
    label: snap.data.label,
    decoyType: snap.data.decoyType,
    tokenHash,
    tokenHint,
    status: 'ACTIVE',
    createdAt: params.now,
    createdBy: params.actor.uid,
    createdByName: params.actor.user.fullName,
    ...(typeof snap.data.expiresAt === 'number' && snap.data.expiresAt > params.now
      ? { expiresAt: params.now + Math.max(MS_DAY, snap.data.expiresAt - snap.data.createdAt) }
      : {}),
    rotatedFromTokenId: params.tokenId,
    triggerCount: 0,
    ...(snap.data.notes ? { notes: snap.data.notes } : {}),
  });

  const updatedOld: StoredHoneytokenRecord = {
    ...snap.data,
    status: 'ROTATED',
    rotatedToTokenId: newTokenId,
    revokedAt: params.now,
    revokedBy: params.actor.uid,
    revokedByName: params.actor.user.fullName,
  };

  await params.store.batchWrite([
    {
      type: 'patch',
      path: `security_honeytokens/${params.tokenId}`,
      data: {
        status: 'ROTATED',
        rotatedToTokenId: newTokenId,
        revokedAt: params.now,
        revokedBy: params.actor.uid,
        revokedByName: params.actor.user.fullName,
      },
    },
    {
      type: 'set',
      path: `security_honeytokens/${newTokenId}`,
      data: newStored as unknown as Record<string, unknown>,
      precondition: { exists: false },
    },
    buildAuditLogOp({
      actorId: params.actor.uid,
      actorName: params.actor.user.fullName,
      actorRole: params.actor.role,
      action: 'HONEYTOKEN_ROTATED',
      targetType: 'SYSTEM',
      targetId: params.tokenId,
      summary: `Rotated honeytoken "${snap.data.label}" to ${newTokenId} (${tokenHint}).`,
      metadata: {
        previousTokenId: params.tokenId,
        newTokenId,
      },
      now: params.now,
    }),
  ]);

  return {
    previousToken: sanitizeHoneytokenView(updatedOld),
    newToken: sanitizeHoneytokenView(newStored),
    oneTimePlaintextToken: plaintextToken,
  };
}

export async function handleGetSecurityConfig(params: {
  store: FirestoreStore;
  env: WorkerEnv;
  actor: AuthenticatedActor;
  now: number;
}): Promise<{ config: AdaptiveSecurityConfig }> {
  assertGlobalAdmin(params.actor);
  const config = await loadAdaptiveSecurityConfig(params.store, params.env, params.now, true);
  return { config };
}

export async function handleUpdateSecurityConfig(params: {
  store: FirestoreStore;
  env: WorkerEnv;
  actor: AuthenticatedActor;
  body: Record<string, unknown>;
  now: number;
}): Promise<{ config: AdaptiveSecurityConfig }> {
  assertGlobalAdmin(params.actor);
  const current = await loadAdaptiveSecurityConfig(params.store, params.env, params.now, true);

  const monitorOnly =
    typeof params.body.monitorOnly === 'boolean' ? params.body.monitorOnly : current.monitorOnly;
  const autoContainmentEnabled = monitorOnly
    ? false
    : typeof params.body.autoContainmentEnabled === 'boolean'
      ? params.body.autoContainmentEnabled
      : current.autoContainmentEnabled;

  const honeytokenDetectionEnabled =
    typeof params.body.honeytokenDetectionEnabled === 'boolean'
      ? params.body.honeytokenDetectionEnabled
      : current.honeytokenDetectionEnabled;

  const rawRetention =
    params.body.eventRetentionDays !== undefined
      ? Number(params.body.eventRetentionDays)
      : current.eventRetentionDays;
  if (!Number.isFinite(rawRetention) || rawRetention < 7 || rawRetention > 365) {
    throw new WorkerHttpError('Event retention must be between 7 and 365 days.', 400);
  }

  const next: AdaptiveSecurityConfig = {
    honeytokenDetectionEnabled,
    monitorOnly,
    autoContainmentEnabled,
    eventRetentionDays: Math.floor(rawRetention),
    weights: {
      ...DEFAULT_ADAPTIVE_SECURITY_WEIGHTS,
      ...current.weights,
    },
    thresholds: {
      ...DEFAULT_ADAPTIVE_SECURITY_THRESHOLDS,
      ...current.thresholds,
    },
    updatedAt: params.now,
    updatedBy: params.actor.uid,
    updatedByName: params.actor.user.fullName,
  };

  await params.store.batchWrite([
    {
      type: 'set',
      path: 'security_config/adaptive',
      data: stripUndefined(next) as unknown as Record<string, unknown>,
    },
    buildAuditLogOp({
      actorId: params.actor.uid,
      actorName: params.actor.user.fullName,
      actorRole: params.actor.role,
      action: 'SECURITY_CONFIG_UPDATED',
      targetType: 'SYSTEM',
      targetId: 'adaptive_security',
      summary: `Updated adaptive security settings (monitorOnly=${next.monitorOnly}, autoContainment=${next.autoContainmentEnabled}, honeytokens=${next.honeytokenDetectionEnabled}, retentionDays=${next.eventRetentionDays}).`,
      metadata: {
        monitorOnly: next.monitorOnly,
        autoContainmentEnabled: next.autoContainmentEnabled,
        honeytokenDetectionEnabled: next.honeytokenDetectionEnabled,
        eventRetentionDays: next.eventRetentionDays,
      },
      now: params.now,
    }),
  ]);

  invalidateAdaptiveConfigCache();
  return { config: next };
}
