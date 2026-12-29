import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  PhoneOff,
  Video,
  VideoOff,
} from 'lucide-react';
import type { ZoomMeetingLifecycleStatus } from '../../../shared/types';
import {
  getZoomMinimizedLabel,
  type ZoomMediaAdapter,
  type ZoomSessionConnectConfig,
} from '../../lib/zoomMediaController';
import { loadZoomMeetingSdkAdapter } from '../../lib/zoomMeetingSdkLoader';
import { useZoomMediaController } from '../../hooks/useZoomMediaController';
import {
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
  initialHostAuth?: {
    signature: string;
    clientId: string;
    meetingNumber: string;
    password?: string;
    zak?: string;
  } | null;
}

export interface LiveQuizZoomPanelProps {
  adapter?: ZoomMediaAdapter | null;
  target: LiveZoomSessionTarget;
  connectLabel?: string;
  meetingStatus?: ZoomMeetingLifecycleStatus;
  trackAttendance?: boolean;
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
 * - Loads Meeting SDK lazily on demand ONLY when the user joins/reconnects.
 * - Uses synchronous adapter binding so the very first click connects cleanly.
 * - Clearly distinguishes Minimize (stop video, preserve audio when supported),
 *   Restore, Disconnect (leave meeting & release media), and Reconnect Zoom.
 * - Emits minimal-write JOIN / LEAVE attendance transitions when enabled.
 * - Completely isolated from quiz timer, active question, submissions,
 *   leaderboard, and integrity monitoring.
 */
export const LiveQuizZoomPanel = React.memo(function LiveQuizZoomPanel({
  adapter = null,
  target,
  connectLabel = 'Join Zoom',
  meetingStatus,
  trackAttendance = false,
}: LiveQuizZoomPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const loadedAdapterRef = useRef<ZoomMediaAdapter | null>(null);
  const attendanceSessionIdRef = useRef<string | null>(null);
  const connectInFlightRef = useRef(false);
  const [loadingSdk, setLoadingSdk] = useState(false);
  const [signatureError, setSignatureError] = useState<string | null>(null);

  const { state, connectWithAdapter, minimize, restore, disconnect, toggleMic } =
    useZoomMediaController(adapter);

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
    setLoadingSdk(true);
    try {
      let resolvedAdapter = adapter ?? loadedAdapterRef.current;
      if (!resolvedAdapter && target.mode === 'MEETING_SDK') {
        resolvedAdapter = await loadZoomMeetingSdkAdapter();
        loadedAdapterRef.current = resolvedAdapter;
      }
      if (!resolvedAdapter) {
        setSignatureError('Zoom SDK client is not configured in this build.');
        return;
      }

      let config: ZoomSessionConnectConfig;
      if (target.initialHostAuth && target.mode === 'MEETING_SDK') {
        config = {
          mode: 'MEETING_SDK',
          signature: target.initialHostAuth.signature,
          clientId: target.initialHostAuth.clientId,
          meetingNumber: target.initialHostAuth.meetingNumber,
          passcode: target.initialHostAuth.password ?? target.passcode,
          zak: target.initialHostAuth.zak,
          userName: target.userName,
          containerElement: containerRef.current,
        };
      } else {
        const sig = await requestZoomSessionSignature({
          quizId: target.quizId,
          mode: target.mode,
          topic: target.topic,
          meetingNumber: target.meetingNumber,
        });

        config = {
          mode: sig.mode,
          signature: sig.signature,
          clientId: sig.clientId,
          topic: target.topic,
          meetingNumber: sig.meetingNumber ?? target.meetingNumber,
          passcode: sig.password ?? target.passcode,
          userName: target.userName,
          containerElement: containerRef.current,
        };
      }

      const result = await connectWithAdapter(resolvedAdapter, config);
      if (result.status === 'CONNECTED' && trackAttendance) {
        const sessionId = makeAttendanceSessionId(target.quizId);
        attendanceSessionIdRef.current = sessionId;
        void recordZoomAttendanceEvent(target.quizId, {
          action: 'JOIN',
          sessionId,
        }).catch(() => {
          // Attendance logging must never disrupt Zoom or quiz flows
        });
      }
    } catch (err) {
      setSignatureError(
        err instanceof Error
          ? err.message
          : 'Unable to authorize or connect to Zoom. Your quiz continues unaffected.'
      );
    } finally {
      connectInFlightRef.current = false;
      setLoadingSdk(false);
    }
  }, [adapter, connectWithAdapter, target, trackAttendance]);

  const handleDisconnect = useCallback(async () => {
    reportLeaveIfNeeded();
    await disconnect();
  }, [disconnect, reportLeaveIfNeeded]);

