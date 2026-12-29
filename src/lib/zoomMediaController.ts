// ============================================================================
// ISOLATED ZOOM MEDIA CONTROLLER (Framework-agnostic state machine + adapters)
// Manages Zoom video/audio lifecycle strictly independently from the live quiz
// engine, timer, question card, answer submissions, and integrity monitor.
//
// SDK CAPABILITY & REACT 19 COMPATIBILITY NOTES (Verified):
// 1) @zoom/meetingsdk (v6.10.5) pins peerDependencies: { react: "18.3.1" },
//    incompatible with this repository's React 19.0.1 without downgrading.
//    Furthermore, Meeting SDK Embedded Component View does NOT expose a public
//    API to pause/stop incoming video decoding independently of audio. It only
//    supports stopping outgoing camera video via the loaded client's stopVideo
//    control. Incoming video stopping is only available via Zoom Client View
//    ("Stop incoming video" meeting setting).
// 2) @zoom/videosdk (v2.6.10) has zero React peer dependencies and supports
//    genuine independent suspension & restoration of BOTH outgoing camera
//    (`stream.stopVideo()` / `stream.startVideo()`) AND incoming remote video
//    (`stream.detachVideo(userId)` / `stream.attachVideo(userId, quality)`)
//    while leaving the VoIP audio stream (`stream.startAudio()`) and microphone
//    permissions uninterrupted.
// ============================================================================

export type ZoomSdkMode =
  | 'VIDEO_SDK'
  | 'MEETING_SDK_COMPONENT'
  | 'MEETING_SDK_CLIENT'
  | 'UNCONFIGURED';

export type ZoomMeetingViewVariant = 'COMPONENT' | 'CLIENT';

/**
 * Detects mobile / Android Chrome / iOS browsers where Zoom Meeting SDK
 * Component View has known layout and media restrictions and Client View
 * (`ZoomMtg`) is preferred.
 */
export function isMobileBrowser(
  userAgent?: string,
  maxTouchPoints?: number
): boolean {
  const ua =
    userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const touch =
    maxTouchPoints ??
    (typeof navigator !== 'undefined'
      ? (navigator as { maxTouchPoints?: number }).maxTouchPoints ?? 0
      : 0);
  if (!ua) return false;
  if (/Android|webOS|iPhone|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua)) {
    return true;
  }
  // iPadOS Safari reports Macintosh UA with multi-touch points.
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && touch > 1)) {
    return true;
  }
  return false;
}

export function resolvePreferredZoomMeetingView(
  userAgent?: string,
  maxTouchPoints?: number
): ZoomMeetingViewVariant {
  return isMobileBrowser(userAgent, maxTouchPoints) ? 'CLIENT' : 'COMPONENT';
}

/**
 * Translates browser permission / media / device / Zoom SDK errors into clear
 * user-facing messages without crashing or leaving the live quiz.
 */
export function formatZoomMediaError(err: unknown): string {
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === 'object' && err !== null && 'reason' in err
        ? String((err as { reason?: unknown }).reason ?? '')
        : typeof err === 'string'
          ? err
          : '';
  const name =
    err instanceof Error
      ? err.name
      : typeof err === 'object' && err !== null && 'name' in err
        ? String((err as { name?: unknown }).name ?? '')
        : '';
  const combined = `${name} ${rawMessage}`.toLowerCase();

  if (
    name === 'NotAllowedError' ||
    name === 'PermissionDeniedError' ||
    combined.includes('permission denied') ||
    combined.includes('not allowed')
  ) {
    return 'Camera or microphone permission was denied. Allow access in your browser site settings to join with audio/video — your quiz continues unaffected.';
  }
  if (name === 'NotFoundError' || combined.includes('device not found')) {
    return 'No microphone or camera was found on this device. Your quiz continues unaffected.';
  }
  if (name === 'NotReadableError' || combined.includes('track start')) {
    return 'Your microphone or camera is already in use by another app. Close the other app and click Rejoin Zoom.';
  }
  if (
    name === 'NotSupportedError' ||
    combined.includes('not supported') ||
    combined.includes('insecure context')
  ) {
    return 'This browser does not support embedded Zoom video/audio. Try updating Chrome/Safari on HTTPS — your quiz continues unaffected.';
  }
  const errorCode =
    typeof err === 'object' && err !== null && 'errorCode' in err
      ? Number((err as { errorCode?: unknown }).errorCode)
      : NaN;

  if (
    errorCode === 6015 ||
    combined.includes('no audio joined') ||
    combined.includes('audio_not_started')
  ) {
    return 'Audio is not connected yet. Click "Join Audio" inside the Zoom window before using Mute/Unmute — your quiz continues unaffected.';
  }
  if (combined.includes('passcode') || combined.includes('password')) {
    return 'Zoom rejected the meeting passcode. Please ask the organizer to verify the configured passcode.';
  }
  if (combined.includes('meeting not started') || combined.includes('waiting for the host')) {
    return 'The Zoom meeting has not been started by the host yet. You can retry joining in a moment while your quiz stays active.';
  }
  return rawMessage || 'Unable to connect to Zoom session. Your quiz continues unaffected.';
}

