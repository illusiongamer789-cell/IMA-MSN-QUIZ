# IMA-MSN Quiz Database Optimization & Cloudflare D1 Integration

## 1. Current State vs Target Architecture

- **Production Today (Unchanged):** `React Frontend -> Cloudflare Worker (ima-msn-quiz-api) -> Firebase Auth + Cloud Firestore`
- **Target Hybrid Architecture:**
  - **Firebase Auth & Cloud Firestore:** Authentication, users, roles, org metadata, app config, quiz catalog, question bank, answer keys, audit logs, security centre, and legacy historical records.
  - **Cloudflare D1 (`QUIZ_DB`):** Operational high-contention quiz tables referenced strictly by Firebase Auth UID (zero duplicated participant email, mobile, phone, password, full name, or college PII):
    1. `quiz_enrollments`
    2. `quiz_sessions`
    3. `session_participants`
    4. `quiz_attempts`
    5. `quiz_responses`
    6. `quiz_results`

## 2. Automated Staging Provisioning (`.github/workflows/d1-staging.yml`)

No manual Wrangler commands or hardcoded database UUIDs are required:

1. **GitHub Actions workflow:** Run **Actions → D1 Staging Provision and Deploy → Run workflow** (`workflow_dispatch` only; never runs automatically on push to `main`).
2. **Allowed operations:** `provision-and-deploy`, `migrate-and-verify`, `verify-only` (locked strictly to `environment: staging`).
3. **How binding works cleanly without modifying `worker/wrangler.toml`:**
   - `worker/scripts/provision-d1.mjs` finds or creates `ima-msn-quiz-db-staging` and validates the real Cloudflare UUID.
   - It writes an ephemeral `0o600` Wrangler TOML config in `RUNNER_TEMP` with `QUIZ_DB` bound to that real UUID and absolute `main` / `migrations_dir` paths.
   - It runs `wrangler d1 migrations apply --remote` and remote schema verification (6 tables, 13 indexes, 0 PII columns, foreign key definitions, `d1_migrations` history).
   - On `provision-and-deploy`, it deploys `ima-msn-quiz-api-staging` using that same ephemeral config, then deletes the temporary config file in `finally`.

### Regional Placement Hint (`apac`)
- The staging provisioning workflow defaults to `D1_LOCATION: apac` (`wrangler@4.177.0 d1 create <name> --location apac`), which is the intended regional placement hint for users in India.
- **`apac` is a regional Asia-Pacific placement hint, NOT a guarantee of physical data residency in Mumbai or India.**
- Cloudflare D1 placement is chosen **only when creating a new database**. Existing databases cannot be moved in place — changing placement later requires creating a replacement database and migrating data.
- If a database already exists, `worker/scripts/provision-d1.mjs` reuses it without recreating or moving it and records `placementApplied: false` in the summary.
- After deleting the old staging database manually, trigger **Actions → D1 Staging Provision and Deploy → Run workflow** with `operation: provision-and-deploy` and `environment: staging` to recreate `ima-msn-quiz-db-staging` in `apac`, apply all migrations, verify schema, and redeploy `ima-msn-quiz-api-staging` bound to the new UUID.

### Required GitHub Settings
- **Environment:** `GitHub Repository → Settings → Environments → New environment → staging`
- **Minimum required secrets in `staging`:**
  - `CLOUDFLARE_API_TOKEN` (minimum Cloudflare permissions: **Account → D1 → Edit**, **Account → Workers Scripts → Edit**)
  - `CLOUDFLARE_ACCOUNT_ID`
- **Optional secrets/vars in `staging`:**
  - Variable `STAGING_WORKER_URL` (set after first deploy to enable automated live `/health`, `/api/d1/health`, and `401/403` RBAC checks)
  - Secret `WORKER_HEALTH_CHECK_SECRET` (for authenticated `/api/d1/health` verification; use a separate value from production)

## 3. Source-of-Truth Matrix

