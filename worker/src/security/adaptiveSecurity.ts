// ============================================================================
// IMA-MSN ADAPTIVE SECURITY LAYER — HONEYTOKEN, BOT DETECTION & RISK ENGINE
// Extends existing `reconGuard.ts` infrastructure without duplicating auth,
// audit logging, or client-hashing helpers.
// Zero paid Cloudflare add-ons (Free Plan compatible; Firestore-persisted).
//
// Privacy & Security Guarantees:
// - Never logs Authorization headers, cookies, API keys, tokens, or PII.
// - Never stores plaintext honeytokens in Firestore (hashes only).
// - Default mode is strictly MONITOR-ONLY (no automatic blocking).
// - Shared-IP NAT traffic is protected against false-positive blocking.
// - Never applies permanent automatic bans (only temporary cooldowns).
// - Never injects decoy questions into real exams or alters exam scores.
// ============================================================================

import {
  DEFAULT_ADAPTIVE_SECURITY_CONFIG,
  DEFAULT_ADAPTIVE_SECURITY_THRESHOLDS,
  DEFAULT_ADAPTIVE_SECURITY_WEIGHTS,
  evaluateAdaptiveRisk,
  type AdaptiveSecurityConfig,
  type AdaptiveSecurityEventType,
  type HoneytokenDecoyType,
  type HoneytokenStatus,
  type PublicHoneytokenView,
  type SecurityActionTaken,
  type SecurityDetectionMethod,
  type SecurityEndpointCategory,
  type SecurityEventMetadata,
  type SecurityEventRecord,
  type SecuritySourceClassification,
  type StoredHoneytokenRecord,
} from '../../../shared/adaptiveSecurity';
import type { AuditLogRecord } from '../../../shared/types';
import type { FirestoreStore, TransactionWriteOp, WorkerEnv } from '../types';
import { genId, stripUndefined } from '../utils/helpers';
import { classifyUserAgent, hashClientKey } from './reconGuard';

const CONFIG_DOC_PATH = 'security_config/adaptive';
const CONFIG_CACHE_TTL_MS = 60_000;
const EVENT_COOLDOWN_MS = 5 * 60_000; // Prevent Firestore spam on repeated noisy probes
const MAX_TRACKED_COOLDOWNS = 1_000;
const MAX_TRACKED_SIGNAL_CLIENTS = 1_000;
const SIGNAL_WINDOW_MS = 10 * 60_000;

interface CachedConfig {
  config: AdaptiveSecurityConfig;
  loadedAt: number;
  sourceKey: string;
}

interface AdaptiveClientState {
  windowStartMs: number;
  score: number;
  signalTypes: Set<AdaptiveSecurityEventType>;
  lastPersistByType: Map<AdaptiveSecurityEventType, number>;
  exportCount: number;
  registrationCount: number;
  qbankAccessCount: number;
  deepPaginationCount: number;
  requestCount: number;
  lastSeenMs: number;
}

interface CooldownEntry {
  expiresAt: number;
  reason: string;
  eventId: string;
}

let cachedConfig: CachedConfig | null = null;
const adaptiveSignals = new Map<string, AdaptiveClientState>();
const activeCooldowns = new Map<string, CooldownEntry>();

export function resetAdaptiveSecurityForTests(): void {
  cachedConfig = null;
  adaptiveSignals.clear();
  activeCooldowns.clear();
}