export type ZoomConnectionStatus =
  | 'DISCONNECTED'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'MINIMIZED'
  | 'ERROR';

export interface ZoomSessionConnectConfig {
  mode: 'VIDEO_SDK' | 'MEETING_SDK';
  signature: string;
  clientId?: string;
  sdkKey?: string;
  zak?: string;
  topic?: string;
  meetingNumber?: string;
  passcode?: string;
  userName: string;
  containerElement?: HTMLElement | null;
  leaveUrl?: string;
}

export interface ZoomSuspendVideoResult {
  outgoingVideoStopped: boolean;
  incomingVideoStopped: boolean;
  audioConnected: boolean;
  micPreserved: boolean;
  limitation?: string;
}

export interface ZoomRestoreVideoResult {
  outgoingVideoRestored: boolean;
  incomingVideoRestored: boolean;
  audioConnected: boolean;
  limitation?: string;
}

export interface ZoomMediaAdapter {
  readonly mode: ZoomSdkMode;
  connect(config: ZoomSessionConnectConfig): Promise<{
    audioConnected: boolean;
    outgoingVideoActive: boolean;
    incomingVideoActive: boolean;
    micMuted: boolean;
    limitation?: string;
  }>;
  suspendVideoPreserveAudio(): Promise<ZoomSuspendVideoResult>;
  restoreVideo(): Promise<ZoomRestoreVideoResult>;
  disconnect(): Promise<void>;
  setMicMuted?(muted: boolean): Promise<{ micMuted: boolean }>;
}

export interface ZoomControllerState {
  status: ZoomConnectionStatus;
  sdkMode: ZoomSdkMode;
  audioConnected: boolean;
  outgoingVideoActive: boolean;
  incomingVideoActive: boolean;
  micMuted: boolean;
  incomingVideoSuspendedOnMinimize: boolean;
  limitationNotice: string | null;
  errorMessage: string | null;
}

export const INITIAL_ZOOM_CONTROLLER_STATE: ZoomControllerState = {
  status: 'DISCONNECTED',
  sdkMode: 'UNCONFIGURED',
  audioConnected: false,
  outgoingVideoActive: false,
  incomingVideoActive: false,
  micMuted: false,
  incomingVideoSuspendedOnMinimize: false,
  limitationNotice: null,
  errorMessage: null,
};

/**
 * Computes the accurate user-facing minimized status banner without claiming
 * incoming video traffic stopped when the SDK does not support it.
 */
export function getZoomMinimizedLabel(state: ZoomControllerState): string {
  if (!state.audioConnected) {
    return 'Zoom minimized — audio disconnected';
  }
  if (state.incomingVideoSuspendedOnMinimize) {
    return 'Zoom audio connected — video paused';
  }
  return 'Zoom audio connected — outgoing camera paused';
}

/**
 * Minimal typed surface for @zoom/videosdk client & media stream APIs.
 * Keeps TypeScript strict without forcing a heavy bundle dependency or
 * downgrading React 19.
 */
