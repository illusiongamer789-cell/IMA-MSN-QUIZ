import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_ADAPTIVE_SECURITY_CONFIG,
  evaluateAdaptiveRisk,
} from '../../shared/adaptiveSecurity';
import {
  handleCreateHoneytoken,
  handleGetSecurityOverview,
  handleListHoneytokens,
  handleRevokeHoneytoken,
  handleRotateHoneytoken,
  handleUpdateSecurityConfig,
} from '../src/handlers/securityHandlers';
import { handleListQuizAppeals } from '../src/handlers/integrityHandlers';
import {
  generateHoneytoken,
  resetAdaptiveSecurityForTests,
  validateHoneytoken,
} from '../src/security/adaptiveSecurity';
import { resetReconGuardForTests } from '../src/security/reconGuard';
import { createWorkerFetchHandler } from '../src/router';
import type {
  AuthenticatedActor,
  DocSnapshot,
  FirestoreStore,
  QueryFilter,
  TransactionWriteOp,
  WorkerEnv,
} from '../src/types';

function createMemoryStore(): {
  store: FirestoreStore;
  docs: Map<string, Record<string, unknown>>;
} {
  const docs = new Map<string, Record<string, unknown>>();
  const applyOp = (op: TransactionWriteOp) => {
    if (op.type === 'set') {
      docs.set(op.path, structuredClone(op.data));
    } else if (op.type === 'patch') {
      const existing = docs.get(op.path) ?? {};
      docs.set(op.path, { ...existing, ...structuredClone(op.data) });
    } else if (op.type === 'delete') {
      docs.delete(op.path);
    }
  };
  const store: FirestoreStore = {
    async getDoc<T>(path: string): Promise<DocSnapshot<T> | null> {
      const data = docs.get(path);
      if (!data) return null;
      return {
        id: path.split('/').pop() ?? path,
        path,
        data: structuredClone(data) as T,
        updateTime: '2026-12-28T00:00:00Z',
      };
    },
    async setDoc(path, data) {
      docs.set(path, structuredClone(data));
    },
    async patchDoc(path, data) {
      const existing = docs.get(path) ?? {};
      docs.set(path, { ...existing, ...structuredClone(data) });
    },
    async deleteDoc(path) {
      docs.delete(path);
    },
    async queryCollection<T>(collectionId: string, filters: QueryFilter[]) {
      const prefix = `${collectionId}/`;
      const results: Array<DocSnapshot<T>> = [];
      for (const [path, data] of docs.entries()) {
        if (!path.startsWith(prefix)) continue;
        const ok = filters.every((f) => {
          const val = data[f.field];
          if (f.op === 'EQUAL') return val === f.value;
          return true;
        });
        if (ok) {
          results.push({
            id: path.slice(prefix.length),
            path,
            data: structuredClone(data) as T,
          });
        }
      }
      return results;
    },
    async batchWrite(ops) {
      for (const op of ops) applyOp(op);
    },
    async runTransaction(fn) {
      const pending: TransactionWriteOp[] = [];
      const result = await fn({
        getDoc: store.getDoc,
        set: (path, data) => pending.push({ type: 'set', path, data }),
        patch: (path, data) => pending.push({ type: 'patch', path, data }),
        delete: (path) => pending.push({ type: 'delete', path }),
      });
      for (const op of pending) applyOp(op);
      return result;
    },
  };
  return { store, docs };
}

const TEST_ENV: WorkerEnv = {
  FIREBASE_PROJECT_ID: 'ima-msn-national',
  FIREBASE_DATABASE_ID: 'test-db',
  ALLOWED_ORIGINS: 'https://ima-msn-national.web.app',
  HONEYTOKEN_SECRET: 'test-hmac-secret-at-least-32-chars-long!!',
  HONEYTOKEN_DETECTION_ENABLED: 'true',
  SECURITY_MONITOR_ONLY: 'true',
  SECURITY_AUTO_CONTAINMENT_ENABLED: 'false',
};

const GLOBAL_ADMIN: AuthenticatedActor = {
  uid: 'admin_global',
  email: 'devanshshah768@gmail.com',
  emailVerified: true,
  role: 'ADMIN',
  isSuperAdmin: true,
  user: {
    id: 'admin_global',
    uid: 'admin_global',
    email: 'devanshshah768@gmail.com',
    fullName: 'Super Admin',
    role: 'ADMIN',
    isActive: true,
    isSuperAdmin: true,
    createdAt: 1,
    updatedAt: 1,
  },
};