export function createRequestId(request: Request): string {
  const cfRay = request.headers.get('CF-Ray')?.trim();
  if (cfRay && /^[a-zA-Z0-9_-]{6,64}$/.test(cfRay)) {
    return `ray_${cfRay}`;
  }
  const incomingId = request.headers.get('X-Request-Id')?.trim();
  if (incomingId && /^[a-zA-Z0-9_-]{6,64}$/.test(incomingId)) {
    return `req_${incomingId}`;
  }
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `req_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (typeof raw !== 'string') return fallback;
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  return fallback;
}

function parseRetentionDays(raw: string | undefined, fallback = 90): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(7, Math.min(365, Math.floor(n)));
}

export function buildBaseConfigFromEnv(env: WorkerEnv): AdaptiveSecurityConfig {
  const autoContain = parseBoolEnv(env.SECURITY_AUTO_CONTAINMENT_ENABLED, false);
  const monitorOnly = parseBoolEnv(env.SECURITY_MONITOR_ONLY, !autoContain);
  return {
    honeytokenDetectionEnabled: parseBoolEnv(env.HONEYTOKEN_DETECTION_ENABLED, true),
    monitorOnly,
    autoContainmentEnabled: monitorOnly ? false : autoContain,
    eventRetentionDays: parseRetentionDays(env.SECURITY_EVENT_RETENTION_DAYS, 90),
    weights: { ...DEFAULT_ADAPTIVE_SECURITY_WEIGHTS },
    thresholds: { ...DEFAULT_ADAPTIVE_SECURITY_THRESHOLDS },
    updatedAt: 0,
  };
}

export async function loadAdaptiveSecurityConfig(
  store: FirestoreStore | undefined,
  env: WorkerEnv,
  now: number,
  forceRefresh = false
): Promise<AdaptiveSecurityConfig> {
  const sourceKey = `${env.FIREBASE_PROJECT_ID}:${env.FIREBASE_DATABASE_ID}:${env.HONEYTOKEN_DETECTION_ENABLED ?? ''}:${env.SECURITY_MONITOR_ONLY ?? ''}:${env.SECURITY_AUTO_CONTAINMENT_ENABLED ?? ''}:${env.SECURITY_EVENT_RETENTION_DAYS ?? ''}`;
  if (
    !forceRefresh &&
    cachedConfig &&
    cachedConfig.sourceKey === sourceKey &&
    now - cachedConfig.loadedAt < CONFIG_CACHE_TTL_MS
  ) {
    return cachedConfig.config;
  }

  const base = buildBaseConfigFromEnv(env);
  let merged: AdaptiveSecurityConfig = base;

  if (store) {
    try {
      const snap = await store.getDoc<Partial<AdaptiveSecurityConfig>>(CONFIG_DOC_PATH);
      if (snap?.data) {
        const d = snap.data;
        const monitorOnly =
          typeof d.monitorOnly === 'boolean' ? d.monitorOnly : base.monitorOnly;
        const autoContainmentEnabled =
          monitorOnly
            ? false
            : typeof d.autoContainmentEnabled === 'boolean'
              ? d.autoContainmentEnabled
              : base.autoContainmentEnabled;
        merged = {
          honeytokenDetectionEnabled:
            typeof d.honeytokenDetectionEnabled === 'boolean'
              ? d.honeytokenDetectionEnabled
              : base.honeytokenDetectionEnabled,
          monitorOnly,
          autoContainmentEnabled,
          eventRetentionDays:
            typeof d.eventRetentionDays === 'number' && Number.isFinite(d.eventRetentionDays)
              ? Math.max(7, Math.min(365, Math.floor(d.eventRetentionDays)))
              : base.eventRetentionDays,
          weights: {
            ...DEFAULT_ADAPTIVE_SECURITY_WEIGHTS,
            ...(d.weights && typeof d.weights === 'object' ? d.weights : {}),
          },
          thresholds: {
            ...DEFAULT_ADAPTIVE_SECURITY_THRESHOLDS,
            ...(d.thresholds && typeof d.thresholds === 'object' ? d.thresholds : {}),
          },
          updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : 0,
          ...(typeof d.updatedBy === 'string' ? { updatedBy: d.updatedBy } : {}),
          ...(typeof d.updatedByName === 'string' ? { updatedByName: d.updatedByName } : {}),
        };
      }
    } catch {
      // Fail safe to monitor-only env defaults if Firestore read fails
      merged = {
        ...DEFAULT_ADAPTIVE_SECURITY_CONFIG,
        ...base,
        monitorOnly: true,
        autoContainmentEnabled: false,
      };
    }
  }

  cachedConfig = { config: merged, loadedAt: now, sourceKey };
  return merged;
}

export function invalidateAdaptiveConfigCache(): void {
  cachedConfig = null;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Generates a cryptographically secure, unpredictable honeytoken using Web Crypto.
 * Returns the plaintext ONCE for creation response; callers MUST only store `tokenHash`.
 */
export async function generateHoneytoken(env: WorkerEnv): Promise<{
  plaintextToken: string;
  tokenHash: string;
  tokenHint: string;
}> {
  const randomBytes = new Uint8Array(24); // 192 bits of entropy
  crypto.getRandomValues(randomBytes);
  const plaintextToken = `htk_${bytesToBase64Url(randomBytes)}`;
  const tokenHash = await hashHoneytoken(plaintextToken, env);
  const tokenHint = `htk_...${plaintextToken.slice(-6)}`;
  return { plaintextToken, tokenHash, tokenHint };
}

/**
 * Computes HMAC-SHA256 when HONEYTOKEN_SECRET is configured, or SHA-256 otherwise.
 * Never returns or logs the secret or plaintext token.
 */
export async function hashHoneytoken(plaintextToken: string, env: WorkerEnv): Promise<string> {
  const enc = new TextEncoder();
  const data = enc.encode(plaintextToken.trim());
  const secret = typeof env.HONEYTOKEN_SECRET === 'string' ? env.HONEYTOKEN_SECRET.trim() : '';

  if (secret.length >= 16) {
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, data);
    return bytesToHex(new Uint8Array(sig));
  }

  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(digest));
}

export function sanitizeHoneytokenView(record: StoredHoneytokenRecord): PublicHoneytokenView {
  const { tokenHash: _omitHash, ...safe } = record;
  return safe;
}

/**
 * Extracts a candidate honeytoken ONLY on decoy/trap endpoints.
 * Never reads or returns real Bearer session cookies or auth secrets.
 */
export function extractCandidateHoneytoken(request: Request, url: URL): string | null {
  const headerToken =
    request.headers.get('X-Honey-Token') ||
    request.headers.get('X-IMA-Internal-Key') ||
    request.headers.get('X-Internal-Token') ||
    request.headers.get('X-Export-Key');
  if (headerToken && headerToken.trim().startsWith('htk_') && headerToken.trim().length <= 128) {
    return headerToken.trim();
  }

  const queryToken =
    url.searchParams.get('token') ||
    url.searchParams.get('api_key') ||
    url.searchParams.get('key');
  if (queryToken && queryToken.trim().startsWith('htk_') && queryToken.trim().length <= 128) {
    return queryToken.trim();
  }

  const authHeader = request.headers.get('Authorization')?.trim() ?? '';
  const bearerMatch = /^(?:Bearer|ApiKey)\s+(htk_[a-zA-Z0-9_-]{12,120})$/i.exec(authHeader);
  if (bearerMatch?.[1]) {
    return bearerMatch[1];
  }

  return null;
}

export function extractCloudflareBotMetadata(request: Request): {
  cfBotScore?: number;
  cfVerifiedBot?: boolean;
  cfBotCategory?: string;
  cfCountry?: string;
  cfAsn?: number;
} {
  const cf = (request as Request & { cf?: Record<string, unknown> }).cf;
  if (!cf || typeof cf !== 'object') {
    return {};
  }

  const bm =
    cf.botManagement && typeof cf.botManagement === 'object'
      ? (cf.botManagement as Record<string, unknown>)
      : null;

  const out: {
    cfBotScore?: number;
    cfVerifiedBot?: boolean;
    cfBotCategory?: string;
    cfCountry?: string;
    cfAsn?: number;
  } = {};

  if (bm && typeof bm.score === 'number' && Number.isFinite(bm.score)) {
    out.cfBotScore = Math.max(1, Math.min(99, Math.round(bm.score)));
  }
  if (bm && typeof bm.verifiedBot === 'boolean') {
    out.cfVerifiedBot = bm.verifiedBot;
  }
  if (bm && typeof bm.verifiedBotCategory === 'string') {
    out.cfBotCategory = bm.verifiedBotCategory.slice(0, 48);
  }
  if (typeof cf.country === 'string' && /^[A-Z]{2}$/.test(cf.country)) {
    out.cfCountry = cf.country;
  }
  if (typeof cf.asn === 'number' && Number.isFinite(cf.asn)) {
    out.cfAsn = Math.floor(cf.asn);
  }
  return out;
}

/**
 * Resolves a safe source classification using multiple signals rather than User-Agent alone.
 */
export function classifyRequestSource(params: {
  request: Request;
  actorUid?: string;
  actorRole?: string;
  hasSuspiciousBehavior: boolean;
  cfMeta: ReturnType<typeof extractCloudflareBotMetadata>;
}): SecuritySourceClassification {
  if (params.cfMeta.cfVerifiedBot === true) {
    return 'VERIFIED_BOT';
  }
  if (params.actorUid) {
    return params.actorRole === 'ADMIN' || params.actorRole === 'QUIZ_MASTER'
      ? 'AUTHENTICATED_STAFF'
      : 'AUTHENTICATED_PARTICIPANT';
  }
  const uaCat = classifyUserAgent(params.request.headers.get('User-Agent'));
  const lowBotScore =
    typeof params.cfMeta.cfBotScore === 'number' && params.cfMeta.cfBotScore < 30;
  if (uaCat === 'bot' && params.hasSuspiciousBehavior) {
    return 'AUTOMATED_SCANNER';
  }
  if (lowBotScore && params.hasSuspiciousBehavior) {
    return 'SUSPECTED_AI_CRAWLER';
  }
  if (uaCat === 'script' && params.hasSuspiciousBehavior) {
    return 'AUTOMATED_SCANNER';
  }
  return 'UNAUTHENTICATED_CLIENT';
}

export function classifyDecoyEndpointCategory(path: string): SecurityEndpointCategory {
  const lower = path.toLowerCase();
  if (lower.includes('/admin') || lower.includes('wp-admin')) return 'DECOY_ADMIN';
  if (lower.includes('/config') || lower.includes('/.env') || lower.includes('phpinfo')) {
    return 'DECOY_CONFIG';
  }
  if (lower.includes('/internal') || lower.includes('/debug') || lower.includes('/backup')) {
    return 'DECOY_INTERNAL';
  }
  return 'DECOY_CRAWLER';
}

/**
 * Sanitizes event metadata so secrets, headers, cookies, tokens, and PII are never persisted.
 */
export function sanitizeSecurityMetadata(
  raw: Record<string, unknown>
): SecurityEventMetadata {
  const blocked = /auth|cookie|token|secret|password|email|phone|mobile|body|bearer|key/i;
  const out: SecurityEventMetadata = {};

  const allowedKeys: Array<keyof SecurityEventMetadata> = [
    'method',
    'endpointId',
    'userAgentCategory',
    'cfBotScore',
    'cfVerifiedBot',
    'cfBotCategory',
    'cfCountry',
    'cfAsn',
    'countInWindow',
    'distinctPaths',
    'distinctResources',
    'pageDepth',
    'tokenStatus',
    'decoyType',
    'sharedIpSafe',
    'monitorOnly',
    'correlatedSignalCount',
    'cooldownSeconds',
    'notes',
  ];

  for (const key of allowedKeys) {
    if (!(key in raw) || blocked.test(key)) continue;
    const val = raw[key];
    if (val === undefined || val === null) continue;
    if (typeof val === 'string') {
      (out as Record<string, unknown>)[key] = val.slice(0, 160);
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      (out as Record<string, unknown>)[key] = val;
    } else if (typeof val === 'boolean') {
      (out as Record<string, unknown>)[key] = val;
    }
  }
  return out;
}

function getOrCreateAdaptiveState(clientKeyHash: string, now: number): AdaptiveClientState {
  let state = adaptiveSignals.get(clientKeyHash);
  if (state && now - state.windowStartMs > SIGNAL_WINDOW_MS) {
    state = undefined;
    adaptiveSignals.delete(clientKeyHash);
  }
  if (!state) {
    if (adaptiveSignals.size >= MAX_TRACKED_SIGNAL_CLIENTS) {
      let oldestKey: string | null = null;
      let oldestSeen = Number.POSITIVE_INFINITY;
      for (const [k, s] of adaptiveSignals.entries()) {
        if (s.lastSeenMs < oldestSeen) {
          oldestSeen = s.lastSeenMs;
          oldestKey = k;
        }
      }
      if (oldestKey) adaptiveSignals.delete(oldestKey);
    }
    state = {
      windowStartMs: now,
      score: 0,
      signalTypes: new Set<AdaptiveSecurityEventType>(),
      lastPersistByType: new Map<AdaptiveSecurityEventType, number>(),
      exportCount: 0,
      registrationCount: 0,
      qbankAccessCount: 0,
      deepPaginationCount: 0,
      requestCount: 0,
      lastSeenMs: now,
    };
    adaptiveSignals.set(clientKeyHash, state);
  }
  state.lastSeenMs = now;
  return state;
}

export function getActiveCooldown(
  clientKeyHash: string,
  now: number
): CooldownEntry | null {
  const entry = activeCooldowns.get(clientKeyHash);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    activeCooldowns.delete(clientKeyHash);
    return null;
  }
  return entry;
}

function setTempCooldown(
  clientKeyHash: string,
  cooldownSeconds: number,
  eventId: string,
  reason: string,
  now: number
): void {
  if (activeCooldowns.size >= MAX_TRACKED_COOLDOWNS) {
    for (const [k, v] of activeCooldowns.entries()) {
      if (v.expiresAt <= now) activeCooldowns.delete(k);
    }
    if (activeCooldowns.size >= MAX_TRACKED_COOLDOWNS) {
      const firstKey = activeCooldowns.keys().next().value;
      if (typeof firstKey === 'string') activeCooldowns.delete(firstKey);
    }
  }
  activeCooldowns.set(clientKeyHash, {
    expiresAt: now + cooldownSeconds * 1000,
    eventId,
    reason,
  });
}

export function countActiveCooldowns(now: number): number {
  let count = 0;
  for (const [k, v] of activeCooldowns.entries()) {
    if (v.expiresAt <= now) {
      activeCooldowns.delete(k);
    } else {
      count += 1;
    }
  }
  return count;
}

export interface AdaptiveEventResult {
  eventId?: string;
  severity: SecurityEventRecord['severity'];
  riskScore: number;
  actionTaken: SecurityActionTaken;
  shouldBlock: boolean;
  retryAfterSeconds: number;
  matchedTokenId?: string;
}

/**
 * Checks a candidate honeytoken against stored hashed tokens in Firestore.
 * Uses constant-time digest comparison and NEVER exposes validity in response payloads.
 */
export async function validateHoneytoken(params: {
  store: FirestoreStore;
  env: WorkerEnv;
  candidateToken: string;
  now: number;
}): Promise<{
  matched: boolean;
  token?: StoredHoneytokenRecord;
  effectiveStatus: HoneytokenStatus | 'UNMATCHED';
}> {
  const candidateHash = await hashHoneytoken(params.candidateToken, params.env);
  const docs = await params.store.queryCollection<StoredHoneytokenRecord>(
    'security_honeytokens',
    [],
    { limit: 100 }
  );

  for (const doc of docs) {
    const rec = doc.data;
    if (!rec.tokenHash) continue;
    if (timingSafeHexEqual(candidateHash, rec.tokenHash)) {
      let effectiveStatus: HoneytokenStatus = rec.status;
      if (rec.status === 'ACTIVE' && typeof rec.expiresAt === 'number' && rec.expiresAt <= params.now) {
        effectiveStatus = 'EXPIRED';
      }
      return {
        matched: effectiveStatus === 'ACTIVE',
        token: rec,
        effectiveStatus,
      };
    }
  }

  return { matched: false, effectiveStatus: 'UNMATCHED' };
}

/**
 * Evaluates and optionally persists a security event in Firestore `security_events`.
 * Never throws on persistence error so legitimate traffic is not disrupted.
 */
export async function recordAdaptiveSecurityEvent(params: {
  store?: FirestoreStore;
  env: WorkerEnv;
  request: Request;
  requestId: string;
  eventType: AdaptiveSecurityEventType;
  detectionMethod: SecurityDetectionMethod;
  endpointCategory: SecurityEndpointCategory;
  endpointId: string;
  now: number;
  actorUid?: string;
  actorRole?: string;
  tokenRecord?: StoredHoneytokenRecord;
  tokenStatus?: HoneytokenStatus | 'UNMATCHED';
  extraMetadata?: Record<string, unknown>;
  bypassCooldown?: boolean;
  allowLocalForwardedIp?: boolean;
}): Promise<AdaptiveEventResult> {
  const config = await loadAdaptiveSecurityConfig(params.store, params.env, params.now);
  const clientKeyHash = await hashClientKey(
    params.request,
    params.actorUid,
    params.allowLocalForwardedIp
  );
  const state = getOrCreateAdaptiveState(clientKeyHash, params.now);
  const cfMeta = extractCloudflareBotMetadata(params.request);
  const uaCategory = classifyUserAgent(params.request.headers.get('User-Agent'));

  const isVerifiedHoneytoken =
    params.eventType === 'HONEYTOKEN_TRIGGERED' && params.tokenStatus === 'ACTIVE';

  state.signalTypes.add(params.eventType);

  const hasLowCfBotScore = typeof cfMeta.cfBotScore === 'number' && cfMeta.cfBotScore < 30;
  const signals = [
    {
      type: params.eventType,
      isVerifiedHoneytoken,
      isCorrelated: state.signalTypes.size >= 2,
    },
  ];
  if (hasLowCfBotScore && params.eventType !== 'AI_CRAWLER_SIGNAL') {
    signals.push({
      type: 'AI_CRAWLER_SIGNAL',
      isVerifiedHoneytoken: false,
      isCorrelated: true,
    });
  }

  const evaluation = evaluateAdaptiveRisk({
    signals,
    priorWindowScore: state.score,
    isAuthenticated: Boolean(params.actorUid),
    distinctCorrelatedTypes: state.signalTypes.size,
    config,
  });

  state.score = evaluation.score;

  const lastWrite = state.lastPersistByType.get(params.eventType) ?? 0;
  const withinCooldown =
    !params.bypassCooldown &&
    !isVerifiedHoneytoken &&
    params.now - lastWrite < EVENT_COOLDOWN_MS;

  if (!evaluation.shouldPersistEvent || withinCooldown) {
    return {
      severity: evaluation.severity,
      riskScore: evaluation.score,
      actionTaken: evaluation.actionTaken,
      shouldBlock: evaluation.shouldAutoContain,
      retryAfterSeconds: evaluation.cooldownSeconds,
      ...(params.tokenRecord ? { matchedTokenId: params.tokenRecord.tokenId } : {}),
    };
  }

  state.lastPersistByType.set(params.eventType, params.now);
  const eventId = genId('sec');

  if (evaluation.shouldAutoContain && evaluation.cooldownSeconds > 0) {
    setTempCooldown(
      clientKeyHash,
      evaluation.cooldownSeconds,
      eventId,
      evaluation.reason,
      params.now
    );
  }

  const sourceClassification = classifyRequestSource({
    request: params.request,
    actorUid: params.actorUid,
    actorRole: params.actorRole,
    hasSuspiciousBehavior: evaluation.score >= config.thresholds.low || isVerifiedHoneytoken,
    cfMeta,
  });

  const metadata = sanitizeSecurityMetadata({
    method: params.request.method.toUpperCase(),
    endpointId: params.endpointId,
    userAgentCategory: uaCategory,
    ...cfMeta,
    ...(params.tokenStatus ? { tokenStatus: params.tokenStatus } : {}),
    ...(params.tokenRecord ? { decoyType: params.tokenRecord.decoyType } : {}),
    sharedIpSafe: evaluation.sharedIpProtected,
    monitorOnly: config.monitorOnly,
    correlatedSignalCount: state.signalTypes.size,
    ...(evaluation.cooldownSeconds > 0 ? { cooldownSeconds: evaluation.cooldownSeconds } : {}),
    ...(params.extraMetadata ?? {}),
  });

  const retentionMs = config.eventRetentionDays * 24 * 60 * 60 * 1000;
  const record: SecurityEventRecord = stripUndefined({
    eventId,
    eventType: params.eventType,
    severity: evaluation.severity,
    timestamp: params.now,
    sourceClassification,
    detectionMethod: params.detectionMethod,
    ...(params.tokenRecord ? { tokenId: params.tokenRecord.tokenId } : {}),
    endpointCategory: params.endpointCategory,
    requestId: params.requestId,
    ...(params.actorUid ? { authenticatedUserId: params.actorUid } : {}),
    clientKeyHash,
    riskScore: evaluation.score,
    actionTaken: evaluation.actionTaken,
    investigationStatus: 'OPEN',
    detectionReason: evaluation.reason,
    metadata,
    expiresAt: params.now + retentionMs,
  });

  // Sanitized structured log (never contains headers, cookies, IPs, tokens, or PII)
  console.warn(
    '[adaptive-security]',
    JSON.stringify({
      eventId: record.eventId,
      eventType: record.eventType,
      severity: record.severity,
      requestId: record.requestId,
      endpointCategory: record.endpointCategory,
      clientKeyHash: record.clientKeyHash,
      riskScore: record.riskScore,
      actionTaken: record.actionTaken,
    })
  );

  if (params.store) {
    const ops: TransactionWriteOp[] = [
      {
        type: 'set',
        path: `security_events/${eventId}`,
        data: record as unknown as Record<string, unknown>,
      },
    ];

    if (params.tokenRecord && isVerifiedHoneytoken) {
      ops.push({
        type: 'patch',
        path: `security_honeytokens/${params.tokenRecord.tokenId}`,
        data: {
          lastTriggeredAt: params.now,
          triggerCount: (params.tokenRecord.triggerCount ?? 0) + 1,
        },
      });
      const auditId = genId('audit');
      const auditRecord: AuditLogRecord = {
        id: auditId,
        actorId: params.actorUid ?? 'ANONYMOUS',
        actorName: params.actorUid ? 'Authenticated User' : 'Unauthenticated Client',
        actorRole: params.actorUid ? 'SYSTEM' : 'ANONYMOUS',
        action: 'HONEYTOKEN_TRIGGERED',
        targetType: 'SYSTEM',
        targetId: params.tokenRecord.tokenId,
        summary: `Honeytoken "${params.tokenRecord.label}" (${params.tokenRecord.tokenHint}) triggered (${evaluation.severity})`,
        metadata: {
          eventId,
          requestId: params.requestId,
          severity: evaluation.severity,
          endpointCategory: params.endpointCategory,
        },
        timestamp: params.now,
      };
      ops.push({
        type: 'set',
        path: `audit_logs/${auditId}`,
        data: stripUndefined(auditRecord) as unknown as Record<string, unknown>,
      });
    }

    if (evaluation.shouldAutoContain) {
      const auditId = genId('audit');
      const auditRecord: AuditLogRecord = {
        id: auditId,
        actorId: params.actorUid ?? 'ANONYMOUS',
        actorName: 'Adaptive Security Layer',
        actorRole: 'SYSTEM',
        action: 'ADAPTIVE_CONTAINMENT_TRIGGERED',
        targetType: 'SYSTEM',
        targetId: `client_${clientKeyHash}`,
        summary: `Temporary ${evaluation.cooldownSeconds}s cooldown applied (${evaluation.severity}, score ${evaluation.score})`,
        metadata: {
          eventId,
          requestId: params.requestId,
          cooldownSeconds: evaluation.cooldownSeconds,
        },
        timestamp: params.now,
      };
      ops.push({
        type: 'set',
        path: `audit_logs/${auditId}`,
        data: stripUndefined(auditRecord) as unknown as Record<string, unknown>,
      });
    }

    try {
      await params.store.batchWrite(ops);
    } catch {
      // Non-fatal: structured log already emitted
    }
  }

  return {
    eventId,
    severity: evaluation.severity,
    riskScore: evaluation.score,
    actionTaken: evaluation.actionTaken,
    shouldBlock: evaluation.shouldAutoContain,
    retryAfterSeconds: evaluation.cooldownSeconds,
    ...(params.tokenRecord ? { matchedTokenId: params.tokenRecord.tokenId } : {}),
  };
}

/**
 * Monitors behavioral signals on legitimate API endpoints without writing on normal requests.
 * Tracks abnormal pagination depth, repeated exports, and registration bursts.
 */
export async function observeEndpointBehavior(params: {
  store: FirestoreStore;
  env: WorkerEnv;
  request: Request;
  requestId: string;
  url: URL;
  handler: string;
  actorUid?: string;
  actorRole?: string;
  now: number;
  allowLocalForwardedIp?: boolean;
}): Promise<AdaptiveEventResult | null> {
  const clientKeyHash = await hashClientKey(
    params.request,
    params.actorUid,
    params.allowLocalForwardedIp
  );
  const state = getOrCreateAdaptiveState(clientKeyHash, params.now);

  // 1. Check repeated export activity
  if (params.handler === 'EVENT_AUDIT_EXPORT' || params.handler === 'PII_MOBILE_BATCH_DECRYPT') {
    state.exportCount += 1;
    if (state.exportCount >= 8) {
      return recordAdaptiveSecurityEvent({
        store: params.store,
        env: params.env,
        request: params.request,
        requestId: params.requestId,
        eventType: 'REPEATED_EXPORT_ACTIVITY',
        detectionMethod: 'EXPORT_RATE_HEURISTIC',
        endpointCategory: 'EXPORT_API',
        endpointId: params.handler,
        now: params.now,
        actorUid: params.actorUid,
        actorRole: params.actorRole,
        extraMetadata: { countInWindow: state.exportCount },
        allowLocalForwardedIp: params.allowLocalForwardedIp,
      });
    }
  }

  // 2. Check abnormal registration burst
  if (params.handler === 'PARTICIPANT_REGISTER') {
    state.registrationCount += 1;
    if (state.registrationCount >= 10) {
      return recordAdaptiveSecurityEvent({
        store: params.store,
        env: params.env,
        request: params.request,
        requestId: params.requestId,
        eventType: 'ABNORMAL_REGISTRATION_ACTIVITY',
        detectionMethod: 'REGISTRATION_BURST_HEURISTIC',
        endpointCategory: 'REGISTRATION_API',
        endpointId: params.handler,
        now: params.now,
        actorUid: params.actorUid,
        actorRole: params.actorRole,
        extraMetadata: { countInWindow: state.registrationCount },
        allowLocalForwardedIp: params.allowLocalForwardedIp,
      });
    }
  }

  // 3. Check sequential question / exam-item enumeration
  if (params.handler === 'EXAM_OPEN_QUESTION') {
    state.qbankAccessCount += 1;
    if (state.qbankAccessCount >= 60) {
      return recordAdaptiveSecurityEvent({
        store: params.store,
        env: params.env,
        request: params.request,
        requestId: params.requestId,
        eventType: 'QUESTION_BANK_ENUMERATION',
        detectionMethod: 'ENUMERATION_HEURISTIC',
        endpointCategory: 'QUESTION_BANK_API',
        endpointId: params.handler,
        now: params.now,
        actorUid: params.actorUid,
        actorRole: params.actorRole,
        extraMetadata: { countInWindow: state.qbankAccessCount },
        allowLocalForwardedIp: params.allowLocalForwardedIp,
      });
    }
  }

  // 4. Check abnormal request frequency per window (high threshold to protect live quizzes & shared NATs)
  state.requestCount += 1;
  if (state.requestCount >= 180) {
    return recordAdaptiveSecurityEvent({
      store: params.store,
      env: params.env,
      request: params.request,
      requestId: params.requestId,
      eventType: 'REQUEST_RATE_ANOMALY',
      detectionMethod: 'BEHAVIORAL_FREQUENCY',
      endpointCategory: params.handler.startsWith('ADMIN_') ? 'ADMIN_API' : 'PUBLIC_API',
      endpointId: params.handler,
      now: params.now,
      actorUid: params.actorUid,
      actorRole: params.actorRole,
      extraMetadata: { countInWindow: state.requestCount },
      allowLocalForwardedIp: params.allowLocalForwardedIp,
    });
  }

  // 5. Check abnormal pagination / sequential offset probing
  const rawLimit = Number(params.url.searchParams.get('limit') ?? '0');
  const rawOffset = Number(params.url.searchParams.get('offset') ?? '0');
  if (
    (Number.isFinite(rawLimit) && rawLimit > 200) ||
    (Number.isFinite(rawOffset) && rawOffset > 1000)
  ) {
    state.deepPaginationCount += 1;
    if (state.deepPaginationCount >= 3) {
      return recordAdaptiveSecurityEvent({
        store: params.store,
        env: params.env,
        request: params.request,
        requestId: params.requestId,
        eventType: 'ABNORMAL_PAGINATION_ACCESS',
        detectionMethod: 'PAGINATION_HEURISTIC',
        endpointCategory: params.handler.startsWith('ADMIN_') ? 'ADMIN_API' : 'PUBLIC_API',
        endpointId: params.handler,
        now: params.now,
        actorUid: params.actorUid,
        actorRole: params.actorRole,
        extraMetadata: {
          countInWindow: state.deepPaginationCount,
          pageDepth: Math.max(rawLimit, rawOffset),
        },
        allowLocalForwardedIp: params.allowLocalForwardedIp,
      });
    }
  }

  return null;
}
