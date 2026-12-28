// ============================================================================
// IMA & IMA MSN TEAM DIRECTORY SERVICE
// - Live Display: Ref-counted Firestore onSnapshot() on public `team_members`
//   (no auth required, delta-only push updates, bounded with limit(200)) so
//   already-open Team & Admin pages update instantly with minimal reads.
// - Fallback Read: GET /api/team (Cache-Control: no-store on force refresh).
// - Writes: Strictly through authenticated Admin Worker routes with server-side
//   validation, hierarchy sorting, no-op write skipping, and audit logs.
// ============================================================================

import { collection, limit, onSnapshot, query } from 'firebase/firestore';
import { parseAndValidateFlyerUrl } from '../../shared/flyerUrl';
import { normalizePhotoCrop } from '../../shared/photoCrop';
import { normalizeTeamGroup, sortTeamMembersByHierarchy } from '../../shared/teamHierarchy';
import type { PhotoCrop, PublicUser, TeamGroup, TeamMemberRecord } from '../../shared/types';
import { ApiError } from '../lib/api';
import { getPendingFirebaseHandles } from '../lib/firebase';
import { cachedFetch, invalidateCache, peekCache, setCacheValue } from '../lib/requestCache';
import { workerPost, workerPublicGet } from '../lib/workerClient';

export const TEAM_CACHE_KEY = 'public:team_members';
const TEAM_CACHE_TTL_MS = 60 * 1000; // 1 minute fallback cache
const TEAM_QUERY_LIMIT = 200;

export interface SaveTeamMemberInput {
  id?: string;
  name: string;
  designation: string;
  group: TeamGroup;
  photoUrl?: string;
  photoCrop?: PhotoCrop;
  state?: string;
  college?: string;
  bio?: string;
}

function projectClientTeamMember(docId: string, raw: Record<string, unknown>): TeamMemberRecord | null {
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id : docId;
  const name = typeof raw.name === 'string' ? raw.name : '';
  if (!id || !name) return null;

  const group: TeamGroup = normalizeTeamGroup(String(raw.group ?? '')) ?? 'IMA_MSN';
  const photoCrop = normalizePhotoCrop(raw.photoCrop);
  return {
    id,
    name,
    designation: typeof raw.designation === 'string' ? raw.designation : '',
    group,
    ...(typeof raw.photoUrl === 'string' && raw.photoUrl.trim() ? { photoUrl: raw.photoUrl } : {}),
    ...(typeof raw.fallbackPhotoUrl === 'string' && raw.fallbackPhotoUrl.trim()
      ? { fallbackPhotoUrl: raw.fallbackPhotoUrl }
      : {}),
    ...(photoCrop ? { photoCrop } : {}),
    ...(typeof raw.state === 'string' && raw.state.trim() ? { state: raw.state } : {}),
    ...(typeof raw.college === 'string' && raw.college.trim() ? { college: raw.college } : {}),
    ...(typeof raw.bio === 'string' && raw.bio.trim() ? { bio: raw.bio } : {}),
    orderIndex:
      typeof raw.orderIndex === 'number' && Number.isFinite(raw.orderIndex) ? raw.orderIndex : 0,
    ...(raw.manualOrder === true ? { manualOrder: true } : {}),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
  };
}

// ============================================================================
// SHARED REF-COUNTED LIVE SUBSCRIPTION (max 1 active Firestore listener)
// ============================================================================

type TeamSubscriber = {
  onData: (members: TeamMemberRecord[]) => void;
  onError?: (error: Error) => void;
};

const activeSubscribers = new Set<TeamSubscriber>();
let sharedUnsubscribe: (() => void) | null = null;
let latestSnapshotMembers: TeamMemberRecord[] | null = null;

function broadcastMembers(members: TeamMemberRecord[]): void {
  const sorted = sortTeamMembersByHierarchy(members);
  latestSnapshotMembers = sorted;
  setCacheValue(TEAM_CACHE_KEY, sorted, TEAM_CACHE_TTL_MS);
  for (const sub of activeSubscribers) {
    sub.onData(sorted);
  }
}

