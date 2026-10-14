import {
  CaptureItem,
  CaptureStorageLike,
  getDefaultCaptureStorage,
  getSyncableCaptures,
  markCaptureAttemptFailed,
  markCaptureSynced,
} from './capture-store';

/**
 * Sync engine for the durable Capture queue (HAB-1040).
 *
 * Pushes pending captures to the Mac-side inbox (`capture.push`) one at a time.
 * A capture is marked synced ONLY when the bridge acks the exact stable ID;
 * any error increments attempts and applies a retry interval — captures are
 * never dropped and never auto-executed.
 */

export const CAPTURE_MIN_RETRY_INTERVAL_MS = 30_000;

export type CapturePushClient = {
  request<T = unknown>(method: string, params?: object): Promise<T>;
};

export type CapturePushAck = {
  id: string;
  receivedAtMs: number;
  deduped: boolean;
};

export type CaptureFlushResult = {
  attempted: number;
  synced: number;
  failed: number;
  skippedByBackoff: number;
};

function isAck(value: unknown): value is CapturePushAck {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && typeof record.receivedAtMs === 'number';
}

export async function flushCaptureQueue(
  client: CapturePushClient,
  options: {
    storage?: CaptureStorageLike;
    minRetryIntervalMs?: number;
    nowMs?: number;
  } = {},
): Promise<CaptureFlushResult> {
  const storage = options.storage ?? getDefaultCaptureStorage();
  const minRetryIntervalMs = options.minRetryIntervalMs ?? CAPTURE_MIN_RETRY_INTERVAL_MS;
  const nowMs = options.nowMs ?? Date.now();

  const syncable = await getSyncableCaptures(storage, nowMs, minRetryIntervalMs);
  let synced = 0;
  let failed = 0;

  for (const item of syncable) {
    let ack: CapturePushAck | null = null;
    try {
      const response = await client.request<unknown>('capture.push', {
        id: item.id,
        kind: item.kind,
        text: item.text,
        createdAtMs: item.createdAtMs,
      });
      if (isAck(response) && response.id === item.id) {
        ack = response;
      }
    } catch {
      ack = null;
    }

    if (ack) {
      const marked = await markCaptureSynced(item.id, ack.receivedAtMs, storage);
      if (marked) synced += 1;
    } else {
      await markCaptureAttemptFailed(item.id, storage);
      failed += 1;
    }
  }

  const result: CaptureFlushResult = {
    attempted: syncable.length,
    synced,
    failed,
    skippedByBackoff: 0,
  };
  return result;
}

export type { CaptureItem };
