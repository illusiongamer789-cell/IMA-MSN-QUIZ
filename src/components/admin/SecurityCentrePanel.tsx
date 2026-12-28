import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  KeyRound,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  AdaptiveSecurityConfig,
  AdaptiveSecurityOverviewStats,
  HoneytokenDecoyType,
  PublicHoneytokenView,
  SecurityEventRecord,
  SecurityInvestigationStatus,
  SecuritySeverity,
} from '../../../shared/adaptiveSecurity';
import {
  createHoneytoken,
  getSecurityEventDetail,
  getSecurityOverview,
  listHoneytokens,
  listSecurityEvents,
  revokeHoneytoken,
  rotateHoneytoken,
  updateAdaptiveSecurityConfig,
  updateSecurityEventInvestigation,
} from '../../services/securityCentreService';

type SecuritySubTab = 'events' | 'honeytokens' | 'settings';

const SEVERITY_BADGE: Record<SecuritySeverity, string> = {
  INFORMATIONAL:
    'border-[#75838A]/35 bg-[#EAECE4] text-[#3E4D54] dark:bg-[#111B20] dark:text-[#A6B1B6]',
  LOW: 'border-[#0F766E]/35 bg-[#0F766E]/10 text-[#0F766E] dark:border-[#66D6CB]/35 dark:bg-[#66D6CB]/10 dark:text-[#66D6CB]',
  MEDIUM:
    'border-amber-500/40 bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200',
  HIGH: 'border-orange-500/45 bg-orange-50 text-orange-800 dark:bg-orange-950/45 dark:text-orange-200',
  CRITICAL:
    'border-rose-500/50 bg-rose-50 text-rose-800 dark:bg-rose-950/50 dark:text-rose-200',
};

const DECOY_TYPE_LABELS: Record<HoneytokenDecoyType, string> = {
  ADMIN_EXPORT_API: 'Admin Export Trap',
  INTERNAL_CONFIG_API: 'Internal Config Trap',
  QUESTION_BANK_DECOY: 'Question Bank Trap',
  CRAWLER_HONEYPOT_HEADER: 'Header/Token Trap',
  BACKUP_ENDPOINT_DECOY: 'Backup Endpoint Trap',
};