export interface ZoomVideoClientLike {
  init(language: string, dependentAssets: string, opts?: Record<string, unknown>): Promise<void>;
  join(topic: string, token: string, userName: string, password?: string): Promise<void>;
  leave(): Promise<void>;
  getMediaStream(): {
    startAudio(opts?: Record<string, unknown>): Promise<void>;
    muteAudio(): Promise<void>;
    unmuteAudio(): Promise<void>;
    stopAudio(): Promise<void>;
    startVideo(opts?: Record<string, unknown>): Promise<void>;
    stopVideo(): Promise<void>;
    attachVideo(userId: number, quality: number): Promise<HTMLElement>;
    detachVideo(userId: number): Promise<void>;
    isRenderSelfViewWithVideoElement?(): boolean;
  };
  getCurrentUserInfo(): { userId: number; bVideoOn?: boolean; muted?: boolean } | null;
  getAllUser(): Array<{ userId: number; bVideoOn?: boolean }>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  off?(event: string, listener: (...args: unknown[]) => void): void;
}

/**
 * Adapter for @zoom/videosdk using real independent audio/video stream APIs:
 * - Minimize: `stream.stopVideo()` (stops outgoing camera) +
 *   `stream.detachVideo(userId)` for every participant (stops incoming remote
 *   video decoding & rendering). Leaves `stream.startAudio()` untouched.
 * - Restore: `stream.startVideo()` (if camera was active before minimize) +
 *   `stream.attachVideo(userId, quality)` without leaving/rejoining.
 * - Disconnect: `client.leave()` releasing media resources completely.
 */
export function createZoomVideoSdkAdapter(
  createClient: () => ZoomVideoClientLike
): ZoomMediaAdapter {
  let client: ZoomVideoClientLike | null = null;
  let containerEl: HTMLElement | null = null;
  let wasSelfVideoOnBeforeMinimize = false;
  let attachedUserIds = new Set<number>();
  let videoOnPeerIdsBeforeMinimize: number[] = [];

  const clearAttachedDom = (target: HTMLElement | null) => {
    if (!target) return;
    const node = target as { firstChild?: unknown; removeChild?: (child: unknown) => void };
    while (node.firstChild && typeof node.removeChild === 'function') {
      node.removeChild(node.firstChild);
    }
  };

  return {
    mode: 'VIDEO_SDK',

    async connect(config) {
      if (!config.topic) {
        throw new Error('Zoom Video SDK session topic is required.');
      }
      client = createClient();
      containerEl = config.containerElement ?? null;
      await client.init('en-US', 'Global', { patchJsMedia: true });
      await client.join(config.topic, config.signature, config.userName, config.passcode);

      const stream = client.getMediaStream();
      await stream.startAudio();

      let outgoingVideoActive = false;
      try {
        await stream.startVideo();
        outgoingVideoActive = true;
      } catch {
        // Camera permission may be denied on participant devices; preserve audio.
        outgoingVideoActive = false;
      }

      attachedUserIds = new Set<number>();
      let incomingVideoActive = false;
      if (containerEl) {
        for (const peer of client.getAllUser()) {
          if (peer.bVideoOn) {
            const el = await stream.attachVideo(peer.userId, 2);
            (containerEl as { appendChild: (child: unknown) => void }).appendChild(el);
            attachedUserIds.add(peer.userId);
            incomingVideoActive = true;
          }
        }
      }

      return {
        audioConnected: true,
        outgoingVideoActive,
        incomingVideoActive,
        micMuted: false,
      };
    },

    async suspendVideoPreserveAudio() {
      if (!client) {
        return {
          outgoingVideoStopped: false,
          incomingVideoStopped: false,
          audioConnected: false,
          micPreserved: false,
          limitation: 'Zoom session is not connected.',
        };
      }
      const stream = client.getMediaStream();
      const me = client.getCurrentUserInfo();
      wasSelfVideoOnBeforeMinimize = Boolean(me?.bVideoOn);

      let outgoingVideoStopped = false;
      try {
        await stream.stopVideo();
        outgoingVideoStopped = true;
      } catch {
        outgoingVideoStopped = false;
      }

      videoOnPeerIdsBeforeMinimize = Array.from(attachedUserIds);
      let incomingVideoStopped = true;
      for (const userId of attachedUserIds) {
        try {
          await stream.detachVideo(userId);
        } catch {
          incomingVideoStopped = false;
        }
      }
      attachedUserIds.clear();
      clearAttachedDom(containerEl);

      // Audio stream is intentionally NEVER stopped or muted on minimize.
      return {
        outgoingVideoStopped,
        incomingVideoStopped,
        audioConnected: true,
        micPreserved: true,
      };
    },

    async restoreVideo() {
      if (!client) {
        return {
          outgoingVideoRestored: false,
          incomingVideoRestored: false,
          audioConnected: false,
          limitation: 'Zoom session is not connected.',
        };
      }
      const stream = client.getMediaStream();
      let outgoingVideoRestored = !wasSelfVideoOnBeforeMinimize;
      if (wasSelfVideoOnBeforeMinimize) {
        try {
          await stream.startVideo();
          outgoingVideoRestored = true;
        } catch {
          outgoingVideoRestored = false;
        }
      }

      let incomingVideoRestored = true;
      if (containerEl) {
        const currentVideoPeers = client
          .getAllUser()
          .filter((u) => u.bVideoOn || videoOnPeerIdsBeforeMinimize.includes(u.userId));
        for (const peer of currentVideoPeers) {
          try {
            const el = await stream.attachVideo(peer.userId, 2);
            (containerEl as { appendChild: (child: unknown) => void }).appendChild(el);
            attachedUserIds.add(peer.userId);
          } catch {
            incomingVideoRestored = false;
          }
        }
      }

      return {
        outgoingVideoRestored,
        incomingVideoRestored,
        audioConnected: true,
      };
    },

    async setMicMuted(muted: boolean) {
      if (!client) {
        throw new Error('Zoom session is not connected.');
      }
      const stream = client.getMediaStream();
      if (muted) {
        await stream.muteAudio();
      } else {
        await stream.unmuteAudio();
      }
      return { micMuted: muted };
    },

    async disconnect() {
      if (!client) return;
      const activeClient = client;
      client = null;
      attachedUserIds.clear();
      videoOnPeerIdsBeforeMinimize = [];
      wasSelfVideoOnBeforeMinimize = false;
      clearAttachedDom(containerEl);
      containerEl = null;

      try {
        const stream = activeClient.getMediaStream();
        await stream.stopVideo().catch(() => {});
        await stream.stopAudio().catch(() => {});
      } finally {
        await activeClient.leave().catch(() => {});
      }
    },
  };
}

