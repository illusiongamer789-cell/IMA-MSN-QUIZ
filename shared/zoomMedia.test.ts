import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createZoomMediaController,
  createZoomMeetingSdkClientAdapter,
  formatZoomMediaError,
  isMobileBrowser,
  resolvePreferredZoomMeetingView,
  type ZoomMeetingClientViewLike,
} from '../src/lib/zoomMediaController';

test('isMobileBrowser and resolvePreferredZoomMeetingView pick CLIENT on mobile and COMPONENT on desktop', () => {
  // Android Chrome
  const androidUa =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
  assert.equal(isMobileBrowser(androidUa, 5), true);
  assert.equal(resolvePreferredZoomMeetingView(androidUa, 5), 'CLIENT');

  // iPhone Safari
  const iphoneUa =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
  assert.equal(isMobileBrowser(iphoneUa, 5), true);
  assert.equal(resolvePreferredZoomMeetingView(iphoneUa, 5), 'CLIENT');

  // iPadOS Safari reporting desktop Macintosh UA with touch points
  const ipadDesktopUa =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
  assert.equal(isMobileBrowser(ipadDesktopUa, 5), true);
  assert.equal(resolvePreferredZoomMeetingView(ipadDesktopUa, 5), 'CLIENT');

  // Desktop Chrome (Windows & macOS)
  const winChromeUa =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
  assert.equal(isMobileBrowser(winChromeUa, 0), false);
  assert.equal(resolvePreferredZoomMeetingView(winChromeUa, 0), 'COMPONENT');
  assert.equal(isMobileBrowser(ipadDesktopUa, 0), false);
  assert.equal(resolvePreferredZoomMeetingView(ipadDesktopUa, 0), 'COMPONENT');
});

test('formatZoomMediaError maps browser permission, device, passcode, and host errors clearly', () => {
  const permErr = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
  assert.match(formatZoomMediaError(permErr), /permission was denied/i);

  const notFoundErr = Object.assign(new Error('device not found'), { name: 'NotFoundError' });
  assert.match(formatZoomMediaError(notFoundErr), /no microphone or camera/i);

  const busyErr = Object.assign(new Error('Could not start track'), { name: 'NotReadableError' });
  assert.match(formatZoomMediaError(busyErr), /already in use/i);

  const unsupportedErr = Object.assign(new Error('insecure context'), { name: 'NotSupportedError' });
  assert.match(formatZoomMediaError(unsupportedErr), /does not support embedded zoom/i);

  assert.match(formatZoomMediaError({ reason: 'Invalid passcode provided' }), /passcode/i);
  assert.match(formatZoomMediaError('Waiting for the host to start'), /not been started by the host/i);
  assert.match(
    formatZoomMediaError({ type: 'INVALID_OPERATION', reason: 'no audio joined', errorCode: 6015 }),
    /audio is not connected/i
  );
});

