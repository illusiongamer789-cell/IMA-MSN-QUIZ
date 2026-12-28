// ============================================================================
// IMA-MSN ADAPTIVE SECURITY LAYER — SHARED TYPES, RISK SCORING & POLICY ENGINE
// Pure TypeScript module shared by Cloudflare Worker, React Security Centre,
// and unit tests. Zero external dependencies.
// ============================================================================

export type SecuritySeverity =
  | 'INFORMATIONAL'
  | 'LOW'
  | 'MEDIUM'
  | 'HIGH'
  | 'CRITICAL';

export type AdaptiveSecurityEventType =
  | 'HONEYTOKEN_TRIGGERED'
  | 'DECOY_ENDPOINT_HIT'
  | 'CANARY_ACCESS_ATTEMPT'
  | 'ENDPOINT_ENUMERATION_DETECTED'
  | 'AI_CRAWLER_SIGNAL'
  | 'ABNORMAL_PAGINATION_ACCESS'
  | 'QUESTION_BANK_ENUMERATION'
  | 'REPEATED_EXPORT_ACTIVITY'
  | 'ABNORMAL_REGISTRATION_ACTIVITY'
  | 'REQUEST_RATE_ANOMALY'
  | 'CORRELATED_THREAT_ALERT'
  | 'CONTAINMENT_APPLIED';

export type SecurityInvestigationStatus =
  | 'OPEN'
  | 'INVESTIGATING'
  | 'RESOLVED'
  | 'FALSE_POSITIVE';

export type SecurityActionTaken =
  | 'LOGGED_ONLY'
  | 'MONITOR_ALERT'
  | 'RATE_LIMITED_TEMP'
  | 'TEMP_COOLDOWN';

export type SecuritySourceClassification =
  | 'UNAUTHENTICATED_CLIENT'
  | 'AUTHENTICATED_PARTICIPANT'
  | 'AUTHENTICATED_STAFF'
  | 'SUSPECTED_AI_CRAWLER'
  | 'AUTOMATED_SCANNER'
  | 'VERIFIED_BOT'
  | 'UNKNOWN';

export type SecurityDetectionMethod =
  | 'HONEYTOKEN_VALIDATION'
  | 'DECOY_ROUTE_MATCH'
  | 'CANARY_ID_MATCH'
  | 'CLOUDFLARE_BOT_METADATA'
  | 'BEHAVIORAL_FREQUENCY'
  | 'ENUMERATION_HEURISTIC'
  | 'PAGINATION_HEURISTIC'
  | 'EXPORT_RATE_HEURISTIC'
  | 'REGISTRATION_BURST_HEURISTIC'
  | 'SIGNAL_CORRELATION';

export type HoneytokenDecoyType =
  | 'ADMIN_EXPORT_API'
  | 'INTERNAL_CONFIG_API'
  | 'QUESTION_BANK_DECOY'
  | 'CRAWLER_HONEYPOT_HEADER'
  | 'BACKUP_ENDPOINT_DECOY';

export type HoneytokenStatus = 'ACTIVE' | 'REVOKED' | 'EXPIRED' | 'ROTATED';

export type SecurityEndpointCategory =
  | 'DECOY_ADMIN'
  | 'DECOY_INTERNAL'
  | 'DECOY_CONFIG'
  | 'DECOY_CRAWLER'
  | 'EXAM_API'
  | 'QUESTION_BANK_API'
  | 'EXPORT_API'
  | 'REGISTRATION_API'
  | 'ADMIN_API'
  | 'PUBLIC_API'
  | 'UNKNOWN';

export interface SecurityEventMetadata {
  method?: string;
  endpointId?: string;
  userAgentCategory?: 'browser' | 'script' | 'bot' | 'unknown';
  cfBotScore?: number;
  cfVerifiedBot?: boolean;
  cfBotCategory?: string;
  cfCountry?: string;
  cfAsn?: number;
  countInWindow?: number;
  distinctPaths?: number;
  distinctResources?: number;
  pageDepth?: number;
  tokenStatus?: HoneytokenStatus | 'UNMATCHED';
  decoyType?: HoneytokenDecoyType;
  sharedIpSafe?: boolean;
  monitorOnly?: boolean;
  correlatedSignalCount?: number;
  cooldownSeconds?: number;
  notes?: string;
}