const STATE_ADMIN: AuthenticatedActor = {
  uid: 'admin_state',
  email: 'state@example.com',
  emailVerified: true,
  role: 'ADMIN',
  isSuperAdmin: false,
  user: {
    id: 'admin_state',
    uid: 'admin_state',
    email: 'state@example.com',
    fullName: 'State Admin',
    role: 'ADMIN',
    adminStateScope: 'Gujarat',
    isActive: true,
    isSuperAdmin: false,
    createdAt: 1,
    updatedAt: 1,
  },
};

const QUIZ_MASTER: AuthenticatedActor = {
  uid: 'qm_1',
  email: 'qm@example.com',
  emailVerified: true,
  role: 'QUIZ_MASTER',
  isSuperAdmin: false,
  user: {
    id: 'qm_1',
    uid: 'qm_1',
    email: 'qm@example.com',
    fullName: 'Quiz Master',
    role: 'QUIZ_MASTER',
    isActive: true,
    createdAt: 1,
    updatedAt: 1,
  },
};

test('honeytoken generation is unique, unpredictable, and never stores plaintext', async () => {
  resetAdaptiveSecurityForTests();
  const a = await generateHoneytoken(TEST_ENV);
  const b = await generateHoneytoken(TEST_ENV);

  assert.notEqual(a.plaintextToken, b.plaintextToken);
  assert.notEqual(a.tokenHash, b.tokenHash);
  assert.ok(a.plaintextToken.startsWith('htk_'));
  assert.ok(!a.tokenHash.includes(a.plaintextToken));
  assert.equal(a.tokenHash.length, 64);
});

test('honeytoken lifecycle: create, validate, revoke, expire, and rotate', async () => {
  resetAdaptiveSecurityForTests();
  const { store, docs } = createMemoryStore();
  const now = 1_700_000_000_000;

  const created = await handleCreateHoneytoken({
    store,
    env: TEST_ENV,
    actor: GLOBAL_ADMIN,
    body: { label: 'Internal Config Trap', decoyType: 'INTERNAL_CONFIG_API', expiresInDays: 7 },
    now,
  });

  // Stored document must not contain plaintext token
  const rawStored = docs.get(`security_honeytokens/${created.token.tokenId}`);
  assert.ok(rawStored);
  assert.equal(JSON.stringify(rawStored).includes(created.oneTimePlaintextToken), false);

  // Admin list view must omit tokenHash as well
  const list = await handleListHoneytokens({ store, actor: GLOBAL_ADMIN, now });
  assert.equal(list.tokens.length, 1);
  assert.equal('tokenHash' in list.tokens[0], false);

  // Valid token matches while ACTIVE
  const validCheck = await validateHoneytoken({
    store,
    env: TEST_ENV,
    candidateToken: created.oneTimePlaintextToken,
    now: now + 1000,
  });
  assert.equal(validCheck.matched, true);
  assert.equal(validCheck.effectiveStatus, 'ACTIVE');

  // Expired token does not match as ACTIVE
  const expiredCheck = await validateHoneytoken({
    store,
    env: TEST_ENV,
    candidateToken: created.oneTimePlaintextToken,
    now: now + 8 * 24 * 60 * 60 * 1000,
  });
  assert.equal(expiredCheck.matched, false);
  assert.equal(expiredCheck.effectiveStatus, 'EXPIRED');

  // Invalid token returns UNMATCHED
  const invalidCheck = await validateHoneytoken({
    store,
    env: TEST_ENV,
    candidateToken: 'htk_not_a_real_token_value_1234',
    now,
  });
  assert.equal(invalidCheck.matched, false);
  assert.equal(invalidCheck.effectiveStatus, 'UNMATCHED');

  // Rotate token: old becomes ROTATED, new is ACTIVE
  const rotated = await handleRotateHoneytoken({
    store,
    env: TEST_ENV,
    actor: GLOBAL_ADMIN,
    tokenId: created.token.tokenId,
    now: now + 2000,
  });
  assert.equal(rotated.previousToken.status, 'ROTATED');
  assert.equal(rotated.newToken.status, 'ACTIVE');
  assert.notEqual(rotated.oneTimePlaintextToken, created.oneTimePlaintextToken);

  const oldAfterRotate = await validateHoneytoken({
    store,
    env: TEST_ENV,
    candidateToken: created.oneTimePlaintextToken,
    now: now + 3000,
  });
  assert.equal(oldAfterRotate.matched, false);
  assert.equal(oldAfterRotate.effectiveStatus, 'ROTATED');

  // Revoke new token
  const revoked = await handleRevokeHoneytoken({
    store,
    actor: GLOBAL_ADMIN,
    tokenId: rotated.newToken.tokenId,
    now: now + 4000,
  });
  assert.equal(revoked.token.status, 'REVOKED');
  const afterRevoke = await validateHoneytoken({
    store,
    env: TEST_ENV,
    candidateToken: rotated.oneTimePlaintextToken,
    now: now + 5000,
  });
  assert.equal(afterRevoke.matched, false);
  assert.equal(afterRevoke.effectiveStatus, 'REVOKED');
});

