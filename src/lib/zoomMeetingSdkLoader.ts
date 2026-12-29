// ============================================================================
// LAZY ON-DEMAND ZOOM MEETING SDK LOADER (REACT 19 SAFE)
// `@zoom/meetingsdk@6.10.5` declares peerDependencies: { react: "18.3.1" },
// which conflicts with this app's React 19.0.1. To preserve React 19 without
// downgrading OR bloating the main bundle, the Meeting SDK Component View
// runtime is resolved lazily ONLY when a user clicks Start or Join Zoom:
//   1. If an isolated global `window.ZoomMtgEmbedded` runtime is already
//      loaded (for example via official Zoom CDN scripts after CSP update),
//      use it directly with our honest `ZoomMediaAdapter`.
//   2. Otherwise, load the official Zoom Meeting SDK Component View CDN
//      scripts lazily on demand, returning a clear error if blocked by CSP
//      or network — leaving the quiz completely unaffected.
// ============================================================================

import {
  createZoomMeetingSdkComponentAdapter,
  type ZoomMediaAdapter,
  type ZoomMeetingComponentClientLike,
} from './zoomMediaController';

const ZOOM_EMBEDDED_VERSION = '6.10.5';
const ZOOM_EMBEDDED_VENDOR_BASE = `https://source.zoom.us/${ZOOM_EMBEDDED_VERSION}`;
const ZOOM_EMBEDDED_SCRIPT_URL = `https://source.zoom.us/zoom-meeting-embedded-${ZOOM_EMBEDDED_VERSION}.min.js`;

declare global {
  interface Window {
    ZoomMtgEmbedded?: {
      createClient(): ZoomMeetingComponentClientLike;
    };
  }
}

let loadPromise: Promise<ZoomMediaAdapter> | null = null;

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
  if (document.querySelector(`link[href="${href}"]`)) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.crossOrigin = 'anonymous';
  document.head.appendChild(link);
}

export async function loadZoomMeetingSdkAdapter(): Promise<ZoomMediaAdapter> {
  if (typeof window === 'undefined') {
    throw new Error('Zoom Meeting SDK can only run in a browser environment.');
  }

  if (window.ZoomMtgEmbedded && typeof window.ZoomMtgEmbedded.createClient === 'function') {
    return createZoomMeetingSdkComponentAdapter(() => window.ZoomMtgEmbedded!.createClient());
  }

  if (!loadPromise) {
    loadPromise = (async () => {
      try {
        appendStylesheetOnce(`${ZOOM_EMBEDDED_VENDOR_BASE}/css/bootstrap.css`);
        appendStylesheetOnce(`${ZOOM_EMBEDDED_VENDOR_BASE}/css/react-select.css`);
        await appendScriptOnce(`${ZOOM_EMBEDDED_VENDOR_BASE}/lib/vendor/react.min.js`);
        await appendScriptOnce(`${ZOOM_EMBEDDED_VENDOR_BASE}/lib/vendor/react-dom.min.js`);
        await appendScriptOnce(`${ZOOM_EMBEDDED_VENDOR_BASE}/lib/vendor/redux.min.js`);
        await appendScriptOnce(`${ZOOM_EMBEDDED_VENDOR_BASE}/lib/vendor/redux-thunk.min.js`);
        await appendScriptOnce(`${ZOOM_EMBEDDED_VENDOR_BASE}/lib/vendor/react-redux.min.js`);
        await appendScriptOnce(`${ZOOM_EMBEDDED_VENDOR_BASE}/lib/vendor/lodash.min.js`);
        await appendScriptOnce(ZOOM_EMBEDDED_SCRIPT_URL);

        if (!window.ZoomMtgEmbedded || typeof window.ZoomMtgEmbedded.createClient !== 'function') {
          throw new Error(
            'Zoom Meeting SDK bundle loaded without exposing ZoomMtgEmbedded.createClient().'
          );
        }
        return createZoomMeetingSdkComponentAdapter(() => window.ZoomMtgEmbedded!.createClient());
      } catch (err) {
        loadPromise = null;
        throw err;
      }
    })();
  }

  return loadPromise;
}