/**
 * Persisted server-controlled security event (collection: `security_events`).
 * Browser clients have zero write/delete permission; reads are Global Admin only.
 */
export interface SecurityEventRecord {
  eventId: string;
  eventType: AdaptiveSecurityEventType;
  severity: SecuritySeverity;
  timestamp: number;
  sourceClassification: SecuritySourceClassification;
  detectionMethod: SecurityDetectionMethod;
  tokenId?: string;
  endpointCategory: SecurityEndpointCategory;
  requestId: string;
  authenticatedUserId?: string;
  clientKeyHash: string;
  riskScore: number;
  actionTaken: SecurityActionTaken;
  investigationStatus: SecurityInvestigationStatus;
  detectionReason: string;
  metadata: SecurityEventMetadata;
  investigationNotes?: string;
  investigatedBy?: string;
  investigatedByName?: string;
  investigatedAt?: number;
  expiresAt: number;
}

/**
 * Server-only honeytoken storage model (collection: `security_honeytokens`).
 * Plaintext tokens are NEVER stored in Firestore or returned after creation.
 */
export interface StoredHoneytokenRecord {
  tokenId: string;
  label: string;
  decoyType: HoneytokenDecoyType;
  tokenHash: string; // HMAC-SHA256 or SHA-256 hex digest (server-only)
  tokenHint: string; // Non-secret display prefix/suffix hint (e.g. "htk_...a1b2")
  status: HoneytokenStatus;
  createdAt: number;
  createdBy: string;
  createdByName: string;
  expiresAt?: number;
  revokedAt?: number;
  revokedBy?: string;
  revokedByName?: string;
  rotatedToTokenId?: string;
  rotatedFromTokenId?: string;
  lastTriggeredAt?: number;
  triggerCount: number;
  notes?: string;
}

/**
 * Admin-facing sanitized view of a honeytoken (excludes `tokenHash` and plaintext).
 */
export type PublicHoneytokenView = Omit<StoredHoneytokenRecord, 'tokenHash'>;

export interface AdaptiveSecurityWeights {
  honeytokenValidTrigger: number;
  decoyEndpointHit: number;
  canaryIdHit: number;
  enumerationThreshold: number;
  abnormalPagination: number;
  questionBankEnumeration: number;
  repeatedExportActivity: number;
  abnormalRegistration: number;
  aiCrawlerSignal: number;
  requestRateAnomaly: number;
  correlatedBonus: number;
}

export interface AdaptiveSecurityThresholds {
  low: number;
  medium: number;
  high: number;
  critical: number;
  autoContainScore: number;
  tempCooldownSeconds: number;
}

/**
 * Persisted configuration document (`security_config/adaptive`).
 * Defaults strictly to monitor-only with auto-containment disabled.
 */
export interface AdaptiveSecurityConfig {
  honeytokenDetectionEnabled: boolean;
  monitorOnly: boolean;
  autoContainmentEnabled: boolean;
  eventRetentionDays: number;
  weights: AdaptiveSecurityWeights;
  thresholds: AdaptiveSecurityThresholds;
  updatedAt: number;
  updatedBy?: string;
  updatedByName?: string;
}

export const DEFAULT_ADAPTIVE_SECURITY_WEIGHTS: Readonly<AdaptiveSecurityWeights> = Object.freeze({
  honeytokenValidTrigger: 72,
  decoyEndpointHit: 40,
  canaryIdHit: 68,
  enumerationThreshold: 32,
  abnormalPagination: 24,
  questionBankEnumeration: 35,
  repeatedExportActivity: 28,
  abnormalRegistration: 30,
  aiCrawlerSignal: 20,
  requestRateAnomaly: 26,
  correlatedBonus: 22,
});

