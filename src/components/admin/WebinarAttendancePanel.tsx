import React, { useEffect, useMemo, useState } from 'react';
import { Download, Upload, Users, X } from 'lucide-react';
import type {
  AttendanceSource,
  AttendanceStatus,
  EventAttendanceRecord,
  QuizEvent,
  RegistrationRecord,
} from '../../../shared/types';
import {
  exportWebinarAttendanceXlsx,
  importWebinarAttendance,
  listEventAttendance,
  markWebinarAttendance,
  type ImportAttendanceRow,
} from '../../services/eventService';
import { useAuth } from '../../context/AuthContext';
import { ZoomHostControlsPanel } from '../qm/ZoomHostControlsPanel';
import { listRegistrationsByQuiz } from '../../services/quizCatalogService';

interface WebinarAttendancePanelProps {
  event: QuizEvent;
  onClose: () => void;
}

export function WebinarAttendancePanel({ event, onClose }: WebinarAttendancePanelProps) {
  const { user } = useAuth();
  const [registrations, setRegistrations] = useState<RegistrationRecord[]>([]);
  const [records, setRecords] = useState<EventAttendanceRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [savingUserId, setSavingUserId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const [importText, setImportText] = useState('');
  const [importSource, setImportSource] = useState<AttendanceSource>('CSV_IMPORT');
  const [importing, setImporting] = useState(false);

  const loadData = async () => {
    setLoading(true);
    setError(null);
    try {
      const [regs, att] = await Promise.all([
        listRegistrationsByQuiz(event.id, 2000),
        listEventAttendance(event.id),
      ]);
      setRegistrations(regs);
      setRecords(att);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load attendance data.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [event.id]);

  const attByUser = useMemo(() => {
    const map = new Map<string, EventAttendanceRecord>();
    for (const r of records) map.set(r.userId, r);
    return map;
  }, [records]);

  const activeRegs = useMemo(
    () => registrations.filter((r) => r.status === 'REGISTERED'),
    [registrations]
  );

  const summary = useMemo(() => {
    let attended = 0;
    let partial = 0;
    let absent = 0;
    let notVerified = 0;
    for (const r of activeRegs) {
      const status = attByUser.get(r.userId)?.status ?? 'NOT_VERIFIED';
      if (status === 'ATTENDED') attended += 1;
      else if (status === 'PARTIALLY_ATTENDED') partial += 1;
      else if (status === 'ABSENT') absent += 1;
      else notVerified += 1;
    }
    const pct =
      activeRegs.length > 0
        ? Math.round(((attended + partial) / activeRegs.length) * 10000) / 100
        : 0;
    return { total: activeRegs.length, attended, partial, absent, notVerified, pct };
  }, [activeRegs, attByUser]);

  const handleMark = async (
    reg: RegistrationRecord,
    status: AttendanceStatus,
    durationMinutes?: number
  ) => {
    setSavingUserId(reg.userId);
    setError(null);
    try {
      const updated = await markWebinarAttendance(event.id, {
        userId: reg.userId,
        participantId: reg.participantId,
        participantName: reg.fullName,
        email: reg.email,
        status,
        durationMinutes: durationMinutes ?? (status === 'ATTENDED' ? event.durationMinutes || 60 : 0),
        joinCount: status === 'ATTENDED' || status === 'PARTIALLY_ATTENDED' ? 1 : 0,
      });
      setRecords((prev) => {
        const rest = prev.filter((r) => r.userId !== updated.userId);
        return [...rest, updated];
      });
      setToast(`Updated ${reg.fullName} → ${status}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update attendance.');
    } finally {
      setSavingUserId(null);
    }
  };

  const handleImport = async () => {
    setError(null);
    setToast(null);
    const trimmed = importText.trim();
    if (!trimmed) {
      setError('Paste verified attendance CSV or JSON rows before importing.');
      return;
    }

    let rows: ImportAttendanceRow[] = [];
    try {
      if (trimmed.startsWith('[')) {
        rows = JSON.parse(trimmed) as ImportAttendanceRow[];
      } else {
        const lines = trimmed.split(/\r?\n/).filter((l) => l.trim());
        if (lines.length < 2) {
          throw new Error('CSV must include a header row and at least one data row.');
        }
        const headers = lines[0].split(',').map((h) => h.trim().toLowerCase());
        rows = lines.slice(1).map((line) => {
          const cols = line.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
          const obj: ImportAttendanceRow = {};
          headers.forEach((h, idx) => {
            const val = cols[idx] ?? '';
            if (!val) return;
            if (h.includes('email')) obj.email = val;
            else if (h.includes('participant')) obj.participantId = val;
            else if (h.includes('userid') || h === 'uid') obj.userId = val;
            else if (h.includes('join')) obj.joinTime = val;
            else if (h.includes('leave')) obj.leaveTime = val;
            else if (h.includes('minute')) obj.durationMinutes = Number(val);
            else if (h.includes('second') || h.includes('duration')) obj.durationSeconds = Number(val);
            else if (h.includes('status')) obj.status = val;
            else if (h.includes('note')) obj.notes = val;
          });
          return obj;
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to parse attendance import data.');
      return;
    }

    setImporting(true);
    try {
      const res = await importWebinarAttendance(event.id, rows, importSource);
      setToast(
        `Imported ${res.importedCount} record(s)` +
          (res.unmatchedCount > 0 ? ` · ${res.unmatchedCount} unmatched skipped` : '')
      );
      setImportText('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Attendance import failed.');
    } finally {
      setImporting(false);
    }
  };

  const handleExport = async () => {
    setExporting(true);
    setError(null);
    try {
      await exportWebinarAttendanceXlsx({
        event,
        registrations,
        attendanceRecords: records,
      });
      setToast('Attendance Excel (.xlsx) report downloaded.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to export attendance workbook.');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#111B20]/70 dark:bg-[#0C1317]/80 p-4 overflow-y-auto backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
    >
      <div className="my-6 flex max-h-[90vh] w-full max-w-5xl flex-col rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-white dark:bg-[#172329] shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#111B20]/15 dark:border-[#75838A]/30 bg-[#EAECE4] dark:bg-[#0C1317] px-6 py-4">
          <div>
            <h2 className="type-card-title text-[#111B20] dark:text-[#E8E8DE] flex items-center gap-2">
              <Users className="h-5 w-5 text-[#0F766E] dark:text-[#66D6CB]" aria-hidden="true" />
              Webinar Attendance
            </h2>
            <p className="text-xs text-[#5A6870] dark:text-[#93A0A6]">
              {event.title} · Platform: {event.webinarConfig?.platform ?? 'OTHER'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={exporting || loading}
              onClick={handleExport}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-sm bg-[#0F766E] px-3.5 text-xs font-semibold text-white hover:bg-[#0D9488] disabled:opacity-60"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              {exporting ? 'Exporting...' : 'Export Attendance (.xlsx)'}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close attendance panel"
              className="inline-flex min-h-[38px] min-w-[38px] items-center justify-center rounded-sm text-[#5A6870] hover:bg-white dark:hover:bg-[#172329]"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {(event.webinarConfig?.platform ?? 'ZOOM') === 'ZOOM' && (
            <ZoomHostControlsPanel
              eventId={event.id}
              eventTitle={event.title}
              hostName={user?.fullName || 'Webinar Host'}
              startLabel="Start Webinar"
            />
          )}
          {error && (
            <div className="rounded-sm border border-rose-500/40 bg-rose-50 dark:bg-rose-950/35 px-4 py-2.5 text-xs text-rose-800 dark:text-rose-200">
              {error}
            </div>
          )}
          {toast && (
            <div className="rounded-sm border border-emerald-500/40 bg-emerald-50 dark:bg-emerald-950/35 px-4 py-2.5 text-xs text-emerald-800 dark:text-emerald-200">
              {toast}
            </div>
          )}

          {event.webinarConfig?.platform === 'YOUTUBE_LIVE' && (
            <div className="rounded-sm border border-amber-500/40 bg-amber-50 dark:bg-amber-950/25 px-4 py-2.5 text-xs text-amber-900 dark:text-amber-200">
              YouTube Live does not expose per-participant attendance logs. Participants remain{' '}
              <strong>NOT_VERIFIED</strong> until marked manually or imported from a verified
              check-in sheet.
            </div>
          )}

          {/* KPI Summary */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-6">
            {[
              ['Registered', summary.total],
              ['Attended', summary.attended],
              ['Partial', summary.partial],
              ['Absent', summary.absent],
              ['Not Verified', summary.notVerified],
              ['Attendance %', `${summary.pct}%`],
            ].map(([label, val]) => (
              <div
                key={String(label)}
                className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-[#F4F5EF] dark:bg-[#111B20] p-3"
              >
                <p className="text-[11px] font-medium text-[#5A6870] dark:text-[#93A0A6]">
                  {label}
                </p>
                <p className="mt-1 font-mono text-lg font-bold text-[#111B20] dark:text-[#E8E8DE]">
                  {val}
                </p>
              </div>
            ))}
          </div>

          {/* Verified Import */}
          <section className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-[#F4F5EF] dark:bg-[#111B20] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE] flex items-center gap-1.5">
                <Upload className="h-3.5 w-3.5 text-[#0F766E]" aria-hidden="true" />
                Import Verified Attendance Logs (CSV or JSON)
              </p>
              <select
                value={importSource}
                onChange={(e) => setImportSource(e.target.value as AttendanceSource)}
                className="min-h-[32px] rounded-sm border border-[#111B20]/20 bg-white dark:bg-[#172329] px-2 text-xs"
              >
                <option value="CSV_IMPORT">CSV / Sheet Import</option>
                <option value="ZOOM_WEBHOOK">Zoom Verified Log</option>
              </select>
            </div>
            <textarea
              rows={3}
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              placeholder={'email,joinTime,leaveTime,durationMinutes,status\nalice@example.com,2026-08-01T10:00:00Z,2026-08-01T10:50:00Z,50,ATTENDED'}
              className="w-full rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-white dark:bg-[#172329] p-2.5 font-mono text-[11px] text-[#111B20] dark:text-[#E8E8DE]"
            />
            <button
              type="button"
              disabled={importing}
              onClick={handleImport}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-sm bg-[#111B20] dark:bg-[#B9D96B] px-3.5 text-xs font-semibold text-white dark:text-[#111B20] disabled:opacity-60"
            >
              {importing ? 'Importing...' : 'Import Attendance Rows'}
            </button>
          </section>

          {/* Participant Attendance Table */}
          {loading ? (
            <p className="py-8 text-center text-sm text-[#5A6870]">Loading attendance records...</p>
          ) : activeRegs.length === 0 ? (
            <p className="py-8 text-center text-sm text-[#5A6870]">
              No confirmed registrations for this webinar yet.
            </p>
          ) : (
            <div className="overflow-x-auto rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#111B20] text-white">
                  <tr>
                    <th className="px-3 py-2.5 font-semibold">Participant</th>
                    <th className="px-3 py-2.5 font-semibold">Email</th>
                    <th className="px-3 py-2.5 font-semibold">Status</th>
                    <th className="px-3 py-2.5 font-semibold">Duration</th>
                    <th className="px-3 py-2.5 font-semibold">Source</th>
                    <th className="px-3 py-2.5 font-semibold">Quick Mark</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#111B20]/10 dark:divide-[#75838A]/20">
                  {activeRegs.map((reg) => {
                    const att = attByUser.get(reg.userId);
                    const status = att?.status ?? 'NOT_VERIFIED';
                    const busy = savingUserId === reg.userId;
                    return (
                      <tr key={reg.userId} className="bg-white dark:bg-[#172329]">
                        <td className="px-3 py-2 font-medium text-[#111B20] dark:text-[#E8E8DE]">
                          <div>{reg.fullName}</div>
                          <div className="font-mono text-[10px] text-[#5A6870]">
                            {reg.participantId}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-[#5A6870] dark:text-[#93A0A6]">
                          {reg.email}
                        </td>
                        <td className="px-3 py-2 font-semibold">{status}</td>
                        <td className="px-3 py-2 font-mono">
                          {att?.totalDurationSeconds
                            ? `${Math.round(att.totalDurationSeconds / 60)} min`
                            : '0 min'}
                        </td>
                        <td className="px-3 py-2 text-[11px] text-[#5A6870]">
                          {att?.source ?? 'NOT_AVAILABLE'}
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex flex-wrap gap-1">
                            {(['ATTENDED', 'PARTIALLY_ATTENDED', 'ABSENT'] as AttendanceStatus[]).map(
                              (st) => (
                                <button
                                  key={st}
                                  type="button"
                                  disabled={busy}
                                  onClick={() => handleMark(reg, st)}
                                  className={`rounded-sm border px-2 py-1 text-[10px] font-semibold ${
                                    status === st
                                      ? 'border-[#0F766E] bg-[#0F766E] text-white'
                                      : 'border-[#111B20]/20 dark:border-[#75838A]/35 text-[#111B20] dark:text-[#E8E8DE] hover:border-[#0F766E]'
                                  }`}
                                >
                                  {st === 'PARTIALLY_ATTENDED' ? 'Partial' : st === 'ATTENDED' ? 'Present' : 'Absent'}
                                </button>
                              )
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
