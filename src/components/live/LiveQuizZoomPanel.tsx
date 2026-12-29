import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  PhoneOff,
  RefreshCw,
  RotateCcw,
  Video,
  VideoOff,
} from 'lucide-react';
import type { ZoomMeetingLifecycleStatus } from '../../../shared/types';
import {
  formatZoomMediaError,
  getZoomMinimizedLabel,
  resolvePreferredZoomMeetingView,
  type ZoomMediaAdapter,
  type ZoomSessionConnectConfig,
} from '../../lib/zoomMediaController';
import { loadZoomMeetingSdkAdapter } from '../../lib/zoomMeetingSdkLoader';
import { useZoomMediaController } from '../../hooks/useZoomMediaController';
import {
  getEventZoomStatus,
  recordZoomAttendanceEvent,
  requestZoomSessionSignature,
} from '../../services/zoomService';

export interface LiveZoomSessionTarget {
  quizId: string;
  mode: 'VIDEO_SDK' | 'MEETING_SDK';
  topic?: string;
  meetingNumber?: string;
  passcode?: string;
  userName: string;
  instructions?: string;
  initialHostAuth?: {
    signature: string;
    clientId: string;
    meetingNumber: string;
    password?: string;
    zak?: string;
    expiresAt?: number;
  } | null;
}

export interface LiveQuizZoomPanelProps {
  adapter?: ZoomMediaAdapter | null;
  target: LiveZoomSessionTarget;
  connectLabel?: string;
  meetingStatus?: ZoomMeetingLifecycleStatus;
  trackAttendance?: boolean;
  /** Enables compact fixed-height split sizing inside the live quiz room. */
  embeddedInQuizRoom?: boolean;
  /** Triggers a one-shot status refresh when this token changes (e.g. stage transition). */
  refreshSignal?: string | number;
  /** Optional callback to refresh parent Zoom status alongside internal check. */
  onRefreshStatus?: () => void;
}

function makeAttendanceSessionId(eventId: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `zsdk_${eventId}_${Date.now()}_${rand}`.slice(0, 120);
}

/**
 * Memo-isolated Zoom video/audio panel for webinars and live quiz rooms.
 * - Supports 3 explicit display states: Expanded, Minimized (audio preserved,
 *   video collapsed / paused where SDK allows), and Disconnected (Rejoin Zoom).
 * - Automatically selects Zoom Meeting SDK Client View on mobile browsers
 *   and Component View on desktop browsers without downgrading React.
 * - Leave Zoom always shows a confirmation prompt and NEVER exits the quiz.
 * - Loads Meeting SDK lazily on demand ONLY when the user joins/rejoins.
 * - Fetches live Zoom status on mount, on stage transition signal, and on
 *   manual Refresh (zero 1s polling, never resets quiz state).
 */
