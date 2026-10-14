import { useEffect, useRef } from 'react';
import { useAppContext } from '../contexts/AppContext';
import { useConnectionState } from './useConnectionState';
import { flushCaptureQueue } from '../services/capture-sync';

/**
 * Keeps the durable Capture queue in sync with the Mac-side inbox (HAB-1040).
 *
 * Flushes once whenever the gateway connection becomes ready (launch or
 * reconnect) and then on a slow interval while it stays ready. Captures are
 * pushed one at a time and marked synced only on an exact stable-ID ack;
 * failures back off and are retried on a later flush.
 */
const RESYNC_INTERVAL_MS = 60_000;

export function useCaptureSync(): void {
  const { gateway } = useAppContext();
  const connectionState = useConnectionState();
  const flushingRef = useRef(false);

  useEffect(() => {
    if (connectionState !== 'ready') return;
    let cancelled = false;

    const run = async () => {
      if (flushingRef.current) return;
      flushingRef.current = true;
      try {
        await flushCaptureQueue(gateway);
      } catch {
        // Sync failures are non-fatal; the queue retries on the next flush.
      } finally {
        flushingRef.current = false;
      }
    };

    void run();
    const timer = setInterval(() => {
      if (!cancelled) void run();
    }, RESYNC_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [gateway, connectionState]);
}