  const isMinimized = state.status === 'MINIMIZED';
  const isConnected = state.status === 'CONNECTED';
  const isConnecting = state.status === 'CONNECTING' || loadingSdk;
  const isDisconnected = state.status === 'DISCONNECTED' || state.status === 'ERROR';
  const isMeetingEnded = meetingStatus === 'ENDED' && isDisconnected;

  return (
    <section
      aria-label="Live Zoom Audio and Video Panel"
      className="rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/35 bg-white dark:bg-[#172329] shadow-sm overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#111B20]/12 dark:border-[#75838A]/25 bg-[#EAECE4] dark:bg-[#0C1317] px-3.5 py-2.5">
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
          <span className="truncate text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE]">
            {isMinimized
              ? getZoomMinimizedLabel(state)
              : isConnected
                ? state.audioConnected
                  ? 'Zoom audio & video connected'
                  : 'Zoom video connected'
                : isConnecting
                  ? 'Connecting to Zoom...'
                  : isMeetingEnded
                    ? 'Zoom meeting has ended'
                    : meetingStatus === 'LIVE'
                      ? 'Zoom webinar is live — ready to join'
                      : 'Zoom session disconnected'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(isConnected || isMinimized) && (
            <button
              type="button"
              onClick={() => void toggleMic()}
              aria-label={state.micMuted ? 'Unmute microphone' : 'Mute microphone'}
              className="inline-flex min-h-[34px] items-center gap-1 rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-white dark:bg-[#172329] px-2.5 text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE] hover:border-[#0F766E] dark:hover:border-[#66D6CB]"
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
              className="inline-flex min-h-[34px] items-center gap-1 rounded-sm border border-[#0F766E]/40 dark:border-[#66D6CB]/45 bg-[#0F766E]/10 dark:bg-[#66D6CB]/15 px-2.5 text-xs font-semibold text-[#0F766E] dark:text-[#66D6CB] hover:brightness-95"
            >
              <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Minimize</span>
            </button>
          )}

          {isMinimized && (
            <button
              type="button"
              onClick={() => void restore()}
              className="inline-flex min-h-[34px] items-center gap-1 rounded-sm bg-[#B9D96B] px-2.5 text-xs font-semibold text-[#111B20] hover:brightness-105"
            >
              <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Restore</span>
            </button>
          )}

          {(isConnected || isMinimized) && (
            <button
              type="button"
              onClick={() => void handleDisconnect()}
              className="inline-flex min-h-[34px] items-center gap-1 rounded-sm border border-rose-500/45 bg-rose-50 dark:bg-rose-950/35 px-2.5 text-xs font-semibold text-rose-800 dark:text-rose-200 hover:bg-rose-100"
            >
              <PhoneOff className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Disconnect</span>
            </button>
          )}

          {isDisconnected && !isMeetingEnded && (adapter || target.mode === 'MEETING_SDK') && (
            <button
              type="button"
              disabled={isConnecting}
              onClick={() => void handleConnect()}
              className="inline-flex min-h-[34px] items-center gap-1 rounded-sm bg-[#B9D96B] px-3 text-xs font-semibold text-[#111B20] hover:brightness-105 disabled:opacity-50"
            >
              <Video className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{isConnecting ? 'Loading...' : state.status === 'ERROR' ? 'Reconnect Zoom' : connectLabel}</span>
            </button>
          )}
        </div>
      </div>

      {/* Video render target stays hidden/detached when minimized */}
      <div
        ref={containerRef}
        className={
          isConnected
            ? 'w-full min-h-[160px] max-h-[320px] bg-[#0C1317] flex items-center justify-center overflow-hidden'
            : 'hidden'
        }
      />

      {isMeetingEnded && (
        <p className="border-t border-[#111B20]/10 dark:border-[#75838A]/25 bg-[#F4F5EF] dark:bg-[#111B20] px-3.5 py-2 text-xs text-[#5A6870] dark:text-[#93A0A6]">
          This Zoom session has ended. Any live quiz progress and responses remain unaffected.
        </p>
      )}

      {state.limitationNotice && (isConnected || isMinimized) && (
        <p className="border-t border-[#111B20]/10 dark:border-[#75838A]/25 bg-[#F4F5EF] dark:bg-[#111B20] px-3.5 py-2 text-[11px] leading-snug text-[#5A6870] dark:text-[#93A0A6]">
          {state.limitationNotice}
        </p>
      )}

      {(signatureError || state.errorMessage) && (
        <p
          role="alert"
          className="border-t border-rose-500/35 bg-rose-50 dark:bg-rose-950/40 px-3.5 py-2 text-xs text-rose-800 dark:text-rose-200"
        >
          {signatureError || state.errorMessage}
        </p>
      )}
    </section>
  );
});