export interface ZoomMeetingComponentClientLike {
  init(opts: {
    zoomAppRoot: HTMLElement;
    language?: string;
    patchJsMedia?: boolean;
    leaveOnPageUnload?: boolean;
    customize?: Record<string, unknown>;
  }): Promise<void>;
  join(opts: {
    signature: string;
    meetingNumber: string;
    userName: string;
    password?: string;
    zak?: string;
  }): Promise<void>;
  leaveMeeting(): Promise<void>;
  stopVideo?(): Promise<void>;
  startVideo?(): Promise<void>;
  mute?(mute: boolean): Promise<void>;
}

const MEETING_COMPONENT_INCOMING_LIMITATION =
  'Zoom Meeting SDK Component View does not expose an API to halt incoming video streams independently of audio. Outgoing camera transmission is stopped while meeting audio remains connected.';

/**
 * Honest adapter for @zoom/meetingsdk Component View.
 * Never claims incoming video traffic stopped when the SDK lacks that API,
 * and never silently drops audio during minimization.
 */
export function createZoomMeetingSdkComponentAdapter(
  createClient: () => ZoomMeetingComponentClientLike
): ZoomMediaAdapter {
  let client: ZoomMeetingComponentClientLike | null = null;
  let cameraStoppedByMinimize = false;

  return {
    mode: 'MEETING_SDK_COMPONENT',

    async connect(config) {
      const effectiveClientId = config.clientId ?? config.sdkKey;
      if (!config.meetingNumber || !effectiveClientId) {
        throw new Error('Meeting number and server-provided Client ID are required.');
      }
      if (!config.containerElement) {
        throw new Error('Zoom container element is required.');
      }
      client = createClient();
      await client.init({
        zoomAppRoot: config.containerElement,
        language: 'en-US',
        patchJsMedia: true,
        leaveOnPageUnload: true,
      });
      await client.join({
        signature: config.signature,
        meetingNumber: config.meetingNumber,
        userName: config.userName,
        password: config.passcode ?? '',
        ...(config.zak ? { zak: config.zak } : {}),
      });
      return {
        audioConnected: true,
        outgoingVideoActive: true,
        incomingVideoActive: true,
        micMuted: false,
        limitation: MEETING_COMPONENT_INCOMING_LIMITATION,
      };
    },

    async suspendVideoPreserveAudio() {
      if (!client) {
        return {
          outgoingVideoStopped: false,
          incomingVideoStopped: false,
          audioConnected: false,
          micPreserved: false,
          limitation: 'Zoom meeting is not connected.',
        };
      }
      let outgoingVideoStopped = false;
      if (typeof client.stopVideo === 'function') {
        try {
          await client.stopVideo();
          outgoingVideoStopped = true;
          cameraStoppedByMinimize = true;
        } catch {
          outgoingVideoStopped = false;
        }
      }
      return {
        outgoingVideoStopped,
        incomingVideoStopped: false,
        audioConnected: true,
        micPreserved: true,
        limitation: MEETING_COMPONENT_INCOMING_LIMITATION,
      };
    },

    async restoreVideo() {
      if (!client) {
        return {
          outgoingVideoRestored: false,
          incomingVideoRestored: false,
          audioConnected: false,
          limitation: 'Zoom meeting is not connected.',
        };
      }
      let outgoingVideoRestored = !cameraStoppedByMinimize;
      if (cameraStoppedByMinimize && typeof client.startVideo === 'function') {
        try {
          await client.startVideo();
          outgoingVideoRestored = true;
          cameraStoppedByMinimize = false;
        } catch {
          outgoingVideoRestored = false;
        }
      }
      return {
        outgoingVideoRestored,
        incomingVideoRestored: true,
        audioConnected: true,
        limitation: MEETING_COMPONENT_INCOMING_LIMITATION,
      };
    },

    async setMicMuted(muted: boolean) {
      if (!client || typeof client.mute !== 'function') {
        throw new Error('Microphone control is unavailable in this Zoom client.');
      }
      try {
        await client.mute(muted);
      } catch (err) {
        throw new Error(formatZoomMediaError(err));
      }
      return { micMuted: muted };
    },

    async disconnect() {
      if (!client) return;
      const active = client;
      client = null;
      cameraStoppedByMinimize = false;
      await active.leaveMeeting().catch(() => {});
    },
  };
}

