import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, PhoneOff, Play, RefreshCw, Video } from 'lucide-react';
import { formatZoomLifecycleLabel } from '../../../shared/zoomUrl';
import {
  endEventZoomSession,
  getEventZoomStatus,
  startEventZoomSession,
  type ZoomEventStatusResponse,
  type ZoomHostStartResponse,
} from '../../services/zoomService';
import { LiveQuizZoomPanel } from '../live/LiveQuizZoomPanel';

interface ZoomHostControlsPanelProps {
  eventId: string;
  eventTitle: string;
  hostName: string;
  startLabel?: string;
  registeredCount?: number;
  liveQuizStatus?: string;
  /** When true, hides quiz-specific notices in Zoom status/end messages. */
  isWebinar?: boolean;
  /** Shows an alert when the quiz ended while Zoom is still LIVE. */
  orphanedWarning?: string;
}

/**
 * Isolated host controls for starting & ending Zoom meetings/webinars.
 * Starting calls the Cloudflare Worker (S2S OAuth create/retrieve + Meeting SDK
 * role=1 JWT + host ZAK token). Ending Zoom NEVER modifies quiz status or timers.
 */
export const ZoomHostControlsPanel = React.memo(function ZoomHostControlsPanel({
  eventId,
  eventTitle,
  hostName,
  startLabel = 'Start Live Stream',
  registeredCount,
  liveQuizStatus,
  isWebinar = false,
  orphanedWarning,
}: ZoomHostControlsPanelProps) {
  const [status, setStatus] = useState<ZoomEventStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<'start' | 'end' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmEndOpen, setConfirmEndOpen] = useState(false);
  const [activeHostJoin, setActiveHostJoin] = useState<ZoomHostStartResponse | null>(null);
  const [embeddedJoinOpen, setEmbeddedJoinOpen] = useState(false);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await getEventZoomStatus(eventId);
      setStatus(next);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : isWebinar
            ? 'Unable to check Zoom status. Please try again.'
            : 'Unable to check Zoom status. Quiz controls remain unaffected.'
      );
    } finally {
      setLoading(false);
    }
  }, [eventId, isWebinar]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleStart = async () => {
    setBusy('start');
    setError(null);
    setNotice(null);
    try {
      const key = `start_${eventId}_${Math.floor(Date.now() / 15_000)}`;
      const res = await startEventZoomSession(eventId, { idempotencyKey: key });
      setActiveHostJoin(res);
      if (res.hostAuthorized === false) {
        setNotice(null);
      } else {
        setNotice(
          res.hostAuthNotice ??
            (res.alreadyLive
              ? 'Zoom session is already live and host ZAK token is verified. Click Join Zoom as Host below to reconnect.'
              : 'Zoom meeting authorized with host ZAK token. Click Join Zoom as Host below to start broadcasting.')
        );
      }
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start Zoom session.');
    } finally {
      setBusy(null);
    }
  };

  const handleEnd = async () => {
    setBusy('end');
    setError(null);
    setNotice(null);
    try {
      await endEventZoomSession(eventId);
      setActiveHostJoin(null);
      setConfirmEndOpen(false);
      setNotice(
        isWebinar
          ? 'Zoom session ended for all participants.'
          : 'Zoom session ended. The quiz session, timer, and responses were not changed.'
      );
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to end Zoom session.');
    } finally {
      setBusy(null);
    }
  };

  const currentLifecycle = status?.status ?? 'NOT_CONFIGURED';
  const isLive = currentLifecycle === 'LIVE';
  const isMandatoryMissing = Boolean(status?.zoomMandatory && !status?.meetingConfigured);
  const canJoinEmbedded = Boolean(status?.meetingConfigured && status?.sdkConfigured !== false);
  const isManualLinkMode = status?.zoomConfigMode === 'LINK_EXISTING';
  const canStartViaApi = Boolean(status?.s2sConfigured);
  const preferEmbeddedJoin = canJoinEmbedded && (isManualLinkMode || !canStartViaApi);

  return (
    <section
      aria-label={`Zoom host controls for ${eventTitle}`}
      className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/35 bg-white dark:bg-[#172329] p-4 space-y-3 shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Video className="h-4 w-4 shrink-0 text-[#0F766E] dark:text-[#66D6CB]" aria-hidden="true" />
          <div className="min-w-0">
            <h3 className="text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE] truncate">
              Zoom Live Video / Webinar Controls
            </h3>
            <p className="text-[11px] text-[#5A6870] dark:text-[#93A0A6]">
              Zoom:{' '}
              <strong className="font-mono text-[#111B20] dark:text-[#E8E8DE]">
                {formatZoomLifecycleLabel(currentLifecycle)}
              </strong>
              {status?.meetingNumber ? ` · ID ${status.meetingNumber}` : ''}
              {liveQuizStatus ? ` · Quiz: ${liveQuizStatus}` : ''}
              {typeof registeredCount === 'number' ? ` · Registered: ${registeredCount}` : ''}
              {status?.zoomMandatory ? ' · Mandatory' : ''}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={loading || busy !== null}
            onClick={() => void loadStatus()}
            aria-label="Refresh Zoom status"
            className="inline-flex min-h-[34px] items-center gap-1 rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] px-2.5 text-xs font-medium text-[#111B20] dark:text-[#E8E8DE] hover:border-[#0F766E] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Refresh</span>
          </button>

          {!isLive ? (
            <>
              {canJoinEmbedded && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => {
                    setError(null);
                    setNotice(null);
                    setActiveHostJoin(null);
                    setEmbeddedJoinOpen((prev) => !prev);
                  }}
                  className={
                    preferEmbeddedJoin
                      ? 'inline-flex min-h-[36px] items-center gap-1.5 rounded-sm bg-[#B9D96B] px-3.5 text-xs font-semibold text-[#111B20] hover:bg-[#66D6CB] disabled:opacity-50'
                      : 'inline-flex min-h-[36px] items-center gap-1.5 rounded-sm border border-[#0F766E]/45 dark:border-[#66D6CB]/45 bg-[#0F766E]/10 dark:bg-[#66D6CB]/15 px-3 text-xs font-semibold text-[#0F766E] dark:text-[#66D6CB] hover:brightness-95 disabled:opacity-50'
                  }
                >
                  <Video className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{embeddedJoinOpen ? 'Hide Embedded Zoom' : 'Join Embedded Meeting'}</span>
                </button>
              )}

              {(status === null || canStartViaApi || !canJoinEmbedded) && (
                <button
                  type="button"
                  disabled={busy !== null || isMandatoryMissing || (status !== null && !canStartViaApi)}
                  onClick={() => void handleStart()}
                  className={
                    preferEmbeddedJoin
                      ? 'inline-flex min-h-[36px] items-center gap-1.5 rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] px-3 text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE] hover:border-[#0F766E] disabled:opacity-50'
                      : 'inline-flex min-h-[36px] items-center gap-1.5 rounded-sm bg-[#B9D96B] px-3.5 text-xs font-semibold text-[#111B20] hover:bg-[#66D6CB] disabled:opacity-50'
                  }
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{busy === 'start' ? 'Starting Zoom...' : startLabel}</span>
                </button>
              )}
            </>
          ) : (
            <>
              {!activeHostJoin && canJoinEmbedded && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => {
                    setError(null);
                    setNotice(null);
                    setEmbeddedJoinOpen((prev) => !prev);
                  }}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-sm bg-[#B9D96B] px-3 text-xs font-semibold text-[#111B20] hover:bg-[#66D6CB] disabled:opacity-50"
                >
                  <Video className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{embeddedJoinOpen ? 'Hide Embedded Zoom' : 'Join Embedded Meeting'}</span>
                </button>
              )}
              {!activeHostJoin && canStartViaApi && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleStart()}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] px-3 text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE] hover:border-[#0F766E] disabled:opacity-50"
                >
                  <Video className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{busy === 'start' ? 'Reconnecting...' : 'Reconnect as Host'}</span>
                </button>
              )}
              {canStartViaApi && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => setConfirmEndOpen(true)}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-sm border border-rose-500/45 bg-rose-50 dark:bg-rose-950/35 px-3 text-xs font-semibold text-rose-800 dark:text-rose-200 hover:bg-rose-100 disabled:opacity-50"
                >
                  <PhoneOff className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>End Zoom Meeting</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {orphanedWarning && isLive && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-sm border border-amber-500/45 bg-amber-50 dark:bg-amber-950/35 px-3 py-2 text-xs text-amber-900 dark:text-amber-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{orphanedWarning}</span>
        </div>
      )}

      {activeHostJoin?.hostAuthorized === false && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-sm border border-amber-500/45 bg-amber-50 dark:bg-amber-950/35 px-3 py-2 text-xs text-amber-900 dark:text-amber-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            <strong>Host authorization not verified:</strong>{' '}
            {activeHostJoin.hostAuthNotice ??
              'A host ZAK token could not be issued. Verify user:read:token:admin and ZOOM_DEFAULT_HOST_USER_ID before relying on host controls.'}
            {activeHostJoin.hostAuthErrorCode ? (
              <span className="ml-1 font-mono text-[10px] opacity-80">
                ({activeHostJoin.hostAuthErrorCode})
              </span>
            ) : null}
          </span>
        </div>
      )}

      {isMandatoryMissing && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-sm border border-amber-500/45 bg-amber-50 dark:bg-amber-950/35 px-3 py-2 text-xs text-amber-900 dark:text-amber-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            Zoom is marked as mandatory for this event, but no meeting is configured yet. An admin
            must add or auto-create a Zoom meeting before starting the live session.
          </span>
        </div>
      )}

      {confirmEndOpen && (
        <div
          role="dialog"
          aria-label="Confirm End Zoom Session"
          className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-rose-500/40 bg-rose-50 dark:bg-rose-950/30 px-3 py-2.5 text-xs text-rose-900 dark:text-rose-200"
        >
          <span>
            {isWebinar
              ? 'End the Zoom webinar for everyone?'
              : 'End the Zoom meeting for everyone? Ending Zoom will not end or pause the quiz.'}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmEndOpen(false)}
              className="rounded-sm border border-[#111B20]/20 bg-white dark:bg-[#111B20] px-2.5 py-1 text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE]"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy === 'end'}
              onClick={() => void handleEnd()}
              className="rounded-sm bg-rose-700 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-50"
            >
              {busy === 'end' ? 'Ending...' : 'Confirm End Zoom'}
            </button>
          </div>
        </div>
      )}

      {notice && (
        <p className="rounded-sm border border-[#0F766E]/30 bg-[#0F766E]/10 px-3 py-2 text-xs text-[#0F766E] dark:text-[#66D6CB]">
          {notice}
        </p>
      )}

      {error && (
        <p
          role="alert"
          className="rounded-sm border border-rose-500/35 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-800 dark:text-rose-200"
        >
          {error}
        </p>
      )}

      {status && !status.sdkConfigured && (
        <p className="text-[11px] text-amber-800 dark:text-amber-300">
          Embedded Zoom cannot start yet because the Cloudflare Worker is missing{' '}
          <code>ZOOM_MEETING_SDK_CLIENT_ID</code> / <code>ZOOM_MEETING_SDK_CLIENT_SECRET</code>.
        </p>
      )}

      {status && status.sdkConfigured && !status.meetingConfigured && (
        <p className="text-[11px] text-amber-800 dark:text-amber-300">
          No Zoom meeting link or ID is saved for this event yet. An admin can paste an existing
          Zoom meeting link in Event Settings.
        </p>
      )}

      {status && status.sdkConfigured && status.meetingConfigured && isManualLinkMode && (
        <p className="text-[11px] text-[#5A6870] dark:text-[#93A0A6]">
          Start the meeting in your Zoom app, then click <strong>Join Embedded Meeting</strong> to
          embed it here in 16:9. You can assign host/co-host directly inside Zoom.
        </p>
      )}

      {activeHostJoin && (
        <LiveQuizZoomPanel
          connectLabel={
            activeHostJoin.hostAuthorized
              ? 'Join Zoom as Host'
              : 'Join Zoom (Host Unverified)'
          }
          meetingStatus={currentLifecycle}
          target={{
            quizId: eventId,
            mode: 'MEETING_SDK',
            meetingNumber: activeHostJoin.meetingNumber,
            passcode: activeHostJoin.password,
            userName: status?.zoomHostDisplayName || hostName || 'Coordinator Host',
            initialHostAuth: {
              signature: activeHostJoin.signature,
              clientId: activeHostJoin.clientId,
              meetingNumber: activeHostJoin.meetingNumber,
              password: activeHostJoin.password,
              zak: activeHostJoin.zak,
              expiresAt: activeHostJoin.expiresAt,
            },
          }}
        />
      )}

      {!activeHostJoin && embeddedJoinOpen && canJoinEmbedded && (
        <LiveQuizZoomPanel
          connectLabel="Join Zoom"
          meetingStatus={currentLifecycle}
          onRefreshStatus={() => void loadStatus()}
          target={{
            quizId: eventId,
            mode: 'MEETING_SDK',
            meetingNumber: status?.meetingNumber,
            userName: status?.zoomHostDisplayName || hostName || 'Coordinator',
          }}
        />
      )}
    </section>
  );
});
