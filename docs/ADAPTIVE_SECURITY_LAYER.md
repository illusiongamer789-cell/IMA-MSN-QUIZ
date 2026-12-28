# IMA-MSN Adaptive Security Layer — Honeytokens & Bot Detection

Production website: `https://ima-msn-national.web.app`  
Backend gateway: Cloudflare Worker (`ima-msn-quiz-api`) on Workers Free Plan + Firebase Authentication + Cloud Firestore.  
This implementation focuses **exclusively** on honeytokens, automated activity detection, risk scoring, security monitoring, and graduated temporary containment.

---

## 1. Architecture Summary

- **Shared Policy & Risk Engine** (`shared/adaptiveSecurity.ts`): Weighted scoring (`INFORMATIONAL`, `LOW`, `MEDIUM`, `HIGH`, `CRITICAL`), event correlation, default `MONITOR-ONLY` mode, and shared-IP protection.
- **Worker Detection & Honeytoken Engine** (`worker/src/security/adaptiveSecurity.ts`): Extends the existing `worker/src/security/reconGuard.ts` decoy endpoints, synthetic canary IDs, and SHA-256 `hashClientKey` helper without duplicating authentication or audit-logging systems.
- **Admin Security Centre API** (`worker/src/handlers/securityHandlers.ts`): Strictly restricted to Super Admin (`devanshshah768@gmail.com`) and Global/National Admins (`role === 'ADMIN'` with empty `adminStateScope`). State Admins, Quiz Masters, and Participants receive `403`.
- **Admin Security Centre UI** (`src/components/admin/SecurityCentrePanel.tsx`): Located at **Admin Dashboard → Security Centre**. Displays real Firestore data only.

---

## 2. Honeytoken Lifecycle & Decoy Endpoints

1. **Generation**: Web Crypto CSPRNG (192 bits of entropy), formatted as `htk_<base64url>`.
2. **Storage**: Only `tokenHash` (HMAC-SHA256 using `HONEYTOKEN_SECRET` if configured, otherwise SHA-256) and a short non-secret hint (`htk_...xxxxxx`) are stored in `security_honeytokens`. Plaintext tokens are returned **once** upon creation or rotation.
3. **Lifecycle**: Supports multiple active tokens, expiration (`expiresAt`), revocation (`REVOKED`), and rotation (`ROTATED` with successor linkage).
4. **Decoy Endpoints**: Reuses the 22 non-overlapping decoy endpoints in `worker/src/security/reconGuard.ts` (e.g., `/api/admin/export-all`, `/api/internal/config`, `/api/question-bank/export`, `/api/backup/firestore`, etc.). Decoy endpoints never read or modify production collections and always return generic `401`/`404` responses without disclosing whether a submitted token was valid.
5. **Observation Limit**: Reading a token passively inside an external context cannot be detected by our server. Detection occurs only when a token is presented to a monitored endpoint (`X-Honey-Token`, `X-IMA-Internal-Key`, `X-Internal-Token`, `X-Export-Key`, `Authorization: Bearer htk_...`, or decoy query parameters `token`/`api_key`/`key`).

---

## 3. Automated Detection Signals & Containment

Signals tracked (zero UA-only decisions; no paid Cloudflare Bot Management assumptions):
- Verified honeytoken triggers (`HONEYTOKEN_TRIGGERED`, always `>= HIGH`)
- Decoy endpoint hits (`DECOY_ENDPOINT_HIT`)
- Synthetic canary ID probes (`CANARY_ACCESS_ATTEMPT`)
- Repeated unknown-route discovery (`ENDPOINT_ENUMERATION_DETECTED`)
- Sequential question access (`QUESTION_BANK_ENUMERATION`)
- Abnormal pagination depth (`ABNORMAL_PAGINATION_ACCESS`)
- Repeated result/PII exports (`REPEATED_EXPORT_ACTIVITY`)
- Abnormal registration bursts (`ABNORMAL_REGISTRATION_ACTIVITY`)
- Abnormal request frequency (`REQUEST_RATE_ANOMALY`)
- Available `request.cf` metadata (`country`, `asn`, and optional `botManagement` fields if present)

Containment guarantees:
- **Default**: `MONITOR-ONLY` mode (`SECURITY_MONITOR_ONLY=true`, `SECURITY_AUTO_CONTAINMENT_ENABLED=false`).
- **Shared-IP safety**: Unauthenticated low/medium or isolated signals do not trigger broad IP blocking.
- **Temporary only**: When auto-containment is explicitly enabled by a Global Admin, only temporary scoped `429` cooldowns (`tempCooldownSeconds`) are applied — never permanent automatic bans.
- **Zero exam interference**: No decoy questions or records are ever injected into real quizzes, responses, participants, or exports.

---

## 4. Worker Environment Variables & Secrets

Non-secret defaults in `worker/wrangler.toml`:
- `HONEYTOKEN_DETECTION_ENABLED = "true"`
- `SECURITY_MONITOR_ONLY = "true"`
- `SECURITY_AUTO_CONTAINMENT_ENABLED = "false"`
- `SECURITY_EVENT_RETENTION_DAYS = "90"`

Secret to configure via Wrangler CLI (never commit to git or expose via `VITE_*`):

```bash
cd worker
npx wrangler secret put HONEYTOKEN_SECRET
```

Use a cryptographically random value of at least 16–32 bytes (for example: `openssl rand -base64 32`).

---

## 5. Manual Deployment Steps

1. Set `HONEYTOKEN_SECRET` in Cloudflare Worker secrets (`npx wrangler secret put HONEYTOKEN_SECRET`).
2. Deploy Firestore rules and composite indexes:
   ```bash
   firebase deploy --only firestore:rules,firestore:indexes
   ```
3. Push changes to trigger existing GitHub Actions workflows (keeps `npm ci` intact) or deploy Worker & Hosting via existing pipelines.
4. Open **Admin Dashboard → Security Centre** as a Global/Super Admin, verify monitor-only mode is active, create a test honeytoken, and validate a test hit against a decoy route.
5. Configure a Firestore TTL policy on `security_events.expiresAt` in Google Cloud Console if automated server-side expiry cleanup is desired.

---

## 6. Limitations

- In-isolate cooldown and sliding-window counters reset on Worker isolate recycling (Cloudflare Workers Free Plan has no shared KV/Durable Objects).
- `HONEYTOKEN_SECRET` rotation requires regenerating/rotating active honeytokens because existing hashes were computed with the previous secret.
- Passively scraped public text or tokens never sent back to a monitored Worker endpoint cannot be observed.