export const LiveQuizZoomPanel = React.memo(function LiveQuizZoomPanel({
  adapter = null,
  target,
  connectLabel = 'Join Zoom',
  meetingStatus,
  trackAttendance = false,
  embeddedInQuizRoom = false,
  refreshSignal,
  onRefreshStatus,
}: LiveQuizZoomPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const loadedAdapterRef = useRef<ZoomMediaAdapter | null>(null);
  const attendanceSessionIdRef = useRef<string | null>(null);
  const connectInFlightRef = useRef(false);
  const consumedInitialHostAuthRef = useRef<LiveZoomSessionTarget['initialHostAuth']>(null);
  const [loadingSdk, setLoadingSdk] = useState(false);
  const [refreshingStatus, setRefreshingStatus] = useState(false);
  const [liveStatusOverride, setLiveStatusOverride] = useState<ZoomMeetingLifecycleStatus | null>(
    null
  );
  const [liveMeetingNumberOverride, setLiveMeetingNumberOverride] = useState<string | undefined>(
    undefined
  );
  const [liveInstructionsOverride, setLiveInstructionsOverride] = useState<string | undefined>(
    undefined
  );
  const [signatureError, setSignatureError] = useState<string | null>(null);
  const [hostAuthWarning, setHostAuthWarning] = useState<string | null>(null);
  const [confirmLeaveOpen, setConfirmLeaveOpen] = useState(false);
  const [hasJoinedOnce, setHasJoinedOnce] = useState(false);

  const preferredView = resolvePreferredZoomMeetingView();
  const { state, connectWithAdapter, minimize, restore, disconnect, toggleMic } =
    useZoomMediaController(adapter);

  const effectiveMeetingStatus = liveStatusOverride ?? meetingStatus;
  const effectiveMeetingNumber = liveMeetingNumberOverride ?? target.meetingNumber;
  const effectiveInstructions = liveInstructionsOverride ?? target.instructions;

  const fetchZoomStatus = useCallback(async () => {
    if (!target.quizId) return;
    setRefreshingStatus(true);
    try {
      const status = await getEventZoomStatus(target.quizId);
      setLiveStatusOverride(status.status);
      if (status.meetingNumber) {
        setLiveMeetingNumberOverride(status.meetingNumber);
      }
      if (status.zoomParticipantInstructions) {
        setLiveInstructionsOverride(status.zoomParticipantInstructions);
      }
      onRefreshStatus?.();
    } catch {
      // Status refresh errors must never disrupt the live quiz room
    } finally {
      setRefreshingStatus(false);
    }
  }, [onRefreshStatus, target.quizId]);

  useEffect(() => {
    // Only fetch live status automatically for participants joining via Worker
    if (target.initialHostAuth || adapter) return;
    void fetchZoomStatus();
  }, [adapter, fetchZoomStatus, refreshSignal, target.initialHostAuth, target.quizId]);

  const reportLeaveIfNeeded = useCallback(() => {
    const activeSessionId = attendanceSessionIdRef.current;
    if (!trackAttendance || !activeSessionId) return;
    attendanceSessionIdRef.current = null;
    void recordZoomAttendanceEvent(target.quizId, {
      action: 'LEAVE',
      sessionId: activeSessionId,
    }).catch(() => {
      // Attendance logging must never disrupt Zoom or quiz flows
    });
  }, [target.quizId, trackAttendance]);

  useEffect(() => {
    return () => {
      reportLeaveIfNeeded();
    };
  }, [reportLeaveIfNeeded]);

  const handleConnect = useCallback(async () => {
    if (connectInFlightRef.current) return;
    connectInFlightRef.current = true;
    setSignatureError(null);
    setHostAuthWarning(null);
    setConfirmLeaveOpen(false);
    setLoadingSdk(true);
    try {
      let resolvedAdapter = adapter ?? loadedAdapterRef.current;
      if (!resolvedAdapter && target.mode === 'MEETING_SDK') {
        resolvedAdapter = await loadZoomMeetingSdkAdapter(preferredView);
        loadedAdapterRef.current = resolvedAdapter;
      }
      if (!resolvedAdapter) {
        setSignatureError('Zoom SDK client is not configured in this build.');
        return;
      }

      const isHostTarget = Boolean(target.initialHostAuth);
      const initialAuth = target.initialHostAuth;
      const initialAuthUnexpired =
        !initialAuth?.expiresAt || initialAuth.expiresAt > Date.now() + 30_000;
      const canUseInitialHostAuth =
        Boolean(initialAuth) &&
        target.mode === 'MEETING_SDK' &&
        !hasJoinedOnce &&
        state.status !== 'ERROR' &&
        consumedInitialHostAuthRef.current !== initialAuth &&
        initialAuthUnexpired;

      let config: ZoomSessionConnectConfig;
      if (canUseInitialHostAuth && initialAuth) {
        consumedInitialHostAuthRef.current = initialAuth;
        config = {
          mode: 'MEETING_SDK',
          signature: initialAuth.signature,
          clientId: initialAuth.clientId,
          meetingNumber: initialAuth.meetingNumber,
          passcode: initialAuth.password ?? target.passcode,
          zak: initialAuth.zak,
          userName: target.userName,
          containerElement: containerRef.current,
          leaveUrl: typeof window !== 'undefined' ? window.location.href : undefined,
        };
      } else {
        const sig = await requestZoomSessionSignature({
          quizId: target.quizId,
          mode: target.mode,
          topic: target.topic,
          meetingNumber: effectiveMeetingNumber,
          ...(isHostTarget && target.mode === 'MEETING_SDK' ? { role: 1, includeZak: true } : {}),
        });

        if (isHostTarget && sig.hostAuthorized === false) {
          setHostAuthWarning(
            sig.hostAuthNotice ??
              'Host ZAK authorization could not be verified on rejoin. Host controls may be unavailable.'
          );
        }

        config = {
          mode: sig.mode,
          signature: sig.signature,
          clientId: sig.clientId,
          topic: target.topic,
          meetingNumber: sig.meetingNumber ?? effectiveMeetingNumber,
          passcode: sig.password ?? target.passcode,
          ...(sig.zak ? { zak: sig.zak } : {}),
          userName: target.userName,
          containerElement: containerRef.current,
          leaveUrl: typeof window !== 'undefined' ? window.location.href : undefined,
        };
      }

      // Ensure Component View mount element is visible and laid out before SDK init()/join().
      if (
        resolvedAdapter.mode === 'MEETING_SDK_COMPONENT' &&
        containerRef.current &&
        containerRef.current.classList.contains('hidden')
      ) {
        await new Promise<void>((resolve) => {
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => resolve());
          } else {
            setTimeout(resolve, 0);
          }
        });
      }

      const result = await connectWithAdapter(resolvedAdapter, {
        ...config,
        containerElement: containerRef.current,
      });
      if (result.status === 'CONNECTED') {
        setHasJoinedOnce(true);
        setLiveStatusOverride('LIVE');
        if (trackAttendance) {
          const sessionId = makeAttendanceSessionId(target.quizId);
          attendanceSessionIdRef.current = sessionId;
          void recordZoomAttendanceEvent(target.quizId, {
            action: 'JOIN',
            sessionId,
          }).catch(() => {
            // Attendance logging must never disrupt Zoom or quiz flows
          });
        }
      } else if (result.status === 'ERROR' && result.errorMessage) {
        setSignatureError(formatZoomMediaError(result.errorMessage));
      }
    } catch (err) {
      setSignatureError(formatZoomMediaError(err));
    } finally {
      connectInFlightRef.current = false;
      setLoadingSdk(false);
    }
  }, [
    adapter,
    connectWithAdapter,
    effectiveMeetingNumber,
    hasJoinedOnce,
    preferredView,
    state.status,
    target,
    trackAttendance,
  ]);

  const handleConfirmLeave = useCallback(async () => {
    setConfirmLeaveOpen(false);
    reportLeaveIfNeeded();
    await disconnect();
  }, [disconnect, reportLeaveIfNeeded]);

  const isMinimized = state.status === 'MINIMIZED';
  const isConnected = state.status === 'CONNECTED';
  const isConnecting = state.status === 'CONNECTING' || loadingSdk;
  const isDisconnected = state.status === 'DISCONNECTED' || state.status === 'ERROR';
  const isMeetingEnded = effectiveMeetingStatus === 'ENDED' && isDisconnected;
  const isMeetingUnavailable = effectiveMeetingStatus === 'FAILED' && isDisconnected;
  const isMeetingNotConfigured =
    effectiveMeetingStatus === 'NOT_CONFIGURED' && isDisconnected && !effectiveMeetingNumber;
  const isReconnecting = effectiveMeetingStatus === 'RECONNECTING' && !isConnected && !isMinimized;

  const activeViewLabel =
    state.sdkMode === 'MEETING_SDK_CLIENT' || (target.mode === 'MEETING_SDK' && preferredView === 'CLIENT')
      ? 'Mobile Client View'
      : state.sdkMode === 'MEETING_SDK_COMPONENT' || target.mode === 'MEETING_SDK'
        ? 'Desktop Component View'
        : state.sdkMode === 'VIDEO_SDK'
          ? 'Video SDK'
          : null;

  const statusText = isMinimized
    ? getZoomMinimizedLabel(state)
    : isConnected
      ? state.audioConnected
        ? 'Zoom audio & video connected'
        : 'Zoom video connected'
      : isConnecting
        ? 'Connecting to Zoom...'
        : isReconnecting
          ? 'Reconnecting Zoom session...'
          : isMeetingEnded
            ? 'Zoom meeting has ended'
            : isMeetingUnavailable
              ? 'Zoom unavailable — quiz continues normally'
                  : isMeetingNotConfigured
                    ? 'Zoom meeting link not configured yet'
                    : effectiveMeetingStatus === 'LIVE'
                      ? 'Zoom live stream is active — ready to join'
                      : hasJoinedOnce
                        ? 'Left Zoom — quiz continues normally'
                        : 'Zoom ready to connect';

  const isUsingClientView =
    state.sdkMode === 'MEETING_SDK_CLIENT' ||
    (state.sdkMode === 'UNCONFIGURED' &&
      target.mode === 'MEETING_SDK' &&
      preferredView === 'CLIENT');
  const showComponentContainer = (isConnecting || isConnected) && !isUsingClientView;

  const videoBoxClasses = embeddedInQuizRoom
    ? 'w-full max-w-[460px] sm:max-w-[520px] mx-auto aspect-video bg-[#0C1317] flex items-center justify-center overflow-hidden'
    : 'w-full max-w-4xl mx-auto aspect-video bg-[#0C1317] flex items-center justify-center overflow-hidden';

  const displayError =
    signatureError || (state.errorMessage ? formatZoomMediaError(state.errorMessage) : null);

  return (
    <section
      aria-label="Live Zoom Audio and Video Panel"
      className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/35 bg-white dark:bg-[#172329] shadow-sm overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#111B20]/12 dark:border-[#75838A]/25 bg-[#EAECE4] dark:bg-[#0C1317] px-3 py-2">
        <div className="flex items-center gap-2 min-w-0">
          {isMinimized ? (
            <VideoOff
              className="h-4 w-4 shrink-0 text-[#0F766E] dark:text-[#66D6CB]"
              aria-hidden="true"
            />
          ) : (
            <Video
              className="h-4 w-4 shrink-0 text-[#0F766E] dark:text-[#66D6CB]"
              aria-hidden="true"
            />
          )}
          <div className="min-w-0">
            <span className="block truncate text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE]">
              {statusText}
            </span>
            {activeViewLabel && (isConnecting || isConnected || isMinimized) && (
              <span className="block text-[10px] font-medium text-[#5A6870] dark:text-[#93A0A6]">
                {activeViewLabel}
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {isDisconnected && !target.initialHostAuth && !adapter && (
            <button
              type="button"
              disabled={refreshingStatus || isConnecting}
              onClick={() => void fetchZoomStatus()}
              aria-label="Refresh Zoom status"
              className="inline-flex min-h-[32px] items-center gap-1 rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-white dark:bg-[#172329] px-2 text-xs font-medium text-[#111B20] dark:text-[#E8E8DE] hover:border-[#0F766E] disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${refreshingStatus ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span className="hidden sm:inline">Refresh</span>
            </button>
          )}

          {(isConnected || isMinimized) && (
            <button
              type="button"
              onClick={() => void toggleMic()}
              aria-label={state.micMuted ? 'Unmute microphone' : 'Mute microphone'}
              className="inline-flex min-h-[32px] items-center gap-1 rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-white dark:bg-[#172329] px-2 text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE] hover:border-[#0F766E] dark:hover:border-[#66D6CB]"
            >
              {state.micMuted ? (
                <>
                  <MicOff className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Unmute</span>
                </>
              ) : (
                <>
                  <Mic className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Mute</span>
                </>
              )}
            </button>
          )}

          {isConnected && (
            <button
              type="button"
              onClick={() => void minimize()}
              aria-label="Minimize Zoom video and keep audio connected"
              className="inline-flex min-h-[32px] items-center gap-1 rounded-sm border border-[#0F766E]/40 dark:border-[#66D6CB]/45 bg-[#0F766E]/10 dark:bg-[#66D6CB]/15 px-2.5 text-xs font-semibold text-[#0F766E] dark:text-[#66D6CB] hover:brightness-95"
            >
              <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Minimize</span>
            </button>
          )}

          {isMinimized && (
            <button
              type="button"
              onClick={() => void restore()}
              aria-label="Restore Zoom video"
              className="inline-flex min-h-[32px] items-center gap-1 rounded-sm bg-[#B9D96B] px-2.5 text-xs font-semibold text-[#111B20] hover:brightness-105"
            >
              <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Restore Video</span>
            </button>
          )}

          {(isConnected || isMinimized) && (
            <button
              type="button"
              onClick={() => setConfirmLeaveOpen(true)}
              aria-label="Leave Zoom meeting without exiting quiz"
              className="inline-flex min-h-[32px] items-center gap-1 rounded-sm border border-rose-500/45 bg-rose-50 dark:bg-rose-950/35 px-2.5 text-xs font-semibold text-rose-800 dark:text-rose-200 hover:bg-rose-100"
            >
              <PhoneOff className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Leave Zoom</span>
            </button>
          )}

          {isDisconnected &&
            !isMeetingEnded &&
            !isMeetingNotConfigured &&
            (adapter || target.mode === 'MEETING_SDK') && (
              <button
                type="button"
                disabled={isConnecting}
                onClick={() => void handleConnect()}
                className="inline-flex min-h-[32px] items-center gap-1 rounded-sm bg-[#B9D96B] px-3 text-xs font-semibold text-[#111B20] hover:brightness-105 disabled:opacity-50"
              >
                {hasJoinedOnce || state.status === 'ERROR' ? (
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Video className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {isConnecting
                    ? 'Connecting...'
                    : hasJoinedOnce || state.status === 'ERROR'
                      ? 'Rejoin Zoom'
                      : connectLabel}
                </span>
              </button>
            )}
        </div>
      </div>

      {/* Leave Zoom Confirmation (explicitly distinct from Exit Quiz) */}
      {confirmLeaveOpen && (
        <div
          role="dialog"
          aria-modal="false"
          aria-label="Confirm Leave Zoom"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-rose-500/35 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-900 dark:text-rose-100"
        >
          <span>
            Leave Zoom video and audio? You will <strong>stay inside the quiz room</strong> and your
            timer, question, and answers continue normally.
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setConfirmLeaveOpen(false)}
              className="min-h-[30px] rounded-sm border border-[#111B20]/20 bg-white dark:bg-[#111B20] px-2.5 text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE]"
            >
              Stay in Zoom
            </button>
            <button
              type="button"
              onClick={() => void handleConfirmLeave()}
              className="min-h-[30px] rounded-sm bg-rose-700 px-3 text-xs font-semibold text-white hover:bg-rose-800"
            >
              Confirm Leave Zoom
            </button>
          </div>
        </div>
      )}

      {/* Video render target stays visible/sized while connecting/connected so Zoom Component View can measure layout; collapsed when minimized or disconnected */}
      <div
        ref={containerRef}
        className={showComponentContainer ? videoBoxClasses : 'hidden'}
      />

      {hostAuthWarning && (
        <p
          role="alert"
          className="border-t border-amber-500/40 bg-amber-50 dark:bg-amber-950/35 px-3 py-2 text-xs text-amber-900 dark:text-amber-200"
        >
          <strong>Host authorization not verified:</strong> {hostAuthWarning}
        </p>
      )}

      {isConnected && state.sdkMode === 'MEETING_SDK_CLIENT' && (
        <p className="border-t border-[#111B20]/10 dark:border-[#75838A]/25 bg-[#F4F5EF] dark:bg-[#111B20] px-3 py-2 text-[11px] text-[#3E4D54] dark:text-[#A6B1B6]">
          Connected via Zoom Client View for mobile browsers. Use Minimize to hide the video overlay
          while keeping meeting audio active.
        </p>
      )}

      {isDisconnected && !isMeetingEnded && effectiveInstructions && (
        <p className="border-t border-[#111B20]/10 dark:border-[#75838A]/25 bg-[#F4F5EF] dark:bg-[#111B20] px-3 py-1.5 text-[11px] text-[#3E4D54] dark:text-[#A6B1B6]">
          {effectiveInstructions}
        </p>
      )}

      {isMeetingEnded && (
        <p className="border-t border-[#111B20]/10 dark:border-[#75838A]/25 bg-[#F4F5EF] dark:bg-[#111B20] px-3 py-2 text-xs text-[#5A6870] dark:text-[#93A0A6]">
          This Zoom session has ended. Any live quiz progress and responses remain unaffected.
        </p>
      )}

      {state.limitationNotice && (isConnected || isMinimized) && (
        <p className="border-t border-[#111B20]/10 dark:border-[#75838A]/25 bg-[#F4F5EF] dark:bg-[#111B20] px-3 py-1.5 text-[11px] leading-snug text-[#5A6870] dark:text-[#93A0A6]">
          {state.limitationNotice}
        </p>
      )}

      {displayError && (
        <p
          role="alert"
          className="border-t border-rose-500/35 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-800 dark:text-rose-200"
        >
          {displayError}
        </p>
      )}
    </section>
  );
});