test('decoy endpoint returns identical generic error without exposing data or leaking token validity', async () => {
  resetAdaptiveSecurityForTests();
  resetReconGuardForTests();
  const { store, docs } = createMemoryStore();
  const now = 1_700_000_000_000;

  const created = await handleCreateHoneytoken({
    store,
    env: TEST_ENV,
    actor: GLOBAL_ADMIN,
    body: { label: 'Decoy Export Key', decoyType: 'ADMIN_EXPORT_API' },
    now,
  });

  const handler = createWorkerFetchHandler({
    envOverride: TEST_ENV,
    storeFactory: () => store,
    nowFn: () => now + 1000,
  });

  const resValid = await handler(
    new Request('https://ima-msn-quiz-api.example/api/admin/export-all', {
      headers: {
        Origin: 'https://ima-msn-national.web.app',
        'X-Honey-Token': created.oneTimePlaintextToken,
        Authorization: `Bearer ${created.oneTimePlaintextToken}`,
        Cookie: 'session=super_secret_cookie',
        'CF-Connecting-IP': '203.0.113.10',
      },
    }),
    TEST_ENV
  );
  const resInvalid = await handler(
    new Request('https://ima-msn-quiz-api.example/api/admin/export-all', {
      headers: {
        Origin: 'https://ima-msn-national.web.app',
        'X-Honey-Token': 'htk_wrong_token_value_99999',
        'CF-Connecting-IP': '203.0.113.11',
      },
    }),
    TEST_ENV
  );

  assert.equal(resValid.status, 401);
  assert.equal(resInvalid.status, 401);
  const bodyValid = await resValid.text();
  const bodyInvalid = await resInvalid.text();
  assert.equal(bodyValid, bodyInvalid);
  assert.ok(resValid.headers.get('X-Request-Id'));

  // Verify security event was written without cookies, auth headers, raw IP, or plaintext token
  const secEvents = Array.from(docs.entries()).filter(([k]) => k.startsWith('security_events/'));
  assert.ok(secEvents.length >= 1);
  const serialized = JSON.stringify(secEvents);
  assert.equal(serialized.includes(created.oneTimePlaintextToken), false);
  assert.equal(serialized.includes('super_secret_cookie'), false);
  assert.equal(serialized.includes('203.0.113.10'), false);
  assert.ok(serialized.includes('HONEYTOKEN_TRIGGERED'));
});

test('RBAC blocks State Admin and Quiz Master from Security Centre and honeytoken management', async () => {
  resetAdaptiveSecurityForTests();
  const { store } = createMemoryStore();
  const now = 1_700_000_000_000;

  await assert.rejects(
    () => handleGetSecurityOverview({ store, env: TEST_ENV, actor: STATE_ADMIN, now }),
    /Global Administrator privileges/
  );
  await assert.rejects(
    () => handleGetSecurityOverview({ store, env: TEST_ENV, actor: QUIZ_MASTER, now }),
    /Global Administrator privileges/
  );
  await assert.rejects(
    () =>
      handleCreateHoneytoken({
        store,
        env: TEST_ENV,
        actor: STATE_ADMIN,
        body: { label: 'Unauthorized', decoyType: 'INTERNAL_CONFIG_API' },
        now,
      }),
    /Global Administrator privileges/
  );
  await assert.rejects(
    () =>
      handleUpdateSecurityConfig({
        store,
        env: TEST_ENV,
        actor: QUIZ_MASTER,
        body: { monitorOnly: false, autoContainmentEnabled: true },
        now,
      }),
    /Global Administrator privileges/
  );
});

