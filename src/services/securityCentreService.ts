// ============================================================================
// ADMIN SECURITY CENTRE CLIENT SERVICE (WORKER-BACKED, GLOBAL ADMIN ONLY)
// Zero plaintext honeytokens stored locally; zero fake/demo fallback data.
// ============================================================================

import type {
  AdaptiveSecurityConfig,
  AdaptiveSecurityOverviewStats,
  HoneytokenDecoyType,
  PublicHoneytokenView,
  SecurityEventRecord,
  SecurityInvestigationStatus,
  SecuritySeverity,
} from '../../shared/adaptiveSecurity';
import { workerGet, workerPost } from '../lib/workerClient';

export interface SecurityEventListResponse {
  items: SecurityEventRecord[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface SecurityEventDetailResponse {
  event: SecurityEventRecord;
  relatedEvents: SecurityEventRecord[];
}

export interface HoneytokenListResponse {
  tokens: PublicHoneytokenView[];
  recentTriggers: SecurityEventRecord[];
}

export function getSecurityOverview(): Promise<AdaptiveSecurityOverviewStats> {
  return workerGet<AdaptiveSecurityOverviewStats>('/api/admin/security/overview');
}

export function listSecurityEvents(params?: {
  severity?: SecuritySeverity | '';
  eventType?: string;
  status?: SecurityInvestigationStatus | '';
  from?: number;
  to?: number;
  limit?: number;
  cursor?: string | null;
}): Promise<SecurityEventListResponse> {
  const qs = new URLSearchParams();
  if (params?.severity) qs.set('severity', params.severity);
  if (params?.eventType) qs.set('eventType', params.eventType);
  if (params?.status) qs.set('status', params.status);
  if (params?.from && params.from > 0) qs.set('from', String(params.from));
  if (params?.to && params.to > 0) qs.set('to', String(params.to));
  if (params?.limit) qs.set('limit', String(params.limit));
  if (params?.cursor) qs.set('cursor', params.cursor);
  const query = qs.toString();
  return workerGet<SecurityEventListResponse>(
    `/api/admin/security/events${query ? `?${query}` : ''}`
  );
}

export function getSecurityEventDetail(eventId: string): Promise<SecurityEventDetailResponse> {
  return workerGet<SecurityEventDetailResponse>(
    `/api/admin/security/events/${encodeURIComponent(eventId)}`
  );
}

export function updateSecurityEventInvestigation(params: {
  eventId: string;
  investigationStatus: SecurityInvestigationStatus;
  investigationNotes?: string;
}): Promise<{ event: SecurityEventRecord }> {
  return workerPost<{ event: SecurityEventRecord }>(
    `/api/admin/security/events/${encodeURIComponent(params.eventId)}/investigate`,
    {
      investigationStatus: params.investigationStatus,
      ...(params.investigationNotes !== undefined
        ? { investigationNotes: params.investigationNotes }
        : {}),
    }
  );
}

export function listHoneytokens(): Promise<HoneytokenListResponse> {
  return workerGet<HoneytokenListResponse>('/api/admin/security/honeytokens');
}

export function createHoneytoken(params: {
  label: string;
  decoyType: HoneytokenDecoyType;
  expiresInDays?: number;
  notes?: string;
}): Promise<{
  token: PublicHoneytokenView;
  oneTimePlaintextToken: string;
}> {
  return workerPost('/api/admin/security/honeytokens', {
    label: params.label,
    decoyType: params.decoyType,
    ...(params.expiresInDays !== undefined ? { expiresInDays: params.expiresInDays } : {}),
    ...(params.notes ? { notes: params.notes } : {}),
  });
}

export function revokeHoneytoken(tokenId: string): Promise<{ token: PublicHoneytokenView }> {
  return workerPost(`/api/admin/security/honeytokens/${encodeURIComponent(tokenId)}/revoke`, {});
}

export function rotateHoneytoken(tokenId: string): Promise<{
  previousToken: PublicHoneytokenView;
  newToken: PublicHoneytokenView;
  oneTimePlaintextToken: string;
}> {
  return workerPost(`/api/admin/security/honeytokens/${encodeURIComponent(tokenId)}/rotate`, {});
}

export function getAdaptiveSecurityConfig(): Promise<{ config: AdaptiveSecurityConfig }> {
  return workerGet('/api/admin/security/config');
}

export function updateAdaptiveSecurityConfig(params: {
  honeytokenDetectionEnabled?: boolean;
  monitorOnly?: boolean;
  autoContainmentEnabled?: boolean;
  eventRetentionDays?: number;
}): Promise<{ config: AdaptiveSecurityConfig }> {
  return workerPost('/api/admin/security/config', params);
}
