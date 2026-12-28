import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatCompetitionScope,
  formatEnumLabel,
  formatIntegrityReviewStatus,
  formatResultApprovalStatus,
  resolveIntegrityReviewStatus,
} from './statusFormat';

test('formatEnumLabel formats valid values and safely falls back on undefined, null, empty, or non-string values', () => {
  assert.equal(formatEnumLabel('PENDING_REVIEW'), 'PENDING REVIEW');
  assert.equal(formatEnumLabel('APPROVED_PUBLISHED'), 'APPROVED PUBLISHED');
  assert.equal(formatEnumLabel('QUIZ_MASTER', 'USER'), 'QUIZ MASTER');
  assert.equal(formatEnumLabel('  IN_REVIEW  ', 'UNKNOWN'), 'IN REVIEW');
  assert.equal(formatEnumLabel(undefined, 'NOT PREPARED'), 'NOT PREPARED');
  assert.equal(formatEnumLabel(null, 'NOT PREPARED'), 'NOT PREPARED');
  assert.equal(formatEnumLabel('', 'FALLBACK'), 'FALLBACK');
  assert.equal(formatEnumLabel('   ', 'FALLBACK'), 'FALLBACK');
  assert.equal(formatEnumLabel(123 as unknown, 'FALLBACK'), 'FALLBACK');
  assert.equal(formatEnumLabel({} as unknown, 'FALLBACK'), 'FALLBACK');
});

test('resolveIntegrityReviewStatus and formatIntegrityReviewStatus handle missing, null, flagged, and valid statuses', () => {
  assert.equal(resolveIntegrityReviewStatus(undefined), 'NOT_FLAGGED');
  assert.equal(resolveIntegrityReviewStatus(null), 'NOT_FLAGGED');
  assert.equal(resolveIntegrityReviewStatus({ reviewStatus: undefined, flaggedForHumanReview: false }), 'NOT_FLAGGED');
  assert.equal(resolveIntegrityReviewStatus({ reviewStatus: null, flaggedForHumanReview: false }), 'NOT_FLAGGED');
  assert.equal(resolveIntegrityReviewStatus({ reviewStatus: '', flaggedForHumanReview: true }), 'PENDING_REVIEW');
  assert.equal(resolveIntegrityReviewStatus({ reviewStatus: undefined, flaggedForHumanReview: true }), 'PENDING_REVIEW');
  assert.equal(resolveIntegrityReviewStatus({ reviewStatus: null, flaggedForHumanReview: true }), 'PENDING_REVIEW');
  assert.equal(resolveIntegrityReviewStatus({ reviewStatus: 'CLEARED', flaggedForHumanReview: true }), 'CLEARED');
  assert.equal(resolveIntegrityReviewStatus({ reviewStatus: 'REVIEWED', flaggedForHumanReview: false }), 'REVIEWED');
  assert.equal(resolveIntegrityReviewStatus({ reviewStatus: 'ESCALATED', flaggedForHumanReview: true }), 'ESCALATED');
  assert.equal(resolveIntegrityReviewStatus({ reviewStatus: 'PENDING_REVIEW', flaggedForHumanReview: false }), 'PENDING_REVIEW');

  assert.equal(formatIntegrityReviewStatus(undefined), 'NOT FLAGGED');
  assert.equal(formatIntegrityReviewStatus({ reviewStatus: undefined, flaggedForHumanReview: false }), 'NOT FLAGGED');
  assert.equal(formatIntegrityReviewStatus({ reviewStatus: null, flaggedForHumanReview: true }), 'PENDING REVIEW');
  assert.equal(formatIntegrityReviewStatus({ reviewStatus: 'CLEARED', flaggedForHumanReview: true }), 'CLEARED');
  assert.equal(formatIntegrityReviewStatus({ reviewStatus: 'ESCALATED', flaggedForHumanReview: true }), 'ESCALATED');
});

test('formatResultApprovalStatus and formatCompetitionScope preserve valid labels and handle legacy missing fields', () => {
  assert.equal(formatResultApprovalStatus('NOT_PREPARED'), 'NOT PREPARED');
  assert.equal(formatResultApprovalStatus('AWAITING_APPROVAL'), 'AWAITING APPROVAL');
  assert.equal(formatResultApprovalStatus('APPROVED_PUBLISHED'), 'APPROVED PUBLISHED');
  assert.equal(formatResultApprovalStatus('REJECTED'), 'REJECTED');
  assert.equal(formatResultApprovalStatus(undefined), 'NOT PREPARED');
  assert.equal(formatResultApprovalStatus(null), 'NOT PREPARED');
  assert.equal(formatResultApprovalStatus(''), 'NOT PREPARED');

  assert.equal(formatCompetitionScope('NATIONAL_COUNCIL'), 'NATIONAL COUNCIL');
  assert.equal(formatCompetitionScope('STATE_LEVEL'), 'STATE LEVEL');
  assert.equal(formatCompetitionScope('INTERCOLLEGE'), 'INTERCOLLEGE');
  assert.equal(formatCompetitionScope(undefined), 'Unspecified');
  assert.equal(formatCompetitionScope(null), 'Unspecified');
});