test('risk scoring, monitor-only default, correlation escalation, and shared-IP safety', () => {
  // Single verified honeytoken trigger is always >= HIGH and monitor-only by default
  const singleHt = evaluateAdaptiveRisk({
    signals: [{ type: 'HONEYTOKEN_TRIGGERED', isVerifiedHoneytoken: true }],
    config: DEFAULT_ADAPTIVE_SECURITY_CONFIG,
  });
  assert.ok(singleHt.severity === 'HIGH' || singleHt.severity === 'CRITICAL');
  assert.equal(singleHt.shouldAutoContain, false);
  assert.equal(singleHt.actionTaken, 'MONITOR_ALERT');

  // Correlated triggers escalate to CRITICAL
  const correlated = evaluateAdaptiveRisk({
    signals: [
      { type: 'HONEYTOKEN_TRIGGERED', isVerifiedHoneytoken: true },
      { type: 'ENDPOINT_ENUMERATION_DETECTED', isCorrelated: true },
    ],
    distinctCorrelatedTypes: 2,
    config: DEFAULT_ADAPTIVE_SECURITY_CONFIG,
  });
  assert.equal(correlated.severity, 'CRITICAL');
  assert.equal(correlated.shouldAutoContain, false);

  // Even with auto-containment enabled, unauthenticated low/medium signal is shared-IP protected
  const autoCfg = {
    ...DEFAULT_ADAPTIVE_SECURITY_CONFIG,
    monitorOnly: false,
    autoContainmentEnabled: true,
  };
  const sharedIpLow = evaluateAdaptiveRisk({
    signals: [{ type: 'ENDPOINT_ENUMERATION_DETECTED' }],
    priorWindowScore: 60,
    isAuthenticated: false,
    distinctCorrelatedTypes: 1,
    config: autoCfg,
  });
  assert.equal(sharedIpLow.sharedIpProtected, true);
  assert.equal(sharedIpLow.shouldAutoContain, false);

  // Authenticated high-risk verified honeytoken triggers temporary cooldown (not permanent ban)
  const contained = evaluateAdaptiveRisk({
    signals: [{ type: 'HONEYTOKEN_TRIGGERED', isVerifiedHoneytoken: true }],
    priorWindowScore: 20,
    isAuthenticated: true,
    config: autoCfg,
  });
  assert.equal(contained.shouldAutoContain, true);
  assert.equal(contained.actionTaken, 'TEMP_COOLDOWN');
  assert.ok(contained.cooldownSeconds >= 60 && contained.cooldownSeconds <= 3600);
});

test('GET /api/integrity/appeals allows assigned Quiz Master and Admin while denying unassigned Quiz Master', async () => {
  const { store, docs } = createMemoryStore();
  docs.set('quizzes/quiz_test_1', {
    id: 'quiz_test_1',
    title: 'Test Quiz',
    assignedQuizMasterIds: ['qm_1'],
  });
  docs.set('quiz_appeals/quiz_test_1_p1', {
    id: 'quiz_test_1_p1',
    quizId: 'quiz_test_1',
    userId: 'p1',
    status: 'PENDING',
    createdAt: 100,
    updatedAt: 100,
  });

  const qmRes = await handleListQuizAppeals({
    store,
    actor: QUIZ_MASTER,
    url: new URL('https://api.example/api/integrity/appeals?quizId=quiz_test_1'),
  });
  assert.equal(qmRes.items.length, 1);

  const adminRes = await handleListQuizAppeals({
    store,
    actor: GLOBAL_ADMIN,
    url: new URL('https://api.example/api/integrity/appeals'),
  });
  assert.equal(adminRes.items.length, 1);

  const otherQm: AuthenticatedActor = {
    ...QUIZ_MASTER,
    uid: 'qm_other',
    user: { ...QUIZ_MASTER.user, id: 'qm_other', uid: 'qm_other' },
  };
  await assert.rejects(
    () =>
      handleListQuizAppeals({
        store,
        actor: otherQm,
        url: new URL('https://api.example/api/integrity/appeals?quizId=quiz_test_1'),
      }),
    /not assigned/
  );
});