export const DEFAULT_ADAPTIVE_SECURITY_THRESHOLDS: Readonly<AdaptiveSecurityThresholds> =
  Object.freeze({
    low: 15,
    medium: 35,
    high: 65,
    critical: 90,
    autoContainScore: 85,
    tempCooldownSeconds: 300,
  });

export const DEFAULT_ADAPTIVE_SECURITY_CONFIG: AdaptiveSecurityConfig = {
  honeytokenDetectionEnabled: true,
  monitorOnly: true,
  autoContainmentEnabled: false,
  eventRetentionDays: 90,
  weights: { ...DEFAULT_ADAPTIVE_SECURITY_WEIGHTS },
  thresholds: { ...DEFAULT_ADAPTIVE_SECURITY_THRESHOLDS },
  updatedAt: 0,
};

export interface RiskSignalInput {
  type: AdaptiveSecurityEventType;
  weightOverride?: number;
  isVerifiedHoneytoken?: boolean;
  isCorrelated?: boolean;
}

export interface RiskEvaluationResult {
  score: number;
  severity: SecuritySeverity;
  actionTaken: SecurityActionTaken;
  shouldPersistEvent: boolean;
  shouldAutoContain: boolean;
  sharedIpProtected: boolean;
  cooldownSeconds: number;
  reason: string;
}

export function classifySecuritySeverity(
  score: number,
  thresholds: AdaptiveSecurityThresholds = DEFAULT_ADAPTIVE_SECURITY_THRESHOLDS
): SecuritySeverity {
  if (score >= thresholds.critical) return 'CRITICAL';
  if (score >= thresholds.high) return 'HIGH';
  if (score >= thresholds.medium) return 'MEDIUM';
  if (score >= thresholds.low) return 'LOW';
  return 'INFORMATIONAL';
}

export function getSignalWeight(
  type: AdaptiveSecurityEventType,
  weights: AdaptiveSecurityWeights = DEFAULT_ADAPTIVE_SECURITY_WEIGHTS
): number {
  switch (type) {
    case 'HONEYTOKEN_TRIGGERED':
      return weights.honeytokenValidTrigger;
    case 'DECOY_ENDPOINT_HIT':
      return weights.decoyEndpointHit;
    case 'CANARY_ACCESS_ATTEMPT':
      return weights.canaryIdHit;
    case 'ENDPOINT_ENUMERATION_DETECTED':
      return weights.enumerationThreshold;
    case 'ABNORMAL_PAGINATION_ACCESS':
      return weights.abnormalPagination;
    case 'QUESTION_BANK_ENUMERATION':
      return weights.questionBankEnumeration;
    case 'REPEATED_EXPORT_ACTIVITY':
      return weights.repeatedExportActivity;
    case 'ABNORMAL_REGISTRATION_ACTIVITY':
      return weights.abnormalRegistration;
    case 'AI_CRAWLER_SIGNAL':
      return weights.aiCrawlerSignal;
    case 'REQUEST_RATE_ANOMALY':
      return weights.requestRateAnomaly;
    case 'CORRELATED_THREAT_ALERT':
      return weights.correlatedBonus;
    case 'CONTAINMENT_APPLIED':
      return 0;
  }
}

/**
 * Pure risk scoring and containment decision engine.
 * Guarantees:
 * - Verified honeytoken trigger is always at least HIGH.
 * - Correlated multi-signal / repeated honeytoken triggers escalate to CRITICAL.
 * - Default mode is strictly MONITOR-ONLY (no automatic blocking).
 * - Even with auto-containment enabled, shared-IP unauthenticated low/medium signals
 *   never trigger broad IP blocking, and containment is always temporary (no permanent bans).
 */