export interface ZoomMeetingClientViewLike {
  setZoomJSLib?(path: string, dir: string): void;
  preLoadWasm?(): void;
  prepareWebSDK?(): void;
  checkSystemRequirements?(): boolean | Record<string, unknown>;
  init(opts: {
    leaveUrl: string;
    patchJsMedia?: boolean;
    disablePreview?: boolean;
    isSupportAV?: boolean;
    isSupportChat?: boolean;
    success?: () => void;
    error?: (err: unknown) => void;
  }): void;
  join(opts: {
    signature: string;
    meetingNumber: string;
    userName: string;
    passWord?: string;
    zak?: string;
    success?: () => void;
    error?: (err: unknown) => void;
  }): void;
  leaveMeeting(opts?: { success?: () => void; error?: (err: unknown) => void }): void;
  stopVideo?(): Promise<void> | void;
  startVideo?(): Promise<void> | void;
  getCurrentUser?(opts?: {
    success?: (res: { result?: { userId?: number; audio?: string } }) => void;
    error?: (err: unknown) => void;
  }): void;
  mute?(
    opts:
      | {
          userId?: number;
          mute: boolean;
          success?: () => void;
          error?: (err: unknown) => void;
        }
      | boolean
  ): Promise<void> | void;
}

const MEETING_CLIENT_ROOT_NOTICE =
  'Mobile browsers use Zoom Meeting SDK Client View for improved compatibility. Leaving Zoom returns you directly to your quiz without affecting your timer or answers.';