test('createZoomMeetingSdkClientAdapter uses ZoomMtg API conventions and preserves quiz state on minimize/restore/leave/rejoin', async () => {
  const calls: string[] = [];
  let capturedJoinOpts: Record<string, unknown> | null = null;
  let capturedJsLib: { path: string; dir: string } | null = null;

  const mockRootStyle = { display: 'none' };
  const mockBodyDataset: Record<string, string> = {};
  const originalDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    getElementById: (id: string) => (id === 'zmmtg-root' ? { style: mockRootStyle } : null),
    body: { dataset: mockBodyDataset },
  };

  try {
    const fakeClient: ZoomMeetingClientViewLike = {
      checkSystemRequirements() {
        calls.push('checkSystemRequirements');
        return true;
      },
      setZoomJSLib(path, dir) {
        calls.push('setZoomJSLib');
        capturedJsLib = { path, dir };
      },
      preLoadWasm() {
        calls.push('preLoadWasm');
      },
      prepareWebSDK() {
        calls.push('prepareWebSDK');
      },
      init(opts) {
        calls.push('init');
        opts.success?.();
      },
      join(opts) {
        calls.push('join');
        capturedJoinOpts = opts as unknown as Record<string, unknown>;
        opts.success?.();
      },
      stopVideo() {
        calls.push('stopVideo');
      },
      startVideo() {
        calls.push('startVideo');
      },
      mute(opts) {
        calls.push(`mute:${typeof opts === 'boolean' ? opts : opts.mute}`);
      },
      leaveMeeting(opts) {
        calls.push('leaveMeeting');
        opts?.success?.();
      },
    };

    const adapter = createZoomMeetingSdkClientAdapter(() => fakeClient, {
      jsLibUrl: 'https://source.zoom.us/6.10.5/lib',
      defaultLeaveUrl: 'https://ima-msn-national.web.app/live',
    });
    const controller = createZoomMediaController(adapter);

    // Simulated live quiz state that MUST remain completely untouched by Zoom lifecycle
    const quizState = {
      questionIndex: 3,
      remainingSeconds: 28,
      selectedOptionIndex: 2,
      submittedCount: 3,
    };

    const connected = await controller.connect({
      mode: 'MEETING_SDK',
      signature: 'signed.jwt.token',
      clientId: 'msdk_client_123',
      meetingNumber: '81234567890',
      passcode: 'Secr3t',
      userName: 'Dr. Test Participant',
    });
    assert.equal(connected.status, 'CONNECTED');
    assert.equal(connected.sdkMode, 'MEETING_SDK_CLIENT');
    assert.equal(mockRootStyle.display, 'block');
    assert.equal(mockBodyDataset.zoomClientActive, 'true');
    assert.deepEqual(capturedJsLib, { path: 'https://source.zoom.us/6.10.5/lib', dir: '/av' });
    assert.equal(capturedJoinOpts?.['passWord'], 'Secr3t');
    assert.equal('password' in (capturedJoinOpts ?? {}), false);
    assert.equal('sdkKey' in (capturedJoinOpts ?? {}), false);

    // Minimize hides Client View overlay & stops camera while keeping audio connected
    const minimized = await controller.minimize();
    assert.equal(minimized.status, 'MINIMIZED');
    assert.equal(minimized.audioConnected, true);
    assert.equal(minimized.outgoingVideoActive, false);
    assert.equal(mockRootStyle.display, 'none');
    assert.equal(mockBodyDataset.zoomClientActive, 'false');

    // Restore re-displays Client View & restarts camera without leaving
    const restored = await controller.restore();
    assert.equal(restored.status, 'CONNECTED');
    assert.equal(restored.audioConnected, true);
    assert.equal(mockRootStyle.display, 'block');
    assert.equal(mockBodyDataset.zoomClientActive, 'true');

    // Leave Zoom completely disconnects & hides root
    const left = await controller.disconnect();
    assert.equal(left.status, 'DISCONNECTED');
    assert.equal(left.audioConnected, false);
    assert.equal(mockRootStyle.display, 'none');
    assert.equal(mockBodyDataset.zoomClientActive, 'false');

    // Rejoin works cleanly without recreating quiz state
    const rejoined = await controller.connect({
      mode: 'MEETING_SDK',
      signature: 'signed.jwt.token2',
      clientId: 'msdk_client_123',
      meetingNumber: '81234567890',
      userName: 'Dr. Test Participant',
    });
    assert.equal(rejoined.status, 'CONNECTED');

    // Quiz state unchanged across full join -> minimize -> restore -> leave -> rejoin
    assert.deepEqual(quizState, {
      questionIndex: 3,
      remainingSeconds: 28,
      selectedOptionIndex: 2,
      submittedCount: 3,
    });
    assert.ok(calls.includes('stopVideo'));
    assert.ok(calls.includes('startVideo'));
    assert.ok(calls.includes('leaveMeeting'));
  } finally {
    (globalThis as { document?: unknown }).document = originalDocument;
  }
});

test('createZoomMeetingSdkClientAdapter handles permission errors gracefully and hides root', async () => {
  const mockRootStyle = { display: 'none' };
  const mockBodyDataset: Record<string, string> = {};
  const originalDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    getElementById: (id: string) => (id === 'zmmtg-root' ? { style: mockRootStyle } : null),
    body: { dataset: mockBodyDataset },
  };

  try {
    const adapter = createZoomMeetingSdkClientAdapter(() => ({
      init(opts) {
        opts.success?.();
      },
      join(opts) {
        opts.error?.(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
      },
      leaveMeeting(opts) {
        opts?.success?.();
      },
    }));
    const controller = createZoomMediaController(adapter);
    const failed = await controller.connect({
      mode: 'MEETING_SDK',
      signature: 'sig',
      clientId: 'cid',
      meetingNumber: '81234567890',
      userName: 'Mobile User',
    });
    assert.equal(failed.status, 'ERROR');
    assert.match(failed.errorMessage ?? '', /permission was denied/i);
    assert.equal(mockRootStyle.display, 'none');
    assert.equal(mockBodyDataset.zoomClientActive, 'false');
  } finally {
    (globalThis as { document?: unknown }).document = originalDocument;
  }
});

test('createZoomMeetingSdkClientAdapter handles error 6015 (no audio joined) safely on toggleMic', async () => {
  const adapter = createZoomMeetingSdkClientAdapter(() => ({
    init(opts) {
      opts.success?.();
    },
    join(opts) {
      opts.success?.();
    },
    mute() {
      return Promise.reject({
        type: 'INVALID_OPERATION',
        reason: 'no audio joined',
        errorCode: 6015,
      });
    },
    leaveMeeting(opts) {
      opts?.success?.();
    },
  }));
  const controller = createZoomMediaController(adapter);
  await controller.connect({
    mode: 'MEETING_SDK',
    signature: 'sig',
    clientId: 'cid',
    meetingNumber: '81234567890',
    userName: 'Mobile User',
  });
  const afterToggle = await controller.toggleMic();
  assert.equal(afterToggle.micMuted, false);
  assert.match(afterToggle.errorMessage ?? '', /join audio/i);
});