export function SecurityCentrePanel() {
  const [subTab, setSubTab] = useState<SecuritySubTab>('events');
  const [overview, setOverview] = useState<AdaptiveSecurityOverviewStats | null>(null);
  const [events, setEvents] = useState<SecurityEventRecord[]>([]);
  const [eventsNextCursor, setEventsNextCursor] = useState<string | null>(null);
  const [eventsHasMore, setEventsHasMore] = useState(false);
  const [tokens, setTokens] = useState<PublicHoneytokenView[]>([]);
  const [recentTriggers, setRecentTriggers] = useState<SecurityEventRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Event filters
  const [severityFilter, setSeverityFilter] = useState<'' | SecuritySeverity>('');
  const [eventTypeFilter, setEventTypeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | SecurityInvestigationStatus>('');
  const [dateRangeDays, setDateRangeDays] = useState<string>('7');

  // Investigation modal
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [eventDetail, setEventDetail] = useState<{
    event: SecurityEventRecord;
    relatedEvents: SecurityEventRecord[];
  } | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [editStatus, setEditStatus] = useState<SecurityInvestigationStatus>('OPEN');
  const [editNotes, setEditNotes] = useState('');
  const [savingInvestigation, setSavingInvestigation] = useState(false);

  // Honeytoken creation & one-time reveal
  const [newLabel, setNewLabel] = useState('');
  const [newDecoyType, setNewDecoyType] = useState<HoneytokenDecoyType>('INTERNAL_CONFIG_API');
  const [newExpiryDays, setNewExpiryDays] = useState('90');
  const [newNotes, setNewNotes] = useState('');
  const [creatingToken, setCreatingToken] = useState(false);
  const [oneTimeReveal, setOneTimeReveal] = useState<{ label: string; token: string } | null>(null);
  const [copiedReveal, setCopiedReveal] = useState(false);
  const [busyTokenId, setBusyTokenId] = useState<string | null>(null);

  // Settings editor
  const [draftConfig, setDraftConfig] = useState<AdaptiveSecurityConfig | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [confirmAutoContain, setConfirmAutoContain] = useState(false);

  const loadOverviewAndTokens = useCallback(async () => {
    const [ov, tk] = await Promise.all([getSecurityOverview(), listHoneytokens()]);
    setOverview(ov);
    setDraftConfig(ov.config);
    setTokens(tk.tokens);
    setRecentTriggers(tk.recentTriggers);
  }, []);

  const loadEventsPage = useCallback(
    async (cursor?: string | null) => {
      const isAppend = Boolean(cursor);
      if (isAppend) setLoadingMore(true);
      const fromMs =
        dateRangeDays && Number(dateRangeDays) > 0
          ? Date.now() - Number(dateRangeDays) * 24 * 60 * 60 * 1000
          : undefined;
      try {
        const res = await listSecurityEvents({
          severity: severityFilter,
          eventType: eventTypeFilter,
          status: statusFilter,
          from: fromMs,
          limit: 25,
          cursor: cursor ?? null,
        });
        setEvents((prev) => {
          if (!isAppend) return res.items;
          const seen = new Set(prev.map((e) => e.eventId));
          return [...prev, ...res.items.filter((e) => !seen.has(e.eventId))];
        });
        setEventsNextCursor(res.nextCursor);
        setEventsHasMore(res.hasMore);
      } finally {
        if (isAppend) setLoadingMore(false);
      }
    },
    [severityFilter, eventTypeFilter, statusFilter, dateRangeDays]
  );

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setBanner(null);
    try {
      await Promise.all([loadOverviewAndTokens(), loadEventsPage(null)]);
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to load Security Centre data.',
      });
    } finally {
      setLoading(false);
    }
  }, [loadOverviewAndTokens, loadEventsPage]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const openEventDetail = async (eventId: string) => {
    setSelectedEventId(eventId);
    setDetailLoading(true);
    setEventDetail(null);
    try {
      const res = await getSecurityEventDetail(eventId);
      setEventDetail(res);
      setEditStatus(res.event.investigationStatus);
      setEditNotes(res.event.investigationNotes ?? '');
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Could not load event details.',
      });
      setSelectedEventId(null);
    } finally {
      setDetailLoading(false);
    }
  };

  const handleSaveInvestigation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedEventId) return;
    setSavingInvestigation(true);
    try {
      const res = await updateSecurityEventInvestigation({
        eventId: selectedEventId,
        investigationStatus: editStatus,
        investigationNotes: editNotes,
      });
      setEventDetail((prev) => (prev ? { ...prev, event: res.event } : null));
      setEvents((prev) =>
        prev.map((ev) => (ev.eventId === res.event.eventId ? res.event : ev))
      );
      await loadOverviewAndTokens();
      setBanner({ type: 'success', text: `Event status updated to ${editStatus}.` });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to save investigation update.',
      });
    } finally {
      setSavingInvestigation(false);
    }
  };

  const handleCreateToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newLabel.trim().length < 3) return;
    setCreatingToken(true);
    setBanner(null);
    try {
      const expiresInDays = newExpiryDays.trim() ? Number(newExpiryDays) : undefined;
      const res = await createHoneytoken({
        label: newLabel.trim(),
        decoyType: newDecoyType,
        expiresInDays:
          typeof expiresInDays === 'number' && Number.isFinite(expiresInDays)
            ? expiresInDays
            : undefined,
        notes: newNotes.trim() || undefined,
      });
      setOneTimeReveal({ label: res.token.label, token: res.oneTimePlaintextToken });
      setCopiedReveal(false);
      setNewLabel('');
      setNewNotes('');
      await loadOverviewAndTokens();
      setBanner({
        type: 'success',
        text: `Honeytoken "${res.token.label}" created. Copy it now — it will not be shown again.`,
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Could not create honeytoken.',
      });
    } finally {
      setCreatingToken(false);
    }
  };

  const handleRevokeToken = async (token: PublicHoneytokenView) => {
    setBusyTokenId(token.tokenId);
    setBanner(null);
    try {
      await revokeHoneytoken(token.tokenId);
      await loadOverviewAndTokens();
      setBanner({ type: 'success', text: `Revoked honeytoken "${token.label}".` });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Could not revoke honeytoken.',
      });
    } finally {
      setBusyTokenId(null);
    }
  };

  const handleRotateToken = async (token: PublicHoneytokenView) => {
    setBusyTokenId(token.tokenId);
    setBanner(null);
    try {
      const res = await rotateHoneytoken(token.tokenId);
      setOneTimeReveal({
        label: `${res.newToken.label} (rotated)`,
        token: res.oneTimePlaintextToken,
      });
      setCopiedReveal(false);
      await loadOverviewAndTokens();
      setBanner({
        type: 'success',
        text: `Rotated honeytoken "${token.label}". Copy the replacement token now.`,
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Could not rotate honeytoken.',
      });
    } finally {
      setBusyTokenId(null);
    }
  };

  const handleSaveConfig = async (next: {
    monitorOnly: boolean;
    autoContainmentEnabled: boolean;
    honeytokenDetectionEnabled: boolean;
    eventRetentionDays: number;
  }) => {
    setSavingConfig(true);
    setBanner(null);
    try {
      const res = await updateAdaptiveSecurityConfig(next);
      setDraftConfig(res.config);
      setOverview((prev) => (prev ? { ...prev, config: res.config } : prev));
      setConfirmAutoContain(false);
      setBanner({ type: 'success', text: 'Adaptive security policy updated.' });
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to update security policy.',
      });
    } finally {
      setSavingConfig(false);
    }
  };

  const inputClass =
    'mt-1 w-full min-h-[38px] rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] px-3 text-xs text-[#111B20] dark:text-[#E8E8DE] focus:border-[#0F766E] dark:focus:border-[#66D6CB] focus:outline-none';

  const isMonitorMode = overview?.config.monitorOnly !== false;

  return (
    <section className="space-y-5">
      {/* Header */}
      <div className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-white dark:bg-[#172329] p-4 sm:p-5 shadow-sm flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-[#0F766E] dark:text-[#66D6CB]" aria-hidden="true" />
            <h2 className="type-sub-title text-[#111B20] dark:text-[#E8E8DE]">
              Security Centre — AI &amp; Bot Protection
            </h2>
            <span
              className={`rounded-sm border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide ${
                isMonitorMode
                  ? 'border-[#0F766E]/40 bg-[#0F766E]/10 text-[#0F766E] dark:border-[#66D6CB]/40 dark:bg-[#66D6CB]/10 dark:text-[#66D6CB]'
                  : 'border-amber-500/50 bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200'
              }`}
            >
              {isMonitorMode ? 'Monitor-only' : 'Auto-containment active'}
            </span>
          </div>
          <p className="text-xs text-[#5A6870] dark:text-[#93A0A6]">
            Honeytoken traps, automated activity detection, risk scoring, and temporary containment.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void refreshAll()}
          disabled={loading}
          className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-[#F4F5EF] dark:bg-[#111B20] px-3.5 text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE] hover:border-[#0F766E] dark:hover:border-[#66D6CB] disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          Refresh
        </button>
      </div>

      {banner && (
        <div
          role={banner.type === 'error' ? 'alert' : 'status'}
          className={`flex items-center justify-between rounded-sm border px-4 py-2.5 text-xs font-medium ${
            banner.type === 'error'
              ? 'border-rose-500/40 bg-rose-50 text-rose-800 dark:bg-rose-950/40 dark:text-rose-200'
              : 'border-[#3F6212]/40 bg-[#B9D96B]/20 text-[#3F6212] dark:border-[#B9D96B]/40 dark:bg-[#172329] dark:text-[#B9D96B]'
          }`}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="ml-3 font-semibold underline"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* One-time plaintext token reveal dialog */}
      {oneTimeReveal && (
        <div
          role="alertdialog"
          aria-label="Honeytoken created"
          className="rounded-sm border border-amber-500/55 bg-amber-50 dark:bg-amber-950/40 p-4 space-y-2.5"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="space-y-0.5">
              <p className="text-xs font-semibold text-amber-900 dark:text-amber-100">
                One-time honeytoken value for &ldquo;{oneTimeReveal.label}&rdquo;
              </p>
              <p className="text-[11px] text-amber-800 dark:text-amber-200">
                Store this value securely now. Only a cryptographic hash is kept — this plaintext
                cannot be retrieved again.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setOneTimeReveal(null)}
              className="text-amber-800 dark:text-amber-200 hover:opacity-75"
              aria-label="Dismiss token value"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <code className="flex-1 break-all rounded-sm border border-amber-500/40 bg-white dark:bg-[#0C1317] px-3 py-2 font-mono text-xs text-[#111B20] dark:text-[#E8E8DE]">
              {oneTimeReveal.token}
            </code>
            <button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(oneTimeReveal.token);
                  setCopiedReveal(true);
                } catch {
                  setCopiedReveal(false);
                }
              }}
              className="inline-flex min-h-[36px] items-center justify-center gap-1.5 rounded-sm bg-[#111B20] px-3.5 text-xs font-semibold text-white dark:bg-[#B9D96B] dark:text-[#111B20]"
            >
              {copiedReveal ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedReveal ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
      )}

      {/* Overview Stats */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
        {[
          { label: 'Honeytoken Triggers (24h)', value: overview?.honeytokenTriggers24h ?? 0, accent: 'text-rose-600 dark:text-rose-400' },
          { label: 'Suspicious Requests (24h)', value: overview?.suspiciousRequests24h ?? 0, accent: 'text-amber-700 dark:text-amber-300' },
          { label: 'High / Critical (24h)', value: overview?.highOrCritical24h ?? 0, accent: 'text-orange-700 dark:text-orange-300' },
          { label: 'Open Investigations', value: overview?.openInvestigationsCount ?? 0, accent: 'text-[#111B20] dark:text-[#E8E8DE]' },
          { label: 'Active Honeytokens', value: overview?.activeHoneytokens ?? 0, accent: 'text-[#0F766E] dark:text-[#66D6CB]' },
          { label: 'Active Temp Cooldowns', value: overview?.activeContainmentCount ?? 0, accent: 'text-[#3F6212] dark:text-[#B9D96B]' },
        ].map((card) => (
          <div
            key={card.label}
            className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-white dark:bg-[#172329] p-3.5 shadow-sm"
          >
            <p className="text-[11px] font-medium text-[#5A6870] dark:text-[#93A0A6]">
              {card.label}
            </p>
            <p className={`mt-1 font-mono text-2xl font-semibold tabular-nums ${card.accent}`}>
              {loading ? '—' : card.value}
            </p>
          </div>
        ))}
      </div>

      {/* 7-day Severity Breakdown */}
      {overview && (
        <div className="flex flex-wrap items-center gap-2 rounded-sm border border-[#111B20]/12 dark:border-[#75838A]/25 bg-[#EAECE4]/70 dark:bg-[#0C1317] px-4 py-2.5 text-[11px]">
          <span className="font-semibold text-[#3E4D54] dark:text-[#A6B1B6] mr-1">
            7-day events by severity ({overview.totalEvents7d}):
          </span>
          {(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFORMATIONAL'] as SecuritySeverity[]).map(
            (sev) => (
              <span
                key={sev}
                className={`inline-flex items-center gap-1 rounded-sm border px-2 py-0.5 font-mono font-semibold ${SEVERITY_BADGE[sev]}`}
              >
                {sev}: {overview.severityCounts[sev] ?? 0}
              </span>
            )
          )}
        </div>
      )}

      {/* Sub-navigation */}
      <div className="flex items-center gap-1 overflow-x-auto rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-[#EAECE4] dark:bg-[#0C1317] p-1">
        {(
          [
            { id: 'events', label: 'Security Events' },
            { id: 'honeytokens', label: `Honeytokens (${tokens.length})` },
            { id: 'settings', label: 'Containment Settings' },
          ] as Array<{ id: SecuritySubTab; label: string }>
        ).map((tab) => {
          const active = subTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubTab(tab.id)}
              className={`min-h-[36px] whitespace-nowrap rounded-sm px-3.5 text-xs font-semibold transition-colors ${
                active
                  ? 'bg-[#B9D96B] text-[#111B20]'
                  : 'text-[#3E4D54] dark:text-[#A6B1B6] hover:text-[#111B20] dark:hover:text-[#E8E8DE]'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* SUB-TAB 1: SECURITY EVENTS */}
      {subTab === 'events' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-white dark:bg-[#172329] p-4 sm:grid-cols-2 lg:grid-cols-4">
            <label className="text-[11px] font-semibold text-[#5A6870] dark:text-[#93A0A6]">
              Severity
              <select
                value={severityFilter}
                onChange={(e) => setSeverityFilter(e.target.value as '' | SecuritySeverity)}
                className={inputClass}
              >
                <option value="">All severities</option>
                <option value="CRITICAL">Critical</option>
                <option value="HIGH">High</option>
                <option value="MEDIUM">Medium</option>
                <option value="LOW">Low</option>
                <option value="INFORMATIONAL">Informational</option>
              </select>
            </label>
            <label className="text-[11px] font-semibold text-[#5A6870] dark:text-[#93A0A6]">
              Event Type
              <select
                value={eventTypeFilter}
                onChange={(e) => setEventTypeFilter(e.target.value)}
                className={inputClass}
              >
                <option value="">All event types</option>
                <option value="HONEYTOKEN_TRIGGERED">Honeytoken triggered</option>
                <option value="DECOY_ENDPOINT_HIT">Decoy endpoint hit</option>
                <option value="CANARY_ACCESS_ATTEMPT">Canary access attempt</option>
                <option value="ENDPOINT_ENUMERATION_DETECTED">Endpoint enumeration</option>
                <option value="QUESTION_BANK_ENUMERATION">Question enumeration</option>
                <option value="ABNORMAL_PAGINATION_ACCESS">Abnormal pagination</option>
                <option value="REPEATED_EXPORT_ACTIVITY">Repeated export activity</option>
                <option value="ABNORMAL_REGISTRATION_ACTIVITY">Abnormal registration</option>
                <option value="REQUEST_RATE_ANOMALY">Request rate anomaly</option>
              </select>
            </label>
            <label className="text-[11px] font-semibold text-[#5A6870] dark:text-[#93A0A6]">
              Investigation Status
              <select
                value={statusFilter}
                onChange={(e) =>
                  setStatusFilter(e.target.value as '' | SecurityInvestigationStatus)
                }
                className={inputClass}
              >
                <option value="">All statuses</option>
                <option value="OPEN">Open</option>
                <option value="INVESTIGATING">Investigating</option>
                <option value="RESOLVED">Resolved</option>
                <option value="FALSE_POSITIVE">False positive</option>
              </select>
            </label>
            <label className="text-[11px] font-semibold text-[#5A6870] dark:text-[#93A0A6]">
              Date Range
              <select
                value={dateRangeDays}
                onChange={(e) => setDateRangeDays(e.target.value)}
                className={inputClass}
              >
                <option value="1">Last 24 hours</option>
                <option value="7">Last 7 days</option>
                <option value="30">Last 30 days</option>
                <option value="90">Last 90 days</option>
                <option value="">All stored events</option>
              </select>
            </label>
          </div>

          <div className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-white dark:bg-[#172329] overflow-hidden shadow-sm">
            {loading ? (
              <p className="p-5 text-xs text-[#5A6870] dark:text-[#93A0A6]">
                Loading security events...
              </p>
            ) : events.length === 0 ? (
              <p className="p-5 text-xs text-[#5A6870] dark:text-[#93A0A6]">
                No security events match the selected filters.
              </p>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[#111B20]/12 dark:border-[#75838A]/25 bg-[#EAECE4] dark:bg-[#0C1317] text-[#5A6870] dark:text-[#93A0A6]">
                      <tr>
                        <th className="px-3.5 py-2.5 font-semibold">Timestamp</th>
                        <th className="px-3.5 py-2.5 font-semibold">Severity</th>
                        <th className="px-3.5 py-2.5 font-semibold">Event Type</th>
                        <th className="px-3.5 py-2.5 font-semibold">Category</th>
                        <th className="px-3.5 py-2.5 font-semibold text-right">Risk</th>
                        <th className="px-3.5 py-2.5 font-semibold">Action</th>
                        <th className="px-3.5 py-2.5 font-semibold">Status</th>
                        <th className="px-3.5 py-2.5 font-semibold text-right">Inspect</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#111B20]/10 dark:divide-[#75838A]/20">
                      {events.map((ev) => (
                        <tr
                          key={ev.eventId}
                          className="hover:bg-[#F4F5EF] dark:hover:bg-[#111B20]/60"
                        >
                          <td className="px-3.5 py-2.5 font-mono text-[11px] whitespace-nowrap text-[#5A6870] dark:text-[#93A0A6]">
                            {new Date(ev.timestamp).toLocaleString()}
                          </td>
                          <td className="px-3.5 py-2.5 whitespace-nowrap">
                            <span
                              className={`inline-block rounded-sm border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${SEVERITY_BADGE[ev.severity]}`}
                            >
                              {ev.severity}
                            </span>
                          </td>
                          <td className="px-3.5 py-2.5 font-mono text-[11px] font-semibold text-[#111B20] dark:text-[#E8E8DE] whitespace-nowrap">
                            {ev.eventType}
                          </td>
                          <td className="px-3.5 py-2.5 text-[#3E4D54] dark:text-[#A6B1B6] whitespace-nowrap">
                            {ev.endpointCategory}
                          </td>
                          <td className="px-3.5 py-2.5 text-right font-mono tabular-nums font-semibold">
                            {ev.riskScore}
                          </td>
                          <td className="px-3.5 py-2.5 font-mono text-[11px] text-[#5A6870] dark:text-[#93A0A6] whitespace-nowrap">
                            {ev.actionTaken}
                          </td>
                          <td className="px-3.5 py-2.5 font-mono text-[11px] whitespace-nowrap">
                            {ev.investigationStatus}
                          </td>
                          <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => void openEventDetail(ev.eventId)}
                              className="rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 px-2.5 py-1 text-[11px] font-semibold hover:border-[#0F766E] dark:hover:border-[#66D6CB]"
                            >
                              Details
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {eventsHasMore && eventsNextCursor && (
                  <div className="flex justify-center border-t border-[#111B20]/12 dark:border-[#75838A]/25 p-3">
                    <button
                      type="button"
                      disabled={loadingMore}
                      onClick={() => void loadEventsPage(eventsNextCursor)}
                      className="min-h-[34px] rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-[#F4F5EF] dark:bg-[#111B20] px-4 text-xs font-semibold hover:border-[#0F766E] dark:hover:border-[#66D6CB] disabled:opacity-50"
                    >
                      {loadingMore ? 'Loading more...' : 'Load more events'}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 2: HONEYTOKENS */}
      {subTab === 'honeytokens' && (
        <div className="space-y-5">
          <form
            onSubmit={handleCreateToken}
            className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-white dark:bg-[#172329] p-4 sm:p-5 space-y-4 shadow-sm"
          >
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-[#0F766E] dark:text-[#66D6CB]" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                Create honeytoken
              </h3>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <label className="text-[11px] font-semibold text-[#5A6870] dark:text-[#93A0A6]">
                Label
                <input
                  type="text"
                  required
                  minLength={3}
                  maxLength={120}
                  value={newLabel}
                  onChange={(e) => setNewLabel(e.target.value)}
                  placeholder="e.g. QBank Decoy #1"
                  className={inputClass}
                />
              </label>
              <label className="text-[11px] font-semibold text-[#5A6870] dark:text-[#93A0A6]">
                Decoy Type
                <select
                  value={newDecoyType}
                  onChange={(e) => setNewDecoyType(e.target.value as HoneytokenDecoyType)}
                  className={inputClass}
                >
                  {(Object.keys(DECOY_TYPE_LABELS) as HoneytokenDecoyType[]).map((k) => (
                    <option key={k} value={k}>
                      {DECOY_TYPE_LABELS[k]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-[11px] font-semibold text-[#5A6870] dark:text-[#93A0A6]">
                Expiry (days, optional)
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={newExpiryDays}
                  onChange={(e) => setNewExpiryDays(e.target.value)}
                  className={inputClass}
                />
              </label>
              <label className="text-[11px] font-semibold text-[#5A6870] dark:text-[#93A0A6]">
                Notes (optional)
                <input
                  type="text"
                  maxLength={500}
                  value={newNotes}
                  onChange={(e) => setNewNotes(e.target.value)}
                  placeholder="Placement reference"
                  className={inputClass}
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] text-[#5A6870] dark:text-[#93A0A6]">
                Generated server-side via Web Crypto. Only the cryptographic hash is persisted.
              </p>
              <button
                type="submit"
                disabled={creatingToken || newLabel.trim().length < 3}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-sm bg-[#B9D96B] px-4 text-xs font-semibold text-[#111B20] hover:bg-[#66D6CB] transition-colors disabled:opacity-50"
              >
                {creatingToken ? 'Generating...' : 'Generate Honeytoken'}
              </button>
            </div>
          </form>

          <div className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-white dark:bg-[#172329] overflow-hidden shadow-sm">
            {tokens.length === 0 ? (
              <p className="p-5 text-xs text-[#5A6870] dark:text-[#93A0A6]">
                No honeytokens created yet.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#111B20]/12 dark:border-[#75838A]/25 bg-[#EAECE4] dark:bg-[#0C1317] text-[#5A6870] dark:text-[#93A0A6]">
                    <tr>
                      <th className="px-3.5 py-2.5 font-semibold">Label</th>
                      <th className="px-3.5 py-2.5 font-semibold">Hint</th>
                      <th className="px-3.5 py-2.5 font-semibold">Decoy Type</th>
                      <th className="px-3.5 py-2.5 font-semibold">Status</th>
                      <th className="px-3.5 py-2.5 font-semibold text-right">Triggers</th>
                      <th className="px-3.5 py-2.5 font-semibold">Expires</th>
                      <th className="px-3.5 py-2.5 font-semibold text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#111B20]/10 dark:divide-[#75838A]/20">
                    {tokens.map((tok) => (
                      <tr key={tok.tokenId} className="hover:bg-[#F4F5EF] dark:hover:bg-[#111B20]/60">
                        <td className="px-3.5 py-2.5">
                          <p className="font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                            {tok.label}
                          </p>
                          {tok.notes && (
                            <p className="text-[11px] text-[#5A6870] dark:text-[#93A0A6]">
                              {tok.notes}
                            </p>
                          )}
                        </td>
                        <td className="px-3.5 py-2.5 font-mono text-[11px] text-[#5A6870] dark:text-[#93A0A6]">
                          {tok.tokenHint}
                        </td>
                        <td className="px-3.5 py-2.5 text-[#3E4D54] dark:text-[#A6B1B6]">
                          {DECOY_TYPE_LABELS[tok.decoyType] ?? tok.decoyType}
                        </td>
                        <td className="px-3.5 py-2.5 font-mono text-[11px] font-semibold">
                          <span
                            className={
                              tok.status === 'ACTIVE'
                                ? 'text-[#3F6212] dark:text-[#B9D96B]'
                                : tok.status === 'REVOKED'
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : 'text-[#5A6870] dark:text-[#93A0A6]'
                            }
                          >
                            {tok.status}
                          </span>
                        </td>
                        <td className="px-3.5 py-2.5 text-right font-mono tabular-nums">
                          {tok.triggerCount}
                        </td>
                        <td className="px-3.5 py-2.5 font-mono text-[11px] text-[#5A6870] dark:text-[#93A0A6] whitespace-nowrap">
                          {tok.expiresAt ? new Date(tok.expiresAt).toLocaleDateString() : 'Never'}
                        </td>
                        <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                          {tok.status === 'ACTIVE' ? (
                            <div className="inline-flex items-center gap-2">
                              <button
                                type="button"
                                disabled={busyTokenId === tok.tokenId}
                                onClick={() => void handleRotateToken(tok)}
                                className="inline-flex items-center gap-1 rounded-sm border border-[#0F766E]/40 px-2.5 py-1 text-[11px] font-semibold text-[#0F766E] dark:border-[#66D6CB]/40 dark:text-[#66D6CB] disabled:opacity-50"
                              >
                                <RotateCcw className="h-3 w-3" />
                                Rotate
                              </button>
                              <button
                                type="button"
                                disabled={busyTokenId === tok.tokenId}
                                onClick={() => void handleRevokeToken(tok)}
                                className="rounded-sm border border-rose-500/40 px-2.5 py-1 text-[11px] font-semibold text-rose-700 dark:text-rose-300 disabled:opacity-50"
                              >
                                Revoke
                              </button>
                            </div>
                          ) : (
                            <span className="text-[11px] text-[#5A6870] dark:text-[#93A0A6]">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {recentTriggers.length > 0 && (
            <div className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-white dark:bg-[#172329] p-4 space-y-2.5 shadow-sm">
              <h3 className="text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                Recent honeytoken triggers ({recentTriggers.length})
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#EAECE4] dark:bg-[#0C1317] text-[#5A6870] dark:text-[#93A0A6]">
                    <tr>
                      <th className="px-3 py-2 font-semibold">Timestamp</th>
                      <th className="px-3 py-2 font-semibold">Token ID</th>
                      <th className="px-3 py-2 font-semibold">Severity</th>
                      <th className="px-3 py-2 font-semibold">Category</th>
                      <th className="px-3 py-2 font-semibold text-right">Inspect</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#111B20]/10 dark:divide-[#75838A]/20">
                    {recentTriggers.map((ev) => (
                      <tr key={ev.eventId}>
                        <td className="px-3 py-2 font-mono text-[11px] text-[#5A6870] dark:text-[#93A0A6]">
                          {new Date(ev.timestamp).toLocaleString()}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px]">{ev.tokenId ?? '—'}</td>
                        <td className="px-3 py-2">
                          <span
                            className={`rounded-sm border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${SEVERITY_BADGE[ev.severity]}`}
                          >
                            {ev.severity}
                          </span>
                        </td>
                        <td className="px-3 py-2">{ev.endpointCategory}</td>
                        <td className="px-3 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => void openEventDetail(ev.eventId)}
                            className="underline text-[#0F766E] dark:text-[#66D6CB] font-semibold"
                          >
                            View
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* SUB-TAB 3: CONTAINMENT SETTINGS */}
      {subTab === 'settings' && draftConfig && (
        <div className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-white dark:bg-[#172329] p-5 space-y-5 shadow-sm">
          <div className="flex items-start gap-2.5">
            <ShieldCheck className="h-5 w-5 text-[#0F766E] dark:text-[#66D6CB] shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                Enforcement mode &amp; retention policy
              </h3>
              <p className="text-xs text-[#5A6870] dark:text-[#93A0A6]">
                Default mode is monitor-only. Shared institutional IPs are protected against broad
                automated blocking, and no automatic permanent account bans are ever applied.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="flex items-start gap-3 rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 p-3.5 cursor-pointer">
              <input
                type="checkbox"
                checked={draftConfig.honeytokenDetectionEnabled}
                onChange={(e) =>
                  setDraftConfig({ ...draftConfig, honeytokenDetectionEnabled: e.target.checked })
                }
                className="mt-1 h-4 w-4 accent-[#0F766E]"
              />
              <div>
                <p className="text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                  Honeytoken detection enabled
                </p>
                <p className="text-[11px] text-[#5A6870] dark:text-[#93A0A6]">
                  Validate candidate honeytokens presented to monitored decoy endpoints.
                </p>
              </div>
            </label>

            <label className="flex items-start gap-3 rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 p-3.5 cursor-pointer">
              <input
                type="checkbox"
                checked={draftConfig.monitorOnly}
                onChange={(e) =>
                  setDraftConfig({
                    ...draftConfig,
                    monitorOnly: e.target.checked,
                    autoContainmentEnabled: e.target.checked
                      ? false
                      : draftConfig.autoContainmentEnabled,
                  })
                }
                className="mt-1 h-4 w-4 accent-[#0F766E]"
              />
              <div>
                <p className="text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                  Monitor-only mode (recommended default)
                </p>
                <p className="text-[11px] text-[#5A6870] dark:text-[#93A0A6]">
                  Log and score events for administrator review without applying temporary blocks.
                </p>
              </div>
            </label>

            <label className="flex items-start gap-3 rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 p-3.5 cursor-pointer">
              <input
                type="checkbox"
                disabled={draftConfig.monitorOnly}
                checked={!draftConfig.monitorOnly && draftConfig.autoContainmentEnabled}
                onChange={(e) =>
                  setDraftConfig({
                    ...draftConfig,
                    autoContainmentEnabled: e.target.checked,
                  })
                }
                className="mt-1 h-4 w-4 accent-amber-600 disabled:opacity-40"
              />
              <div>
                <p className="text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                  Temporary automatic containment
                </p>
                <p className="text-[11px] text-[#5A6870] dark:text-[#93A0A6]">
                  Apply short cooldowns ({draftConfig.thresholds.tempCooldownSeconds}s) for verified
                  high-risk or correlated triggers when monitor-only is turned off.
                </p>
              </div>
            </label>

            <label className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 p-3.5 text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE]">
              Event retention (days)
              <input
                type="number"
                min={7}
                max={365}
                value={draftConfig.eventRetentionDays}
                onChange={(e) =>
                  setDraftConfig({
                    ...draftConfig,
                    eventRetentionDays: Math.max(7, Math.min(365, Number(e.target.value) || 90)),
                  })
                }
                className={inputClass}
              />
            </label>
          </div>

          {confirmAutoContain && (
            <div className="rounded-sm border border-amber-500/50 bg-amber-50 dark:bg-amber-950/40 p-3.5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-2 text-xs text-amber-900 dark:text-amber-100">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>
                  Confirm enabling temporary automatic containment for verified high-risk triggers.
                  You can revert to monitor-only at any time.
                </span>
              </div>
              <div className="flex gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setConfirmAutoContain(false)}
                  className="rounded-sm border border-amber-600/40 px-3 py-1.5 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={savingConfig}
                  onClick={() =>
                    void handleSaveConfig({
                      honeytokenDetectionEnabled: draftConfig.honeytokenDetectionEnabled,
                      monitorOnly: draftConfig.monitorOnly,
                      autoContainmentEnabled: draftConfig.autoContainmentEnabled,
                      eventRetentionDays: draftConfig.eventRetentionDays,
                    })
                  }
                  className="rounded-sm bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white"
                >
                  Confirm &amp; Save
                </button>
              </div>
            </div>
          )}

          <div className="flex justify-end">
            <button
              type="button"
              disabled={savingConfig}
              onClick={() => {
                if (!draftConfig.monitorOnly && draftConfig.autoContainmentEnabled) {
                  setConfirmAutoContain(true);
                  return;
                }
                void handleSaveConfig({
                  honeytokenDetectionEnabled: draftConfig.honeytokenDetectionEnabled,
                  monitorOnly: draftConfig.monitorOnly,
                  autoContainmentEnabled: draftConfig.autoContainmentEnabled,
                  eventRetentionDays: draftConfig.eventRetentionDays,
                });
              }}
              className="inline-flex min-h-[40px] items-center rounded-sm bg-[#B9D96B] px-5 text-xs font-semibold text-[#111B20] hover:bg-[#66D6CB] transition-colors disabled:opacity-50"
            >
              {savingConfig ? 'Saving...' : 'Save Settings'}
            </button>
          </div>
        </div>
      )}

      {/* EVENT INVESTIGATION DETAIL MODAL */}
      {selectedEventId && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Security event details"
        >
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-white dark:bg-[#172329] p-5 shadow-xl space-y-4">
            <div className="flex items-start justify-between gap-3 border-b border-[#111B20]/12 dark:border-[#75838A]/25 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                  Security event investigation
                </h3>
                <p className="font-mono text-[11px] text-[#5A6870] dark:text-[#93A0A6]">
                  {selectedEventId}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSelectedEventId(null);
                  setEventDetail(null);
                }}
                aria-label="Close modal"
                className="text-[#5A6870] hover:text-[#111B20] dark:text-[#93A0A6] dark:hover:text-[#E8E8DE]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {detailLoading || !eventDetail ? (
              <p className="text-xs text-[#5A6870] dark:text-[#93A0A6]">Loading event details...</p>
            ) : (
              <div className="space-y-4 text-xs">
                <div className="grid grid-cols-2 gap-3 rounded-sm bg-[#F4F5EF] dark:bg-[#111B20] p-3.5 sm:grid-cols-3">
                  <div>
                    <span className="block text-[10px] uppercase text-[#5A6870] dark:text-[#93A0A6]">
                      Severity
                    </span>
                    <span
                      className={`mt-0.5 inline-block rounded-sm border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${SEVERITY_BADGE[eventDetail.event.severity]}`}
                    >
                      {eventDetail.event.severity}
                    </span>
                  </div>
                  <div>
                    <span className="block text-[10px] uppercase text-[#5A6870] dark:text-[#93A0A6]">
                      Risk Score
                    </span>
                    <span className="font-mono font-semibold">{eventDetail.event.riskScore}</span>
                  </div>
                  <div>
                    <span className="block text-[10px] uppercase text-[#5A6870] dark:text-[#93A0A6]">
                      Correlation ID
                    </span>
                    <span className="font-mono break-all">{eventDetail.event.requestId}</span>
                  </div>
                  <div>
                    <span className="block text-[10px] uppercase text-[#5A6870] dark:text-[#93A0A6]">
                      Detection Method
                    </span>
                    <span className="font-mono">{eventDetail.event.detectionMethod}</span>
                  </div>
                  <div>
                    <span className="block text-[10px] uppercase text-[#5A6870] dark:text-[#93A0A6]">
                      Source
                    </span>
                    <span className="font-mono">{eventDetail.event.sourceClassification}</span>
                  </div>
                  <div>
                    <span className="block text-[10px] uppercase text-[#5A6870] dark:text-[#93A0A6]">
                      User ID
                    </span>
                    <span className="font-mono break-all">
                      {eventDetail.event.authenticatedUserId ?? 'Unauthenticated'}
                    </span>
                  </div>
                </div>

                <div>
                  <p className="text-[11px] font-semibold text-[#5A6870] dark:text-[#93A0A6]">
                    Detection reason
                  </p>
                  <p className="mt-0.5 text-[#111B20] dark:text-[#E8E8DE]">
                    {eventDetail.event.detectionReason}
                  </p>
                </div>

                <div>
                  <p className="text-[11px] font-semibold text-[#5A6870] dark:text-[#93A0A6]">
                    Sanitized metadata
                  </p>
                  <pre className="mt-1 overflow-x-auto rounded-sm border border-[#111B20]/12 dark:border-[#75838A]/25 bg-[#F4F5EF] dark:bg-[#0C1317] p-2.5 font-mono text-[11px]">
                    {JSON.stringify(eventDetail.event.metadata, null, 2)}
                  </pre>
                </div>

                {eventDetail.relatedEvents.length > 0 && (
                  <div>
                    <p className="text-[11px] font-semibold text-[#5A6870] dark:text-[#93A0A6] mb-1.5">
                      Related events from same client hash ({eventDetail.relatedEvents.length})
                    </p>
                    <ul className="space-y-1">
                      {eventDetail.relatedEvents.map((rel) => (
                        <li
                          key={rel.eventId}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-[#111B20]/10 dark:border-[#75838A]/20 px-2.5 py-1.5 font-mono text-[11px]"
                        >
                          <span>{rel.eventType}</span>
                          <span className="text-[#5A6870] dark:text-[#93A0A6]">
                            {rel.severity} · {new Date(rel.timestamp).toLocaleString()}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <form
                  onSubmit={handleSaveInvestigation}
                  className="space-y-3 border-t border-[#111B20]/12 dark:border-[#75838A]/25 pt-3.5"
                >
                  <label className="block text-[11px] font-semibold text-[#5A6870] dark:text-[#93A0A6]">
                    Investigation Status
                    <select
                      value={editStatus}
                      onChange={(e) =>
                        setEditStatus(e.target.value as SecurityInvestigationStatus)
                      }
                      className={inputClass}
                    >
                      <option value="OPEN">Open</option>
                      <option value="INVESTIGATING">Investigating</option>
                      <option value="RESOLVED">Resolved</option>
                      <option value="FALSE_POSITIVE">False positive</option>
                    </select>
                  </label>
                  <label className="block text-[11px] font-semibold text-[#5A6870] dark:text-[#93A0A6]">
                    Investigation Notes
                    <textarea
                      rows={3}
                      maxLength={1500}
                      value={editNotes}
                      onChange={(e) => setEditNotes(e.target.value)}
                      placeholder="Document findings, follow-up actions, or false-positive context..."
                      className={inputClass}
                    />
                  </label>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedEventId(null);
                        setEventDetail(null);
                      }}
                      className="rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 px-4 py-2 text-xs font-semibold"
                    >
                      Close
                    </button>
                    <button
                      type="submit"
                      disabled={savingInvestigation}
                      className="rounded-sm bg-[#B9D96B] px-4 py-2 text-xs font-semibold text-[#111B20] disabled:opacity-50"
                    >
                      {savingInvestigation ? 'Saving...' : 'Save Investigation'}
                    </button>
                  </div>
                </form>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
