// ============================================================================
// SAFE STATUS & ENUM DISPLAY FORMATTERS
// Guards UI and export layers against undefined, null, or malformed legacy
// Firestore fields without mutating stored records or altering workflow logic.
// ============================================================================

import type { IntegrityReviewStatus } from './types';

export type ResolvedIntegrityReviewStatus = IntegrityReviewStatus | 'NOT_FLAGGED';

export function formatEnumLabel(value: unknown, fallback = 'UNKNOWN'): string {
  if (typeof value !== 'string') {
    return fallback;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return fallback;
  }
  return trimmed.replace(/_/g, ' ');
}

export function resolveIntegrityReviewStatus(
  summary: {
    reviewStatus?: IntegrityReviewStatus | string | null;
    flaggedForHumanReview?: boolean | null;
  } | null | undefined
): ResolvedIntegrityReviewStatus {
  if (!summary) {
    return 'NOT_FLAGGED';
  }
  if (typeof summary.reviewStatus === 'string') {
    const trimmed = summary.reviewStatus.trim();
    if (trimmed) {
      return trimmed as IntegrityReviewStatus;
    }
  }
  return summary.flaggedForHumanReview ? 'PENDING_REVIEW' : 'NOT_FLAGGED';
}

export function formatIntegrityReviewStatus(
  summary: {
    reviewStatus?: IntegrityReviewStatus | string | null;
    flaggedForHumanReview?: boolean | null;
  } | null | undefined
): string {
  return formatEnumLabel(resolveIntegrityReviewStatus(summary), 'NOT FLAGGED');
}

export function formatResultApprovalStatus(
  value: unknown,
  fallback = 'NOT PREPARED'
): string {
  return formatEnumLabel(value, fallback);
}

export function formatCompetitionScope(
  value: unknown,
  fallback = 'Unspecified'
): string {
  return formatEnumLabel(value, fallback);
}