| Domain | Source of Truth (Now) | Target After Approved Cutover |
| :--- | :--- | :--- |
| Auth & Identity (UID, tokens) | Firebase Auth | Firebase Auth |
| User profiles, PII, roles | Cloud Firestore | Cloud Firestore |
| Quiz catalog, questions, answer keys | Cloud Firestore | Cloud Firestore |
| Enrollments (`quiz_enrollments`) | Cloud Firestore | Cloudflare D1 |
| Live/exam sessions (`quiz_sessions`) | Cloud Firestore | Cloudflare D1 |
| Session presence (`session_participants`) | Cloud Firestore | Cloudflare D1 |
| Attempts & recovery (`quiz_attempts`) | Cloud Firestore | Cloudflare D1 |
| Answer submissions (`quiz_responses`) | Cloud Firestore | Cloudflare D1 |
| Calculated scores & ranks (`quiz_results`) | Cloud Firestore | Cloudflare D1 |

## 4. Durable Objects Evaluation

**Recommendation: Do NOT adopt Durable Objects yet.**
- Target workload (50–100 simultaneous participants, 30 questions each) is well within D1 + Worker HTTP state-transition architecture with zero hot-document writes.
- Re-evaluate only if synchronized live quizzes later adopt WebSocket push broadcasts at >200–500 concurrent participants per room.

## 5. Rollback & Recovery Plan

> **Important:** Toggling `QUIZ_DB_MODE` back to `"firestore"` switches **new routing** back to Firestore, but does **not** automatically move rows already written to D1.

### Staging Rollback
1. Stop invoking staging D1 endpoints (or redeploy the previous staging Worker version via Cloudflare Dashboard / Wrangler).
2. Existing D1 tables and responses remain intact (the provisioning script never drops tables or deletes databases).
3. To inspect or export already-recorded rows before any schema repair, run `GET /api/d1/quizzes/:quizId/results/export` (Admin/QM) or query via authenticated Wrangler.

### Partial Migration Failure Recovery
1. Migrations are forward-only and tracked in `d1_migrations`. A failed migration halts deployment immediately before any Worker deploy runs.
2. Fix the failing SQL in a new migration file (or repair the unapplied statement) and rerun `migrate-and-verify`.
3. Unique constraints (`(quiz_id, user_id)`, `(session_id, user_id)`, `(session_id, user_id, question_id)`) prevent duplicate enrollments, attempts, and responses across retries.

### Future Production Cutover Safeguards
- Production remains strictly on `QUIZ_DB_MODE = "firestore"` in `worker/wrangler.toml`.
- `vars.D1_MIGRATIONS_ENABLED` in `.github/workflows/deploy-all.yml` remains **unset/false** and additionally requires an uncommented real production `database_id` in `worker/wrangler.toml` plus `--allow-production`.
- Any future production cutover requires a separate approved runbook covering final export/reconciliation if falling back to Firestore.

## 6. Opt-In D1 Worker Routes

All routes enforce existing Firebase Auth + RBAC (`worker/src/router.ts`) and return `503 D1_NOT_BOUND` cleanly when `QUIZ_DB` is not attached:
- `GET /api/d1/health` (`X-Health-Check-Secret` or Global Admin)
- `GET /api/admin/d1/status` (Global Admin only)
- `POST /api/d1/quizzes/:quizId/enroll` (checks `registrationOpen` and active status)
- `POST /api/d1/quizzes/:quizId/cancel-enrollment`
- `POST /api/d1/quizzes/:quizId/sessions` (Admin / assigned QM)
- `POST /api/d1/quizzes/:quizId/sessions/:sessionId/join` (checks `session.quiz_id === quizId`)
- `POST /api/d1/quizzes/:quizId/sessions/:sessionId/timer` (Admin / assigned QM)
- `POST /api/d1/quizzes/:quizId/sessions/:sessionId/attempt` (strips `option_maps_json`)
- `POST /api/d1/quizzes/:quizId/sessions/:sessionId/responses` (strict integer/null validation, blocks PAUSED/ENDED/locked/expired)
- `POST /api/d1/quizzes/:quizId/sessions/:sessionId/finalize`
- `POST /api/d1/quizzes/:quizId/results/calculate` (Admin / assigned QM)
- `GET /api/d1/quizzes/:quizId/leaderboard` (checks `leaderboardEnabled` & `APPROVED_PUBLISHED` for non-staff)
- `GET /api/d1/quizzes/:quizId/my-result` (enforces `APPROVED_PUBLISHED` for non-staff)
- `GET /api/d1/quizzes/:quizId/results/export` (Admin / assigned QM)