export function peekCachedTeamMembers(): TeamMemberRecord[] | undefined {
  return latestSnapshotMembers ?? peekCache<TeamMemberRecord[]>(TEAM_CACHE_KEY);
}

function upsertCachedTeamMember(member: TeamMemberRecord): void {
  const base = peekCachedTeamMembers();
  if (!base) return;
  const exists = base.some((m) => m.id === member.id);
  const next = exists ? base.map((m) => (m.id === member.id ? member : m)) : [...base, member];
  broadcastMembers(next);
}

function mergeCachedTeamMembers(updatedSubset: TeamMemberRecord[]): void {
  const base = peekCachedTeamMembers();
  if (!base || updatedSubset.length === 0) return;
  const byId = new Map(updatedSubset.map((m) => [m.id, m]));
  const next = base.map((m) => byId.get(m.id) ?? m);
  for (const item of updatedSubset) {
    if (!base.some((m) => m.id === item.id)) {
      next.push(item);
    }
  }
  broadcastMembers(next);
}

function removeCachedTeamMember(memberId: string): void {
  const base = peekCachedTeamMembers();
  if (!base) return;
  broadcastMembers(base.filter((m) => m.id !== memberId));
}

function fallbackLoadOnce(): void {
  void listTeamMembers({ forceRefresh: true })
    .then((data) => {
      if (activeSubscribers.size > 0) {
        broadcastMembers(data);
      }
    })
    .catch((err) => {
      const normalized =
        err instanceof Error ? err : new Error('Unable to load the team directory right now.');
      for (const sub of activeSubscribers) {
        sub.onError?.(normalized);
      }
    });
}

function ensureSharedListener(): void {
  if (sharedUnsubscribe) return;
  const { db } = getPendingFirebaseHandles();
  if (!db) {
    fallbackLoadOnce();
    return;
  }

  const teamQuery = query(collection(db, 'team_members'), limit(TEAM_QUERY_LIMIT));
  sharedUnsubscribe = onSnapshot(
    teamQuery,
    (snapshot) => {
      const list: TeamMemberRecord[] = [];
      for (const docSnap of snapshot.docs) {
        const projected = projectClientTeamMember(
          docSnap.id,
          docSnap.data() as Record<string, unknown>
        );
        if (projected) list.push(projected);
      }
      broadcastMembers(list);
    },
    (err) => {
      console.warn('Live team subscription unavailable, falling back to API:', err.message);
      if (sharedUnsubscribe) {
        sharedUnsubscribe();
        sharedUnsubscribe = null;
      }
      fallbackLoadOnce();
    }
  );
}

/**
 * Subscribes to live team directory updates using a single shared Firestore
 * onSnapshot() listener across all mounted views. Emits cached data immediately
 * for zero-flicker navigation and cleanly unsubscribes when no view is mounted.
 */
export function subscribeTeamMembers(
  onData: (members: TeamMemberRecord[]) => void,
  onError?: (error: Error) => void
): () => void {
  const cached = peekCachedTeamMembers();
  if (cached) {
    onData(cached);
  }

  const subscriber: TeamSubscriber = { onData, onError };
  activeSubscribers.add(subscriber);
  ensureSharedListener();

  return () => {
    activeSubscribers.delete(subscriber);
    if (activeSubscribers.size === 0 && sharedUnsubscribe) {
      sharedUnsubscribe();
      sharedUnsubscribe = null;
    }
  };
}

