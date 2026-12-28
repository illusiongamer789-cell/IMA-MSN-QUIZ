import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, RefreshCw, Search, UserPlus, X } from 'lucide-react';
import { formatEnumLabel } from '../../../shared/statusFormat';
import type { PublicUser, UserRole } from '../../../shared/types';
import { createAdminUser } from '../../services/adminService';
import { isSuperAdminEmail } from '../../services/firestoreCore';

export interface UserSearchMultiSelectProps {
  id: string;
  label: string;
  hint?: string;
  placeholder?: string;
  candidates: PublicUser[];
  allKnownUsers?: PublicUser[];
  selectedIds: string[];
  defaultNewUserRole?: UserRole;
  defaultState?: string;
  defaultCollege?: string;
  defaultDesignation?: string;
  currentUser?: PublicUser | null;
  onToggle: (id: string) => void;
  onUserCreated?: (created: PublicUser) => void;
}

function generateTempPassword(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789@#';
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

interface QuickCreateUserModalProps {
  initialQuery: string;
  defaultRole: UserRole;
  defaultState?: string;
  defaultCollege?: string;
  defaultDesignation?: string;
  currentUser: PublicUser;
  onClose: () => void;
  onCreated: (user: PublicUser) => void;
}

function QuickCreateUserModal({
  initialQuery,
  defaultRole,
  defaultState = '',
  defaultCollege = '',
  defaultDesignation = '',
  currentUser,
  onClose,
  onCreated,
}: QuickCreateUserModalProps) {
  const looksLikeEmail = initialQuery.includes('@');
  const actorIsSuperAdmin = isSuperAdminEmail(currentUser.email);

  const [fullName, setFullName] = useState(looksLikeEmail ? '' : initialQuery.trim());
  const [email, setEmail] = useState(looksLikeEmail ? initialQuery.trim() : '');
  const [password, setPassword] = useState(() => generateTempPassword());
  const [role, setRole] = useState<UserRole>(
    defaultRole === 'ADMIN' && !actorIsSuperAdmin ? 'PARTICIPANT' : defaultRole
  );
  const [designation, setDesignation] = useState(defaultDesignation);
  const [stateValue, setStateValue] = useState(defaultState);
  const [college, setCollege] = useState(defaultCollege);
  const [mobileNumber, setMobileNumber] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setError(null);
    setSaving(true);
    try {
      const created = await createAdminUser(
        {
          fullName: fullName.trim(),
          email: email.trim(),
          password,
          role,
          designation: designation.trim() || undefined,
          organization: college.trim() || undefined,
          college: college.trim() || undefined,
          state: stateValue.trim() || undefined,
          mobileNumber: mobileNumber.trim() || undefined,
        },
        currentUser
      );
      onCreated({
        id: created.id,
        uid: created.uid,
        fullName: created.fullName,
        email: created.email,
        role: created.role,
        isActive: created.isActive,
        isBanned: created.isBanned,
        accountStatus: created.accountStatus,
        organization: created.organization,
        designation: created.designation,
        participantId: created.participantId,
        college: created.college ?? created.participantProfile?.college,
        batchYear: created.batchYear ?? created.participantProfile?.batchYear,
        state: created.state ?? created.participantProfile?.state,
        isSuperAdmin: created.isSuperAdmin,
        adminStateScope: created.adminStateScope,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create user.');
    } finally {
      setSaving(false);
    }
  };

  const labelClass = 'block text-[11px] sm:text-xs font-semibold text-[#5A6870] dark:text-[#A6B1B6]';
  const inputClass =
    'mt-1 w-full min-h-[38px] sm:min-h-[40px] rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] px-2.5 sm:px-3 text-[13px] sm:text-sm text-[#111B20] dark:text-[#E8E8DE] placeholder:text-[#5A6870] dark:placeholder:text-[#93A0A6] focus:border-[#0F766E] dark:focus:border-[#66D6CB] focus:outline-none';

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-[#111B20]/75 dark:bg-[#0C1317]/85 p-2.5 sm:p-4 overflow-y-auto backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="quick-create-user-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="my-2 sm:my-6 w-full max-w-md rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-white dark:bg-[#172329] shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between border-b border-[#111B20]/15 dark:border-[#75838A]/30 bg-[#EAECE4] dark:bg-[#0C1317] px-3.5 py-2.5 sm:px-5 sm:py-3.5">
          <div className="flex items-center gap-2 min-w-0">
            <UserPlus className="h-4 w-4 shrink-0 text-[#0F766E] dark:text-[#66D6CB]" aria-hidden="true" />
            <h3
              id="quick-create-user-title"
              className="text-sm sm:text-base font-bold text-[#111B20] dark:text-[#E8E8DE] truncate"
            >
              Create New User
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="Close create user form"
            className="inline-flex min-h-[34px] min-w-[34px] items-center justify-center rounded-sm text-[#5A6870] dark:text-[#93A0A6] hover:bg-white dark:hover:bg-[#172329] hover:text-[#111B20] dark:hover:text-[#E8E8DE]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-3.5 sm:p-5 space-y-3">
          {error && (
            <div
              role="alert"
              className="rounded-sm border border-rose-500/40 bg-rose-50 dark:bg-rose-950/35 px-3 py-2 text-[11px] sm:text-xs font-medium text-rose-800 dark:text-rose-200"
            >
              {error}
            </div>
          )}

          <div>
            <label htmlFor="qc-name" className={labelClass}>
              Full Name *
            </label>
            <input
              id="qc-name"
              type="text"
              required
              minLength={2}
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="e.g., Dr. Priya Nair"
              className={inputClass}
              autoFocus
            />
          </div>

          <div>
            <label htmlFor="qc-email" className={labelClass}>
              Email Address *
            </label>
            <input
              id="qc-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@example.com"
              className={inputClass}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="qc-role" className={labelClass}>
                Account Role *
              </label>
              <select
                id="qc-role"
                value={role}
                onChange={(e) => setRole(e.target.value as UserRole)}
                className={inputClass}
              >
                <option value="PARTICIPANT">Participant / Member</option>
                <option value="QUIZ_MASTER">Quiz Master</option>
                {actorIsSuperAdmin && <option value="ADMIN">Admin</option>}
              </select>
            </div>

            <div>
              <label htmlFor="qc-password" className={labelClass}>
                Temporary Password *
              </label>
              <div className="mt-1 flex items-center gap-1.5">
                <input
                  id="qc-password"
                  type="text"
                  required
                  minLength={6}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full min-h-[38px] sm:min-h-[40px] rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] px-2.5 font-mono text-xs text-[#111B20] dark:text-[#E8E8DE] focus:border-[#0F766E] dark:focus:border-[#66D6CB] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setPassword(generateTempPassword())}
                  title="Generate password"
                  aria-label="Generate password"
                  className="inline-flex min-h-[38px] min-w-[38px] sm:min-h-[40px] sm:min-w-[40px] shrink-0 items-center justify-center rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] text-[#5A6870] dark:text-[#A6B1B6] hover:text-[#0F766E] dark:hover:text-[#66D6CB]"
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="qc-state" className={labelClass}>
                State
              </label>
              <input
                id="qc-state"
                type="text"
                value={stateValue}
                onChange={(e) => setStateValue(e.target.value)}
                placeholder="e.g., Gujarat"
                className={inputClass}
              />
            </div>

            <div>
              <label htmlFor="qc-college" className={labelClass}>
                College / Institution
              </label>
              <input
                id="qc-college"
                type="text"
                value={college}
                onChange={(e) => setCollege(e.target.value)}
                placeholder="e.g., AIIMS New Delhi"
                className={inputClass}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="qc-designation" className={labelClass}>
                Designation (optional)
              </label>
              <input
                id="qc-designation"
                type="text"
                value={designation}
                onChange={(e) => setDesignation(e.target.value)}
                placeholder="e.g., Speaker"
                className={inputClass}
              />
            </div>

            <div>
              <label htmlFor="qc-mobile" className={labelClass}>
                Mobile (optional)
              </label>
              <input
                id="qc-mobile"
                type="tel"
                value={mobileNumber}
                onChange={(e) => setMobileNumber(e.target.value)}
                placeholder="10-digit number"
                className={inputClass}
              />
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-[#111B20]/12 dark:border-[#75838A]/25 pt-3">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="min-h-[38px] rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-[#F4F5EF] dark:bg-[#111B20] px-3.5 text-xs sm:text-sm font-semibold text-[#111B20] dark:text-[#E8E8DE]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="min-h-[38px] rounded-sm bg-[#B9D96B] px-4 text-xs sm:text-sm font-semibold text-[#111B20] hover:bg-[#66D6CB] disabled:opacity-60 transition-colors"
            >
              {saving ? 'Creating...' : 'Create & Select'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function UserSearchMultiSelect({
  id,
  label,
  hint,
  placeholder = 'Search by name, email, or state...',
  candidates,
  allKnownUsers = [],
  selectedIds,
  defaultNewUserRole = 'PARTICIPANT',
  defaultState = '',
  defaultCollege = '',
  defaultDesignation = '',
  currentUser = null,
  onToggle,
  onUserCreated,
}: UserSearchMultiSelectProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [createInitialQuery, setCreateInitialQuery] = useState('');

  const canCreateUsers = currentUser?.role === 'ADMIN';

  const lookupMap = useMemo(() => {
    const map = new Map<string, PublicUser>();
    for (const u of allKnownUsers) map.set(u.id, u);
    for (const u of candidates) map.set(u.id, u);
    return map;
  }, [allKnownUsers, candidates]);

  const selectedUsers = useMemo(
    () =>
      selectedIds.map((uid) => ({
        id: uid,
        user: lookupMap.get(uid) ?? null,
      })),
    [selectedIds, lookupMap]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return candidates.slice(0, 12);
    const tokens = q.split(/\s+/).filter(Boolean);
    return candidates
      .filter((u) => {
        const hay = `${u.fullName} ${u.email} ${u.state ?? ''} ${u.college ?? ''} ${u.designation ?? ''} ${u.role}`.toLowerCase();
        return tokens.every((t) => hay.includes(t));
      })
      .slice(0, 20);
  }, [candidates, query]);

  const hasExactMatch = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return candidates.some(
      (u) => u.fullName.toLowerCase() === q || u.email.toLowerCase() === q
    );
  }, [candidates, query]);

  const showCreateOption = canCreateUsers && query.trim().length > 0 && !hasExactMatch;
  const totalMatches = filtered.length;

  useEffect(() => {
    if (!open) return;
    const handleOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [open]);

  useEffect(() => {
    setHighlightedIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    const el = listRef.current.querySelector<HTMLElement>(`[data-picker-idx="${highlightedIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [open, highlightedIndex]);

  const handleOpenCreate = () => {
    setCreateInitialQuery(query.trim());
    setOpen(false);
    setCreateModalOpen(true);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      return;
    }
    if (!open && (event.key === 'ArrowDown' || event.key === 'Enter')) {
      setOpen(true);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const max = totalMatches + (showCreateOption ? 1 : 0);
      if (max > 0) setHighlightedIndex((prev) => (prev + 1) % max);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const max = totalMatches + (showCreateOption ? 1 : 0);
      if (max > 0) setHighlightedIndex((prev) => (prev - 1 + max) % max);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (highlightedIndex < totalMatches) {
        const picked = filtered[highlightedIndex];
        if (picked) {
          onToggle(picked.id);
          setQuery('');
        }
      } else if (showCreateOption) {
        handleOpenCreate();
      }
    }
  };

  const listboxId = `${id}-dropdown`;

  return (
    <div ref={containerRef} className={`relative ${open ? 'z-30' : 'z-10'}`}>
      <div className="flex items-baseline justify-between gap-2">
        <label
          htmlFor={id}
          className="text-[11px] sm:text-xs font-semibold text-[#5A6870] dark:text-[#A6B1B6]"
        >
          {label}
        </label>
        {selectedIds.length > 0 && (
          <span className="font-mono text-[10px] sm:text-[11px] text-[#0F766E] dark:text-[#66D6CB] shrink-0">
            {selectedIds.length} selected
          </span>
        )}
      </div>

      {hint && (
        <p className="mt-0.5 text-[10px] sm:text-[11px] leading-snug text-[#5A6870] dark:text-[#93A0A6]">
          {hint}
        </p>
      )}

      {/* Search input box */}
      <div className="relative mt-1">
        <Search
          className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[#5A6870] dark:text-[#93A0A6]"
          aria-hidden="true"
        />
        <input
          ref={inputRef}
          id={id}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          autoComplete="off"
          value={query}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            if (!open) setOpen(true);
          }}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          className="w-full min-h-[38px] sm:min-h-[42px] rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-white dark:bg-[#172329] pl-8 pr-8 text-[13px] sm:text-sm text-[#111B20] dark:text-[#E8E8DE] placeholder:text-[#5A6870] dark:placeholder:text-[#93A0A6] focus:border-[#0F766E] dark:focus:border-[#66D6CB] focus:outline-none"
        />
        {query && (
          <button
            type="button"
            onClick={() => {
              setQuery('');
              inputRef.current?.focus();
            }}
            aria-label="Clear search"
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-sm p-1 text-[#5A6870] hover:text-[#111B20] dark:text-[#93A0A6] dark:hover:text-[#E8E8DE]"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}

        {/* Live-filtered dropdown */}
        {open && (
          <div className="absolute left-0 right-0 mt-1 overflow-hidden rounded-sm border border-[#111B20]/25 dark:border-[#75838A]/55 bg-white dark:bg-[#172329] shadow-xl">
            <ul
              ref={listRef}
              id={listboxId}
              role="listbox"
              aria-multiselectable="true"
              className="max-h-52 overflow-y-auto overscroll-contain py-1"
            >
              {filtered.length === 0 ? (
                <li className="px-3 py-2 text-[11px] sm:text-xs text-[#5A6870] dark:text-[#93A0A6]">
                  {query.trim()
                    ? `No match found for "${query.trim()}".`
                    : 'No matching members for the selected event level.'}
                </li>
              ) : (
                filtered.map((user, idx) => {
                  const isSelected = selectedIds.includes(user.id);
                  const isHighlighted = idx === highlightedIndex;
                  const meta = [user.state, user.college].filter(Boolean).join(' · ') || formatEnumLabel(user.role, 'USER');
                  return (
                    <li
                      key={user.id}
                      data-picker-idx={idx}
                      role="option"
                      aria-selected={isSelected}
                      onMouseEnter={() => setHighlightedIndex(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        onToggle(user.id);
                        setQuery('');
                        inputRef.current?.focus();
                      }}
                      className={`flex cursor-pointer items-center justify-between gap-2 px-2.5 py-2 sm:px-3 sm:py-2.5 transition-colors ${
                        isSelected
                          ? 'bg-[#B9D96B]/20 dark:bg-[#B9D96B]/15'
                          : isHighlighted
                            ? 'bg-[#F4F5EF] dark:bg-[#111B20]'
                            : ''
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[12px] sm:text-[13px] font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                          {user.fullName}
                        </p>
                        <p className="truncate text-[10px] sm:text-[11px] text-[#5A6870] dark:text-[#93A0A6]">
                          {meta}
                        </p>
                      </div>
                      {isSelected && (
                        <Check
                          className="h-3.5 w-3.5 sm:h-4 sm:w-4 shrink-0 text-[#3F6212] dark:text-[#B9D96B]"
                          aria-hidden="true"
                        />
                      )}
                    </li>
                  );
                })
              )}

              {showCreateOption && (
                <li
                  data-picker-idx={totalMatches}
                  onMouseEnter={() => setHighlightedIndex(totalMatches)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleOpenCreate();
                  }}
                  className={`flex cursor-pointer items-center gap-2 border-t border-[#111B20]/10 dark:border-[#75838A]/25 px-2.5 py-2 sm:px-3 sm:py-2.5 text-[12px] sm:text-[13px] font-semibold text-[#0F766E] dark:text-[#66D6CB] ${
                    highlightedIndex === totalMatches
                      ? 'bg-[#0F766E]/10 dark:bg-[#66D6CB]/10'
                      : 'hover:bg-[#0F766E]/5 dark:hover:bg-[#66D6CB]/10'
                  }`}
                >
                  <UserPlus className="h-3.5 w-3.5 sm:h-4 sm:w-4 shrink-0" aria-hidden="true" />
                  <span className="truncate">Create new user &ldquo;{query.trim()}&rdquo;</span>
                </li>
              )}
            </ul>
          </div>
        )}
      </div>

      {/* Selected chips */}
      {selectedUsers.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {selectedUsers.map(({ id: uid, user }) => (
            <span
              key={uid}
              className="inline-flex max-w-full items-center gap-1 rounded-sm border border-[#0F766E]/30 dark:border-[#66D6CB]/35 bg-[#0F766E]/10 dark:bg-[#0F766E]/20 px-2 py-0.5 sm:px-2.5 sm:py-1 text-[11px] sm:text-xs font-medium text-[#111B20] dark:text-[#E8E8DE]"
            >
              <span className="truncate max-w-[160px] sm:max-w-[200px]">
                {user?.fullName ?? 'Selected user'}
              </span>
              <button
                type="button"
                onClick={() => onToggle(uid)}
                aria-label={`Remove ${user?.fullName ?? 'user'}`}
                className="shrink-0 rounded-sm p-0.5 text-[#5A6870] hover:text-rose-600 dark:text-[#A6B1B6] dark:hover:text-rose-400"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      )}

      {createModalOpen && currentUser && typeof document !== 'undefined' &&
        createPortal(
          <QuickCreateUserModal
            initialQuery={createInitialQuery}
            defaultRole={defaultNewUserRole}
            defaultState={defaultState}
            defaultCollege={defaultCollege}
            defaultDesignation={defaultDesignation}
            currentUser={currentUser}
            onClose={() => setCreateModalOpen(false)}
            onCreated={(created) => {
              setCreateModalOpen(false);
              setQuery('');
              onUserCreated?.(created);
              if (!selectedIds.includes(created.id)) {
                onToggle(created.id);
              }
            }}
          />,
          document.body
        )}
    </div>
  );
}
