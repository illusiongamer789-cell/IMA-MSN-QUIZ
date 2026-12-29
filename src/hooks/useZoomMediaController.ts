import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createZoomMediaController,
  INITIAL_ZOOM_CONTROLLER_STATE,
  type ZoomControllerState,
  type ZoomMediaAdapter,
  type ZoomSessionConnectConfig,
} from '../lib/zoomMediaController';

export interface UseZoomMediaControllerResult {
  state: ZoomControllerState;
  connect: (config: ZoomSessionConnectConfig) => Promise<ZoomControllerState | null>;
  connectWithAdapter: (
    nextAdapter: ZoomMediaAdapter,
    config: ZoomSessionConnectConfig
  ) => Promise<ZoomControllerState>;
  minimize: () => Promise<void>;
  restore: () => Promise<void>;
  disconnect: () => Promise<void>;
  toggleMic: () => Promise<void>;
}

/**
 * Owns an isolated Zoom media lifecycle strictly independent from quiz timers,
 * active question state, answer submission, leaderboard, and integrity monitoring.
 */
export function useZoomMediaController(adapter: ZoomMediaAdapter | null): UseZoomMediaControllerResult {
  const controllerRef = useRef<ReturnType<typeof createZoomMediaController> | null>(null);
  const activeAdapterRef = useRef<ZoomMediaAdapter | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);
  const [state, setState] = useState<ZoomControllerState>(() =>
    adapter
      ? { ...INITIAL_ZOOM_CONTROLLER_STATE, sdkMode: adapter.mode }
      : INITIAL_ZOOM_CONTROLLER_STATE
  );

  const attachAdapter = useCallback((nextAdapter: ZoomMediaAdapter) => {
    if (activeAdapterRef.current === nextAdapter && controllerRef.current) {
      return controllerRef.current;
    }
    if (unsubRef.current) {
      unsubRef.current();
      unsubRef.current = null;
    }
    if (controllerRef.current) {
      void controllerRef.current.disconnect();
    }
    const controller = createZoomMediaController(nextAdapter);
    activeAdapterRef.current = nextAdapter;
    controllerRef.current = controller;
    setState(controller.getState());
    unsubRef.current = controller.subscribe(setState);
    return controller;
  }, []);

  useEffect(() => {
    if (adapter) {
      attachAdapter(adapter);
    }
  }, [adapter, attachAdapter]);

  useEffect(() => {
    return () => {
      if (unsubRef.current) {
        unsubRef.current();
        unsubRef.current = null;
      }
      if (controllerRef.current) {
        void controllerRef.current.disconnect();
        controllerRef.current = null;
      }
      activeAdapterRef.current = null;
    };
  }, []);

  const connect = useCallback(async (config: ZoomSessionConnectConfig) => {
    if (!controllerRef.current) return null;
    return controllerRef.current.connect(config);
  }, []);

  const connectWithAdapter = useCallback(
    async (nextAdapter: ZoomMediaAdapter, config: ZoomSessionConnectConfig) => {
      const controller = attachAdapter(nextAdapter);
      return controller.connect(config);
    },
    [attachAdapter]
  );

  const minimize = useCallback(async () => {
    if (!controllerRef.current) return;
    await controllerRef.current.minimize();
  }, []);

  const restore = useCallback(async () => {
    if (!controllerRef.current) return;
    await controllerRef.current.restore();
  }, []);

  const disconnect = useCallback(async () => {
    if (!controllerRef.current) return;
    await controllerRef.current.disconnect();
  }, []);

  const toggleMic = useCallback(async () => {
    if (!controllerRef.current) return;
    await controllerRef.current.toggleMic();
  }, []);

  return {
    state,
    connect,
    connectWithAdapter,
    minimize,
    restore,
    disconnect,
    toggleMic,
  };
}