export async function listTeamMembers(options?: {
  forceRefresh?: boolean;
}): Promise<TeamMemberRecord[]> {
  return cachedFetch(
    TEAM_CACHE_KEY,
    TEAM_CACHE_TTL_MS,
    async () => {
      const res = await workerPublicGet<{ members: TeamMemberRecord[] }>('/api/team', {
        cache: options?.forceRefresh ? 'no-store' : 'default',
      });
      const sorted = sortTeamMembersByHierarchy(Array.isArray(res?.members) ? res.members : []);
      latestSnapshotMembers = sorted;
      return sorted;
    },
    { forceRefresh: options?.forceRefresh }
  );
}

export async function saveTeamMember(
  input: SaveTeamMemberInput,
  actor: PublicUser,
  _existingCreatedAt?: number
): Promise<TeamMemberRecord> {
  if (actor.role !== 'ADMIN') {
    throw new ApiError('Administrator privileges are required to edit team members.', 403);
  }

  const name = input.name.trim();
  const designation = input.designation.trim();
  const rawPhoto = (input.photoUrl ?? '').trim();

  if (name.length < 2 || name.length > 120) {
    throw new ApiError('Member name must be between 2 and 120 characters.', 400);
  }
  if (designation.length < 2 || designation.length > 120) {
    throw new ApiError('Designation / post must be between 2 and 120 characters.', 400);
  }
  if (
    input.group !== 'DEVELOPER' &&
    input.group !== 'IMA' &&
    input.group !== 'IMA_MSN_STANDING' &&
    input.group !== 'IMA_MSN'
  ) {
    throw new ApiError(
      'Select a valid committee level (Developer, IMA HQs, IMA MSN Standing Committee, or IMA MSN National Council).',
      400
    );
  }
  if (rawPhoto) {
    const validated = parseAndValidateFlyerUrl(rawPhoto);
    if (!validated.isValid || !validated.displayUrl) {
      throw new ApiError(
        validated.error || 'Please provide a valid HTTPS or Google Drive photo URL.',
        400
      );
    }
  }

  const normalizedCrop = rawPhoto ? normalizePhotoCrop(input.photoCrop) : undefined;

  const res = await workerPost<{ member: TeamMemberRecord }>('/api/admin/team', {
    ...(input.id?.trim() ? { id: input.id.trim() } : {}),
    name,
    designation,
    group: input.group,
    ...(rawPhoto ? { photoUrl: rawPhoto } : {}),
    ...(normalizedCrop ? { photoCrop: normalizedCrop } : {}),
    ...(input.state?.trim() ? { state: input.state.trim() } : {}),
    ...(input.college?.trim() ? { college: input.college.trim() } : {}),
    ...(input.bio?.trim() ? { bio: input.bio.trim() } : {}),
  });

  if (peekCachedTeamMembers()) {
    upsertCachedTeamMember(res.member);
  } else {
    invalidateCache(TEAM_CACHE_KEY);
  }
  return res.member;
}

export async function reorderTeamMembers(
  group: TeamGroup,
  orderedIds: string[],
  actor: PublicUser
): Promise<TeamMemberRecord[]> {
  if (actor.role !== 'ADMIN') {
    throw new ApiError('Administrator privileges are required to reorder team members.', 403);
  }
  const res = await workerPost<{ members: TeamMemberRecord[] }>('/api/admin/team/reorder', {
    group,
    orderedIds,
  });
  const sorted = sortTeamMembersByHierarchy(Array.isArray(res?.members) ? res.members : []);
  if (peekCachedTeamMembers()) {
    mergeCachedTeamMembers(sorted);
  } else {
    invalidateCache(TEAM_CACHE_KEY);
  }
  return sorted;
}

export async function deleteTeamMember(member: TeamMemberRecord, actor: PublicUser): Promise<void> {
  if (actor.role !== 'ADMIN') {
    throw new ApiError('Administrator privileges are required to remove team members.', 403);
  }

  await workerPost(`/api/admin/team/${encodeURIComponent(member.id)}/delete`, {});
  if (peekCachedTeamMembers()) {
    removeCachedTeamMember(member.id);
  } else {
    invalidateCache(TEAM_CACHE_KEY);
  }
}