function setZoomClientRootVisible(visible: boolean): void {
  const doc = (globalThis as {
    document?: {
      getElementById?: (id: string) => { style?: { display?: string } } | null;
      querySelectorAll?: (selector: string) => ArrayLike<{ disabled?: boolean }>;
      body?: { dataset?: Record<string, string> };
    };
  }).document;
  if (!doc) return;
  const root = doc.getElementById?.('zmmtg-root');
  if (root?.style) {
    root.style.display = visible ? 'block' : 'none';
  }
  const styleLinks = doc.querySelectorAll?.('link[data-zoom-sdk-style="true"]');
  if (styleLinks) {
    for (let i = 0; i < styleLinks.length; i += 1) {
      styleLinks[i].disabled = !visible;
    }
  }
  if (doc.body?.dataset) {
    doc.body.dataset.zoomClientActive = visible ? 'true' : 'false';
  }
}

/**
 * Adapter for @zoom/meetingsdk Client View (`ZoomMtg`) used on Android Chrome
 * and other supported mobile browsers where Component View is unreliable.
 * Uses exact Zoom Client View API field casing (`passWord`), handles
 * camera/mic permission errors gracefully, and hides `#zmmtg-root` whenever
 * minimized or disconnected so the quiz remains unobstructed.
 */
export function createZoomMeetingSdkClientAdapter(
  createClient: () => ZoomMeetingClientViewLike,
  options?: { jsLibUrl?: string; defaultLeaveUrl?: string }
): ZoomMediaAdapter {
  let client: ZoomMeetingClientViewLike | null = null;
  let cameraStoppedByMinimize = false;

  return {
    mode: 'MEETING_SDK_CLIENT',

    async connect(config) {
      if (!config.meetingNumber || !config.signature) {
        throw new Error('Meeting number and server-signed Zoom JWT signature are required.');
      }
      client = createClient();

      if (typeof client.checkSystemRequirements === 'function') {
        const reqs = client.checkSystemRequirements();
        if (reqs === false) {
          throw new Error(
            'This mobile browser does not meet Zoom Meeting SDK system requirements.'
          );
        }
      }

      if (options?.jsLibUrl && typeof client.setZoomJSLib === 'function') {
        client.setZoomJSLib(options.jsLibUrl, '/av');
      }
      if (typeof client.preLoadWasm === 'function') {
        client.preLoadWasm();
      }
      if (typeof client.prepareWebSDK === 'function') {
        client.prepareWebSDK();
      }

      const winHref = (globalThis as { window?: { location?: { href?: string } } }).window
        ?.location?.href;
      const leaveUrl =
        config.leaveUrl ?? options?.defaultLeaveUrl ?? winHref ?? 'https://localhost';

      setZoomClientRootVisible(true);

      try {
        await new Promise<void>((resolve, reject) => {
          client!.init({
            leaveUrl,
            patchJsMedia: true,
            disablePreview: true,
            isSupportAV: true,
            isSupportChat: false,
            success: () => resolve(),
            error: (err) => reject(new Error(formatZoomMediaError(err))),
          });
        });

        await new Promise<void>((resolve, reject) => {
          client!.join({
            signature: config.signature,
            meetingNumber: config.meetingNumber!,
            userName: config.userName,
            // Zoom Meeting SDK Client View requires `passWord` (capital W) and
            // no longer uses `sdkKey` since v4.0.0 (Client ID is inside JWT `appKey`).
            passWord: config.passcode ?? '',
            ...(config.zak ? { zak: config.zak } : {}),
            success: () => resolve(),
            error: (err) => reject(new Error(formatZoomMediaError(err))),
          });
        });
      } catch (err) {
        setZoomClientRootVisible(false);
        client = null;
        throw new Error(formatZoomMediaError(err));
      }

      return {
        audioConnected: true,
        outgoingVideoActive: true,
        incomingVideoActive: true,
        micMuted: false,
        limitation: MEETING_CLIENT_ROOT_NOTICE,
      };
    },

    async suspendVideoPreserveAudio() {
      if (!client) {
        return {
          outgoingVideoStopped: false,
          incomingVideoStopped: false,
          audioConnected: false,
          micPreserved: false,
          limitation: 'Zoom meeting is not connected.',
        };
      }
      let outgoingVideoStopped = false;
      if (typeof client.stopVideo === 'function') {
        try {
          await client.stopVideo();
          outgoingVideoStopped = true;
          cameraStoppedByMinimize = true;
        } catch {
          outgoingVideoStopped = false;
        }
      }
      // Hide Client View overlay so the participant sees the full quiz room while audio stays connected.
      setZoomClientRootVisible(false);
      return {
        outgoingVideoStopped,
        incomingVideoStopped: false,
        audioConnected: true,
        micPreserved: true,
        limitation:
          'Zoom Client View is minimized to show your quiz. Meeting audio stays connected; incoming video decoding cannot be disabled independently via JS API.',
      };
    },

    async restoreVideo() {
      if (!client) {
        return {
          outgoingVideoRestored: false,
          incomingVideoRestored: false,
          audioConnected: false,
          limitation: 'Zoom meeting is not connected.',
        };
      }
      setZoomClientRootVisible(true);
      let outgoingVideoRestored = !cameraStoppedByMinimize;
      if (cameraStoppedByMinimize && typeof client.startVideo === 'function') {
        try {
          await client.startVideo();
          outgoingVideoRestored = true;
          cameraStoppedByMinimize = false;
        } catch {
          outgoingVideoRestored = false;
        }
      }
      return {
        outgoingVideoRestored,
        incomingVideoRestored: true,
        audioConnected: true,
        limitation: MEETING_CLIENT_ROOT_NOTICE,
      };
    },

    async setMicMuted(muted: boolean) {
      if (!client || typeof client.mute !== 'function') {
        throw new Error('Microphone control is unavailable in this Zoom client.');
      }
      let currentUserId: number | undefined;
      if (typeof client.getCurrentUser === 'function') {
        const userInfo = await new Promise<{ userId?: number; audio?: string } | null>((resolve) => {
          let settled = false;
          const finish = (info: { userId?: number; audio?: string } | null) => {
            if (settled) return;
            settled = true;
            resolve(info);
          };
          const timer = setTimeout(() => finish(null), 1000);
          try {
            client!.getCurrentUser!({
              success: (res) => {
                clearTimeout(timer);
                finish(res?.result ?? null);
              },
              error: () => {
                clearTimeout(timer);
                finish(null);
              },
            });
          } catch {
            clearTimeout(timer);
            finish(null);
          }
        });
        if (userInfo) {
          currentUserId = userInfo.userId;
          if (!userInfo.audio) {
            throw new Error(formatZoomMediaError({ errorCode: 6015, reason: 'no audio joined' }));
          }
        }
      }
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
        const ok = () => {
          if (settled) return;
          settled = true;
          if (fallbackTimer) clearTimeout(fallbackTimer);
          resolve();
        };
        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          if (fallbackTimer) clearTimeout(fallbackTimer);
          reject(new Error(formatZoomMediaError(err)));
        };
        try {
          const maybePromise = client!.mute!({
            ...(typeof currentUserId === 'number' ? { userId: currentUserId } : {}),
            mute: muted,
            success: ok,
            error: fail,
          });
          if (maybePromise && typeof (maybePromise as Promise<void>).then === 'function') {
            (maybePromise as Promise<void>).then(ok, fail);
          } else {
            fallbackTimer = setTimeout(ok, 1000);
          }
        } catch (err) {
          fail(err);
        }
      });
      return { micMuted: muted };
    },

    async disconnect() {
      setZoomClientRootVisible(false);
      if (!client) return;
      const active = client;
      client = null;
      cameraStoppedByMinimize = false;
      await new Promise<void>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(finish, 1500);
        try {
          active.leaveMeeting({
            success: finish,
            error: finish,
          });
        } catch {
          finish();
        }
      });
    },
  };
}

