// ============================================================================
// LAZY ON-DEMAND ZOOM MEETING SDK LOADER (REACT 19 SAFE · DESKTOP + MOBILE)
// `@zoom/meetingsdk@6.10.5` declares peerDependencies: { react: "18.3.1" },
// which conflicts with this app's React 19.0.1. To preserve React 19 without
// downgrading OR bloating the main bundle, Zoom runtimes load lazily ONLY when
// a user clicks Start or Join Zoom:
//   - Desktop browsers: Component View (`window.ZoomMtgEmbedded`) embedded above
//     the live quiz room.
//   - Mobile browsers (Android Chrome, iOS Safari/Chrome, iPadOS): Client View
//     (`window.ZoomMtg`) for supported mobile browser compatibility.
// ============================================================================

import {
  createZoomMeetingSdkClientAdapter,
  createZoomMeetingSdkComponentAdapter,
  resolvePreferredZoomMeetingView,
  type ZoomMediaAdapter,
  type ZoomMeetingClientViewLike,
  type ZoomMeetingComponentClientLike,
  type ZoomMeetingViewVariant,
} from './zoomMediaController';

const ZOOM_SDK_VERSION = '6.10.5';
const ZOOM_VENDOR_BASE = `https://source.zoom.us/${ZOOM_SDK_VERSION}`;
const ZOOM_EMBEDDED_SCRIPT_URL = `https://source.zoom.us/zoom-meeting-embedded-${ZOOM_SDK_VERSION}.min.js`;
const ZOOM_CLIENT_SCRIPT_URL = `https://source.zoom.us/zoom-meeting-${ZOOM_SDK_VERSION}.min.js`;
const ZOOM_CLIENT_JSLIB_URL = `${ZOOM_VENDOR_BASE}/lib`;

declare global {
  interface Window {
    ZoomMtgEmbedded?: {
      createClient(): ZoomMeetingComponentClientLike;
    };
    ZoomMtg?: ZoomMeetingClientViewLike;
  }
}

let componentLoadPromise: Promise<ZoomMediaAdapter> | null = null;
let clientLoadPromise: Promise<ZoomMediaAdapter> | null = null;

