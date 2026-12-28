# IMA-MSN Quiz Database Optimization & Cloudflare D1 Integration

## 1. Current State vs Target Architecture

- **Production Today (Unchanged)**: `React Frontend -> Cloudflare Worker (ima-msn-quiz-api) -> Firebase Auth + Cloud Firestore`
- **Target Hybrid Architecture**:
  - **Firebase Auth & Cloud Firestore**: Authentication, users, roles, org metadata, app config, quiz catalog, question bank, answer keys, audit logs, security centre, and legacy historical records.
  - **Cloudflare D1 (`QUIZ_DB`)**: Operational high-contention quiz tables referenced strictly by Firebase Auth UID (zero duplicated participant email, mobile, phone, or profile PII):
    1. `quiz_enrollments`
    2. `quiz_sessions`
    3. `session_participants`
    4. `quiz_attempts`
    5. `quiz_responses`
    6. `quiz_results`

## 2. Phase 1 Audit Findings (Firestore Bottlenecks)

1. **`worker/src/handlers/examHandlers.ts`**:
   - `handleSubmitExamAnswer` reads/patches `quiz_sessions/{id}` on every answer write, coupling answer throughput to session metadata updates.
   - `handleOpenExamQuestion` runs a full Firestore transaction on every question open just to update timestamps/index.
   - `handleSubmitExamSession` patches shared `quizzes/{id}` counters (`activeSessionCount`/`submittedSessionCount`), creating a single-document hot-spot when 100 participants submit simultaneously.
2. **`worker/src/handlers/liveHandlers.ts`**:
   - `handleSubmitLiveAnswer` runs transactions reading/touching the single shared `live_sessions/{quizId}` doc on every concurrent answer submission.
   - `recomputeAndSyncLeaderboard` scans all `live_responses`, `quiz_sessions`, and `integrity_events` per sync and writes a single `live_leaderboards/{quizId}` doc.
3. **`worker/src/handlers/resultsAndCatalogHandlers.ts`**:
   - `handleRegisterForQuiz` transactions touch the shared `quizzes/{id}` counter document during registration spikes.

### Optimizations Achievable Without D1
- Decouple per-answer writes from patching `quiz_sessions` / `live_sessions` metadata.
- Cache immutable quiz definitions and question lists briefly in Worker memory (respecting dispute updates).
- Keep timer synchronization tick-free (persist `question_released_at`, `question_deadline_at`, and pause offsets only).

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
- The target workload of **50–100 simultaneous participants** (30 questions each) is well within Cloudflare D1 + Worker HTTP polling/state-transition architecture with zero hot-doc writes.
- Re-evaluate Durable Objects only if the platform later migrates synchronized live quizzes to WebSocket push broadcasts at >200–500 concurrent participants per room or requires sub-second server-pushed timer ticks across thousands of clients.

## 5. Staging Provisioning & Rollback Plan

### One-Time Provisioning (Requires Cloudflare Auth)
1. Provision staging D1 and apply migrations:
   ```bash
   export CLOUDFLARE_API_TOKEN="<token>"
   export CLOUDFLARE_ACCOUNT_ID="<account_id>"
   node worker/scripts/provision-d1.mjs --env staging
   ```
2. Uncomment `[[env.staging.d1_databases]]` in `worker/wrangler.toml` with the real UUID printed by the script.
3. Deploy staging Worker:
   ```bash
   npx --yes wrangler@4.177.0 deploy --config worker/wrangler.toml --env staging
   ```
4. Verify staging D1 health:
   ```bash
   curl -H "X-Health-Check-Secret: $WORKER_HEALTH_CHECK_SECRET" \
     https://ima-msn-quiz-api-staging.<subdomain>.workers.dev/api/d1/health
   ```
5. After staging pilot sign-off, repeat `--env production`, uncomment `[[d1_databases]]` with the real production UUID, and set GitHub Actions repository variable `D1_MIGRATIONS_ENABLED=true`.

### Safe Rollback
- Production defaults to `QUIZ_DB_MODE = "firestore"`; all legacy Firestore routes remain active and unmodified.
- To roll back any future D1 cutover, set `QUIZ_DB_MODE = "firestore"` and redeploy the Worker. No Firestore collections or fields are removed.
- Historical record migration and frontend traffic cutover are intentionally **not enabled** pending explicit approval.

## 6. Opt-In D1 Worker Routes

All routes enforce existing Firebase Auth + RBAC (`worker/src/router.ts`) and return `503 D1_NOT_BOUND` cleanly when `QUIZ_DB` is not attached:
- `GET /api/d1/health` (`X-Health-Check-Secret` or Global Admin)
- `GET /api/admin/d1/status` (Global Admin only)
- `POST /api/d1/quizzes/:quizId/enroll`
- `POST /api/d1/quizzes/:quizId/cancel-enrollment`
- `POST /api/d1/quizzes/:quizId/sessions` (Admin / assigned QM)
- `POST /api/d1/quizzes/:quizId/sessions/:sessionId/join`
- `POST /api/d1/quizzes/:quizId/sessions/:sessionId/timer` (Admin / assigned QM)
- `POST /api/d1/quizzes/:quizId/sessions/:sessionId/attempt`
- `POST /api/d1/quizzes/:quizId/sessions/:sessionId/responses`
- `POST /api/d1/quizzes/:quizId/sessions/:sessionId/finalize`
- `POST /api/d1/quizzes/:quizId/results/calculate` (Admin / assigned QM)
- `GET /api/d1/quizzes/:quizId/leaderboard`
- `GET /api/d1/quizzes/:quizId/my-result`
- `GET /api/d1/quizzes/:quizId/results/export` (Admin / assigned QM)