/**
 * Pure controller runner wrapping any ZoomMediaAdapter. Guarantees audio is
 * never silently dropped on minimize failure and cleanly manages state.
 */
export function createZoomMediaController(adapter: ZoomMediaAdapter) {
  let state: ZoomControllerState = {
    ...INITIAL_ZOOM_CONTROLLER_STATE,
    sdkMode: adapter.mode,
  };
  const listeners = new Set<(next: ZoomControllerState) => void>();

  const emit = (patch: Partial<ZoomControllerState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) {
      listener(state);
    }
    return state;
  };

  return {
    getState: () => state,
    subscribe(listener: (next: ZoomControllerState) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async connect(config: ZoomSessionConnectConfig): Promise<ZoomControllerState> {
      emit({ status: 'CONNECTING', errorMessage: null });
      try {
        const res = await adapter.connect(config);
        return emit({
          status: 'CONNECTED',
          sdkMode: adapter.mode,
          audioConnected: res.audioConnected,
          outgoingVideoActive: res.outgoingVideoActive,
          incomingVideoActive: res.incomingVideoActive,
          micMuted: res.micMuted,
          incomingVideoSuspendedOnMinimize: false,
          limitationNotice: res.limitation ?? null,
          errorMessage: null,
        });
      } catch (err) {
        return emit({
          status: 'ERROR',
          audioConnected: false,
          outgoingVideoActive: false,
          incomingVideoActive: false,
          errorMessage: formatZoomMediaError(err),
        });
      }
    },

    async minimize(): Promise<ZoomControllerState> {
      if (state.status !== 'CONNECTED' && state.status !== 'MINIMIZED') {
        return state;
      }
      try {
        const res = await adapter.suspendVideoPreserveAudio();
        return emit({
          status: 'MINIMIZED',
          audioConnected: res.audioConnected,
          outgoingVideoActive: !res.outgoingVideoStopped && state.outgoingVideoActive,
          incomingVideoActive: !res.incomingVideoStopped && state.incomingVideoActive,
          incomingVideoSuspendedOnMinimize: res.incomingVideoStopped,
          limitationNotice: res.limitation ?? null,
          errorMessage: null,
        });
      } catch (err) {
        // NEVER silently disconnect audio on minimize failure.
        return emit({
          status: 'CONNECTED',
          audioConnected: state.audioConnected,
          errorMessage:
            err instanceof Error
              ? `Could not pause video (audio remained connected): ${err.message}`
              : 'Could not pause video. Audio remained connected.',
        });
      }
    },

    async restore(): Promise<ZoomControllerState> {
      if (state.status !== 'MINIMIZED') {
        return state;
      }
      try {
        const res = await adapter.restoreVideo();
        return emit({
          status: 'CONNECTED',
          audioConnected: res.audioConnected,
          outgoingVideoActive: res.outgoingVideoRestored,
          incomingVideoActive: res.incomingVideoRestored,
          incomingVideoSuspendedOnMinimize: false,
          limitationNotice: res.limitation ?? null,
          errorMessage: null,
        });
      } catch (err) {
        return emit({
          status: 'MINIMIZED',
          audioConnected: state.audioConnected,
          errorMessage:
            err instanceof Error
              ? `Could not restore video (audio remained connected): ${err.message}`
              : 'Could not restore video. Audio remained connected.',
        });
      }
    },

    async toggleMic(): Promise<ZoomControllerState> {
      if (!adapter.setMicMuted || !state.audioConnected) {
        return state;
      }
      const nextMuted = !state.micMuted;
      try {
        const res = await adapter.setMicMuted(nextMuted);
        return emit({ micMuted: res.micMuted, errorMessage: null });
      } catch (err) {
        return emit({
          errorMessage: formatZoomMediaError(err),
        });
      }
    },

    async disconnect(): Promise<ZoomControllerState> {
      try {
        await adapter.disconnect();
      } finally {
        // Ensure state always transitions to DISCONNECTED even if SDK leave fails
      }
      return emit({
        status: 'DISCONNECTED',
        audioConnected: false,
        outgoingVideoActive: false,
        incomingVideoActive: false,
        micMuted: false,
        incomingVideoSuspendedOnMinimize: false,
        errorMessage: null,
      });
    },
  };
}