function appendScriptOnce(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`);
    if (existing) {
      if (existing.dataset.loaded === 'true') {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error(`Failed to load ${src}`)), {
        once: true,
      });
      return;
    }

    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.addEventListener(
      'load',
      () => {
        script.dataset.loaded = 'true';
        resolve();
      },
      { once: true }
    );
    script.addEventListener(
      'error',
      () => {
        script.remove();
        reject(
          new Error(
            'Unable to load Zoom Meeting SDK script. Verify network access and Content-Security-Policy allowances for source.zoom.us.'
          )
        );
      },
      { once: true }
    );
    document.head.appendChild(script);
  });
}

function appendStylesheetOnce(href: string): void {
  const existing = document.querySelector<HTMLLinkElement>(`link[href="${href}"]`);
  if (existing) {
    existing.disabled = false;
    return;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.crossOrigin = 'anonymous';
  link.dataset.zoomSdkStyle = 'true';
  document.head.appendChild(link);
}

function guardZoomVendorGlobals(): void {
  const win = window as unknown as {
    React?: { version?: string };
    ReactDOM?: { version?: string };
  };
  if (win.React?.version && !win.React.version.startsWith('18.')) {
    console.warn(
      `[ZoomMeetingSDK] Detected window.React ${win.React.version} before loading Zoom vendor React 18 bundle. Avoid attaching app React 19 to window.React.`
    );
  }
  if (win.ReactDOM?.version && !win.ReactDOM.version.startsWith('18.')) {
    console.warn(
      `[ZoomMeetingSDK] Detected window.ReactDOM ${win.ReactDOM.version} before loading Zoom vendor ReactDOM 18 bundle. Avoid attaching app ReactDOM 19 to window.ReactDOM.`
    );
  }
}

async function loadCommonZoomVendors(options?: { includeClientStyles?: boolean }): Promise<void> {
  // Only Client View requires global bootstrap.css / react-select.css; skip for
  // desktop Component View to avoid clobbering Tailwind resets on the quiz UI.
  if (options?.includeClientStyles) {
    appendStylesheetOnce(`${ZOOM_VENDOR_BASE}/css/bootstrap.css`);
    appendStylesheetOnce(`${ZOOM_VENDOR_BASE}/css/react-select.css`);
  }
  guardZoomVendorGlobals();
  await appendScriptOnce(`${ZOOM_VENDOR_BASE}/lib/vendor/react.min.js`);
  await appendScriptOnce(`${ZOOM_VENDOR_BASE}/lib/vendor/react-dom.min.js`);
  await appendScriptOnce(`${ZOOM_VENDOR_BASE}/lib/vendor/redux.min.js`);
  await appendScriptOnce(`${ZOOM_VENDOR_BASE}/lib/vendor/redux-thunk.min.js`);
  await appendScriptOnce(`${ZOOM_VENDOR_BASE}/lib/vendor/react-redux.min.js`);
  await appendScriptOnce(`${ZOOM_VENDOR_BASE}/lib/vendor/lodash.min.js`);
}

export async function loadZoomMeetingSdkComponentAdapter(): Promise<ZoomMediaAdapter> {
  if (typeof window === 'undefined') {
    throw new Error('Zoom Meeting SDK can only run in a browser environment.');
  }

  if (window.ZoomMtgEmbedded && typeof window.ZoomMtgEmbedded.createClient === 'function') {
    return createZoomMeetingSdkComponentAdapter(() => window.ZoomMtgEmbedded!.createClient());
  }

  if (!componentLoadPromise) {
    componentLoadPromise = (async () => {
      try {
        await loadCommonZoomVendors({ includeClientStyles: false });
        await appendScriptOnce(ZOOM_EMBEDDED_SCRIPT_URL);

        if (!window.ZoomMtgEmbedded || typeof window.ZoomMtgEmbedded.createClient !== 'function') {
          throw new Error(
            'Zoom Meeting SDK Component View loaded without exposing ZoomMtgEmbedded.createClient().'
          );
        }
        return createZoomMeetingSdkComponentAdapter(() => window.ZoomMtgEmbedded!.createClient());
      } catch (err) {
        componentLoadPromise = null;
        throw err;
      }
    })();
  }

  return componentLoadPromise;
}

export async function loadZoomMeetingSdkClientAdapter(): Promise<ZoomMediaAdapter> {
  if (typeof window === 'undefined') {
    throw new Error('Zoom Meeting SDK Client View can only run in a browser environment.');
  }

  if (window.ZoomMtg && typeof window.ZoomMtg.init === 'function') {
    appendStylesheetOnce(`${ZOOM_VENDOR_BASE}/css/bootstrap.css`);
    appendStylesheetOnce(`${ZOOM_VENDOR_BASE}/css/react-select.css`);
    return createZoomMeetingSdkClientAdapter(() => window.ZoomMtg!, {
      jsLibUrl: ZOOM_CLIENT_JSLIB_URL,
    });
  }

  if (!clientLoadPromise) {
    clientLoadPromise = (async () => {
      try {
        await loadCommonZoomVendors({ includeClientStyles: true });
        await appendScriptOnce(ZOOM_CLIENT_SCRIPT_URL);

        if (!window.ZoomMtg || typeof window.ZoomMtg.init !== 'function') {
          throw new Error(
            'Zoom Meeting SDK Client View loaded without exposing ZoomMtg.init().'
          );
        }
        return createZoomMeetingSdkClientAdapter(() => window.ZoomMtg!, {
          jsLibUrl: ZOOM_CLIENT_JSLIB_URL,
        });
      } catch (err) {
        clientLoadPromise = null;
        throw err;
      }
    })();
  }

  return clientLoadPromise;
}

/**
 * Loads the appropriate Zoom Meeting SDK adapter for the current device:
 * - Android Chrome / mobile browsers -> Client View (`ZoomMtg`)
 * - Desktop browsers -> Component View (`ZoomMtgEmbedded`)
 */
export async function loadZoomMeetingSdkAdapter(
  preferredView?: ZoomMeetingViewVariant
): Promise<ZoomMediaAdapter> {
  const view = preferredView ?? resolvePreferredZoomMeetingView();
  if (view === 'CLIENT') {
    return loadZoomMeetingSdkClientAdapter();
  }
  return loadZoomMeetingSdkComponentAdapter();
}
