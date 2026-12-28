-- ============================================================================
-- IMA-MSN QUIZ PLATFORM — CLOUDFLARE D1 INITIAL SCHEMA (0001)
-- Scope: Operational quiz data ONLY (zero duplicated participant PII).
-- Identity reference: Firebase Auth UID (`user_id`) strictly.
-- Auth, user profiles, roles, org metadata, quiz catalog, and question bank
-- remain in Firebase Auth / Cloud Firestore until an approved cutover.
-- ============================================================================

PRAGMA foreign_keys = ON;

-- 1. Participant Quiz Enrollments (atomic uniqueness, no PII duplicated)
CREATE TABLE IF NOT EXISTS quiz_enrollments (
  enrollment_id TEXT PRIMARY KEY,
  quiz_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'REGISTERED'
    CHECK (status IN ('REGISTERED', 'WAITLISTED', 'CANCELLED')),
  waitlist_position INTEGER
    CHECK (waitlist_position IS NULL OR waitlist_position > 0),
  consent_version TEXT,
  consent_hash TEXT,
  consent_accepted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (quiz_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_enrollments_user_status
  ON quiz_enrollments (user_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_enrollments_quiz_status
  ON quiz_enrollments (quiz_id, status, created_at ASC);

-- 2. Quiz Sessions (individual exam container or synchronized live session)
--    Persists meaningful state transitions and deadlines only — never per-second ticks.
CREATE TABLE IF NOT EXISTS quiz_sessions (
  session_id TEXT PRIMARY KEY,
  quiz_id TEXT NOT NULL,
  mode TEXT NOT NULL
    CHECK (mode IN ('INDIVIDUAL', 'SYNCHRONIZED')),
  status TEXT NOT NULL DEFAULT 'WAITING'
    CHECK (status IN ('WAITING', 'LIVE', 'PAUSED', 'ENDED')),
  current_question_index INTEGER NOT NULL DEFAULT 0
    CHECK (current_question_index >= 0),
  current_question_id TEXT,
  question_time_limit_sec INTEGER NOT NULL DEFAULT 30
    CHECK (question_time_limit_sec > 0),
  question_released_at INTEGER,
  question_deadline_at INTEGER,
  timer_status TEXT NOT NULL DEFAULT 'IDLE'
    CHECK (timer_status IN ('IDLE', 'RUNNING', 'PAUSED', 'EXPIRED')),
  timer_paused_remaining_ms INTEGER
    CHECK (timer_paused_remaining_ms IS NULL OR timer_paused_remaining_ms >= 0),
  timer_total_paused_ms INTEGER NOT NULL DEFAULT 0
    CHECK (timer_total_paused_ms >= 0),
  responses_locked INTEGER NOT NULL DEFAULT 0
    CHECK (responses_locked IN (0, 1)),
  answer_revealed INTEGER NOT NULL DEFAULT 0
    CHECK (answer_revealed IN (0, 1)),
  leaderboard_version INTEGER NOT NULL DEFAULT 0
    CHECK (leaderboard_version >= 0),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_quiz_status
  ON quiz_sessions (quiz_id, status, updated_at DESC);

-- 3. Session Participants (presence & host/participant membership per session)
CREATE TABLE IF NOT EXISTS session_participants (
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'PARTICIPANT'
    CHECK (role IN ('PARTICIPANT', 'HOST')),
  joined_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  active_tab_id TEXT,
  kicked_out INTEGER NOT NULL DEFAULT 0
    CHECK (kicked_out IN (0, 1)),
  violation_count INTEGER NOT NULL DEFAULT 0
    CHECK (violation_count >= 0),
  PRIMARY KEY (session_id, user_id),
  FOREIGN KEY (session_id) REFERENCES quiz_sessions (session_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_session_participants_user
  ON session_participants (user_id, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_session_participants_role
  ON session_participants (session_id, role, kicked_out);

-- 4. Quiz Attempts (one authoritative attempt per user per session)
--    `option_maps_json` is strictly server-only and NEVER returned to participants.
CREATE TABLE IF NOT EXISTS quiz_attempts (
  attempt_id TEXT PRIMARY KEY,
  quiz_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'IN_PROGRESS'
    CHECK (status IN ('IN_PROGRESS', 'SUBMITTED', 'AUTO_SUBMITTED')),
  question_order_json TEXT NOT NULL DEFAULT '[]',
  option_maps_json TEXT NOT NULL DEFAULT '{}',
  started_at INTEGER NOT NULL,
  deadline_at INTEGER,
  submitted_at INTEGER,
  auto_submitted INTEGER NOT NULL DEFAULT 0
    CHECK (auto_submitted IN (0, 1)),
  current_question_index INTEGER NOT NULL DEFAULT 0
    CHECK (current_question_index >= 0),
  last_active_at INTEGER NOT NULL,
  recovery_token TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
    CHECK (version >= 1),
  UNIQUE (session_id, user_id),
  FOREIGN KEY (session_id) REFERENCES quiz_sessions (session_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_attempts_quiz_status
  ON quiz_attempts (quiz_id, status, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_attempts_user
  ON quiz_attempts (user_id, quiz_id, started_at DESC);

-- 5. Quiz Responses (idempotent, one authoritative row per session/user/question)
CREATE TABLE IF NOT EXISTS quiz_responses (
  response_id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  quiz_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  selected_option_index INTEGER
    CHECK (selected_option_index IS NULL OR selected_option_index >= 0),
  is_correct INTEGER
    CHECK (is_correct IS NULL OR is_correct IN (0, 1)),
  awarded_marks REAL,
  max_marks REAL,
  response_time_ms INTEGER NOT NULL DEFAULT 0
    CHECK (response_time_ms >= 0),
  idempotency_key TEXT NOT NULL,
  submitted_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (session_id, user_id, question_id),
  FOREIGN KEY (attempt_id) REFERENCES quiz_attempts (attempt_id) ON DELETE CASCADE,
  FOREIGN KEY (session_id) REFERENCES quiz_sessions (session_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_responses_attempt_question
  ON quiz_responses (attempt_id, question_id);

CREATE INDEX IF NOT EXISTS idx_responses_quiz_question
  ON quiz_responses (quiz_id, question_id);

CREATE INDEX IF NOT EXISTS idx_responses_session_user
  ON quiz_responses (session_id, user_id, submitted_at ASC);

CREATE INDEX IF NOT EXISTS idx_responses_idempotency
  ON quiz_responses (session_id, user_id, idempotency_key);

-- 6. Quiz Results (calculated server-side; zero PII duplicated)
CREATE TABLE IF NOT EXISTS quiz_results (
  result_id TEXT PRIMARY KEY,
  quiz_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  total_score REAL NOT NULL DEFAULT 0,
  max_possible_score REAL NOT NULL DEFAULT 0,
  correct_count INTEGER NOT NULL DEFAULT 0
    CHECK (correct_count >= 0),
  incorrect_count INTEGER NOT NULL DEFAULT 0
    CHECK (incorrect_count >= 0),
  unanswered_count INTEGER NOT NULL DEFAULT 0
    CHECK (unanswered_count >= 0),
  total_response_time_ms INTEGER NOT NULL DEFAULT 0
    CHECK (total_response_time_ms >= 0),
  rank INTEGER
    CHECK (rank IS NULL OR rank > 0),
  approval_status TEXT NOT NULL DEFAULT 'NOT_PREPARED'
    CHECK (approval_status IN ('NOT_PREPARED', 'AWAITING_APPROVAL', 'APPROVED_PUBLISHED', 'REJECTED')),
  finalized_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (quiz_id, user_id),
  FOREIGN KEY (attempt_id) REFERENCES quiz_attempts (attempt_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_results_leaderboard
  ON quiz_results (quiz_id, total_score DESC, total_response_time_ms ASC, correct_count DESC, finalized_at ASC);

CREATE INDEX IF NOT EXISTS idx_results_approval_rank
  ON quiz_results (quiz_id, approval_status, rank ASC);