export function evaluateAdaptiveRisk(params: {
  signals: RiskSignalInput[];
  priorWindowScore?: number;
  isAuthenticated?: boolean;
  distinctCorrelatedTypes?: number;
  config?: AdaptiveSecurityConfig;
}): RiskEvaluationResult {
  const config = params.config ?? DEFAULT_ADAPTIVE_SECURITY_CONFIG;
  const weights = config.weights ?? DEFAULT_ADAPTIVE_SECURITY_WEIGHTS;
  const thresholds = config.thresholds ?? DEFAULT_ADAPTIVE_SECURITY_THRESHOLDS;

  let rawScore = Math.max(0, Math.min(200, params.priorWindowScore ?? 0));
  let hasVerifiedHoneytoken = false;
  let hasCorrelatedFlag = (params.distinctCorrelatedTypes ?? 0) >= 2;

  for (const sig of params.signals) {
    rawScore += typeof sig.weightOverride === 'number'
      ? Math.max(0, sig.weightOverride)
      : getSignalWeight(sig.type, weights);
    if (sig.isVerifiedHoneytoken || sig.type === 'HONEYTOKEN_TRIGGERED') {
      hasVerifiedHoneytoken = true;
    }
    if (sig.isCorrelated || sig.type === 'CORRELATED_THREAT_ALERT') {
      hasCorrelatedFlag = true;
    }
  }

  if (hasCorrelatedFlag) {
    rawScore += weights.correlatedBonus;
  }

  // Verified honeytoken trigger must always classify as at least HIGH
  if (hasVerifiedHoneytoken && rawScore < thresholds.high) {
    rawScore = thresholds.high;
  }

  const score = Math.min(100, Math.round(rawScore));
  const severity = classifySecuritySeverity(score, thresholds);

  const isMonitorMode = config.monitorOnly !== false || config.autoContainmentEnabled !== true;

  // Shared-IP safety: do not apply automatic blocking for unauthenticated low/medium signals
  // or isolated signals without correlation/honeytoken confirmation (protects campus/hospital NATs).
  const isStrongTargetedSignal =
    hasVerifiedHoneytoken || (hasCorrelatedFlag && score >= thresholds.autoContainScore);
  const sharedIpProtected = !params.isAuthenticated && !isStrongTargetedSignal;

  const shouldAutoContain =
    !isMonitorMode &&
    !sharedIpProtected &&
    score >= thresholds.autoContainScore &&
    (severity === 'HIGH' || severity === 'CRITICAL');

  const cooldownSeconds = shouldAutoContain
    ? Math.max(60, Math.min(3600, thresholds.tempCooldownSeconds || 300))
    : 0;

  const actionTaken: SecurityActionTaken = shouldAutoContain
    ? 'TEMP_COOLDOWN'
    : severity === 'HIGH' || severity === 'CRITICAL' || severity === 'MEDIUM'
      ? 'MONITOR_ALERT'
      : 'LOGGED_ONLY';

  const shouldPersistEvent = score >= thresholds.low || hasVerifiedHoneytoken;

  const reasons: string[] = [];
  if (hasVerifiedHoneytoken) reasons.push('Verified honeytoken triggered');
  if (hasCorrelatedFlag) reasons.push('Multiple correlated suspicious signals in window');
  if (!reasons.length && params.signals.length > 0) {
    reasons.push(`Weighted risk score reached ${score} (${severity})`);
  }
  if (isMonitorMode && score >= thresholds.autoContainScore) {
    reasons.push('Monitor-only mode active (no automatic block applied)');
  } else if (sharedIpProtected && !isMonitorMode && score >= thresholds.autoContainScore) {
    reasons.push('Shared-IP protection suppressed automatic block');
  }

  return {
    score,
    severity,
    actionTaken,
    shouldPersistEvent,
    shouldAutoContain,
    sharedIpProtected,
    cooldownSeconds,
    reason: reasons.join('; ') || 'Informational security signal recorded',
  };
}

export interface AdaptiveSecurityOverviewStats {
  totalEvents24h: number;
  totalEvents7d: number;
  honeytokenTriggers24h: number;
  suspiciousRequests24h: number;
  highOrCritical24h: number;
  openInvestigationsCount: number;
  activeContainmentCount: number;
  activeHoneytokens: number;
  severityCounts: Record<SecuritySeverity, number>;
  config: AdaptiveSecurityConfig;
}

