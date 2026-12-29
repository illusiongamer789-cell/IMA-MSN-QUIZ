// ============================================================================
// WORKER ENVIRONMENT, AUTHENTICATED CONTEXT & STORE INTERFACES
// ============================================================================

import type { PublicUser, UserRole } from '../../shared/types';

export type QuizDbMode = 'firestore' | 'd1';

export interface D1MetaLike {
  duration?: number;
  changes?: number;
  last_row_id?: number;
  rows_read?: number;
  rows_written?: number;
}

export interface D1ResultLike<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: D1MetaLike;
  error?: string;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(
    statements: D1PreparedStatementLike[]
  ): Promise<Array<D1ResultLike<T>>>;
  exec?(query: string): Promise<{ count: number; duration: number }>;
}

export interface WorkerEnv {
  FIREBASE_PROJECT_ID: string;
  FIREBASE_DATABASE_ID: string;
  FIREBASE_SERVICE_ACCOUNT_EMAIL?: string;
  FIREBASE_PRIVATE_KEY?: string;
  ALLOWED_ORIGINS?: string;
  WORKER_HEALTH_CHECK_SECRET?: string;
  PHONE_ENCRYPTION_KEY_V1?: string;
  PHONE_ENCRYPTION_KEY_V2?: string;
  PHONE_ENCRYPTION_ACTIVE_VERSION?: string;
  PHONE_LOOKUP_HMAC_KEY_V1?: string;
  PHONE_LOOKUP_HMAC_KEY_V2?: string;
  PHONE_LOOKUP_ACTIVE_VERSION?: string;
  ALLOW_LOCAL_FORWARDED_IP?: string;
  HONEYTOKEN_DETECTION_ENABLED?: string;
  SECURITY_MONITOR_ONLY?: string;
  SECURITY_AUTO_CONTAINMENT_ENABLED?: string;
  HONEYTOKEN_SECRET?: string;
  SECURITY_EVENT_RETENTION_DAYS?: string;
  QUIZ_DB?: D1DatabaseLike;
  QUIZ_DB_MODE?: string;
  ZOOM_MEETING_SDK_CLIENT_ID?: string;
  ZOOM_MEETING_SDK_CLIENT_SECRET?: string;
  ZOOM_S2S_CLIENT_ID?: string;
  ZOOM_S2S_CLIENT_SECRET?: string;
  ZOOM_S2S_ACCOUNT_ID?: string;
  ZOOM_DEFAULT_HOST_USER_ID?: string;
  ZOOM_VIDEO_SDK_KEY?: string;
  ZOOM_VIDEO_SDK_SECRET?: string;
}

export interface DecodedFirebaseToken {
  uid: string;
  email: string;
  emailVerified: boolean;
  name: string;
  authTime: number;
  issuedAt: number;
  expiresAt: number;
  signInProvider: string;
}

export interface AuthenticatedActor {
  uid: string;
  email: string;
  emailVerified: boolean;
  role: UserRole;
  isSuperAdmin: boolean;
  user: PublicUser;
}

export interface DocSnapshot<T = Record<string, unknown>> {
  id: string;
  path: string;
  data: T;
  updateTime?: string;
}

export type QueryOp = 'EQUAL' | 'IN' | 'ARRAY_CONTAINS';

export interface QueryFilter {
  field: string;
  op: QueryOp;
  value: unknown;
}

export interface WritePrecondition {
  exists?: boolean;
  updateTime?: string;
}

export type TransactionWriteOp =
  | {
      type: 'set';
      path: string;
      data: Record<string, unknown>;
      precondition?: WritePrecondition;
    }
  | {
      type: 'patch';
      path: string;
      data: Record<string, unknown>;
      precondition?: WritePrecondition;
    }
  | {
      type: 'delete';
      path: string;
      precondition?: WritePrecondition;
    };

export interface TransactionContext {
  getDoc<T = Record<string, unknown>>(path: string): Promise<DocSnapshot<T> | null>;
  set(path: string, data: Record<string, unknown>, precondition?: WritePrecondition): void;
  patch(path: string, data: Record<string, unknown>, precondition?: WritePrecondition): void;
  delete(path: string, precondition?: WritePrecondition): void;
}

export interface FirestoreStore {
  getDoc<T = Record<string, unknown>>(path: string): Promise<DocSnapshot<T> | null>;
  setDoc(
    path: string,
    data: Record<string, unknown>,
    precondition?: WritePrecondition
  ): Promise<void>;
  patchDoc(
    path: string,
    data: Record<string, unknown>,
    precondition?: WritePrecondition
  ): Promise<void>;
  deleteDoc(path: string, precondition?: WritePrecondition): Promise<void>;
  queryCollection<T = Record<string, unknown>>(
    collectionId: string,
    filters: QueryFilter[],
    options?: {
      orderByField?: string;
      direction?: 'ASCENDING' | 'DESCENDING';
      limit?: number;
      afterDocId?: string;
      afterOrderValue?: unknown;
    }
  ): Promise<Array<DocSnapshot<T>>>;
  batchWrite(ops: TransactionWriteOp[]): Promise<void>;
  runTransaction<R>(fn: (tx: TransactionContext) => Promise<R>): Promise<R>;
}
