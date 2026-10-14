import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Durable device-owned Capture queue (HAB-1040, phase 1 of the Talaria gap report).
 *
 * - Captures are immutable once created: text is never edited in place.
 * - A capture leaves the queue only after the Mac-side inbox acknowledges the
 *   exact stable ID (`capture.push` ack). Until then it survives restarts.
 * - Plain links are stored, never fetched client-side.
 * - This queue performs no agent execution; it is storage only.
 */

export type CaptureItemKind = 'text' | 'link';

export type CaptureItem = {
  /** Stable client-generated ID; the bridge dedupes on it. */
  id: string;
  kind: CaptureItemKind;
  text: string;
  createdAtMs: number;
  status: 'pending' | 'synced' | 'failed';
  attempts: number;
  lastAttemptMs?: number;
  syncedAtMs?: number;
  /** Bridge receipt timestamp, present only after an acknowledged sync. */
  receivedAtMs?: number;
};

const QUEUE_KEY = 'clawket.captureQueue.index.v1';
const MAX_TEXT_LENGTH = 512 * 1024;
const MAX_QUEUE_ENTRIES = 1000;

export type CaptureStorageLike = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
};

const defaultStorage: CaptureStorageLike = AsyncStorage;

export function getDefaultCaptureStorage(): CaptureStorageLike {
  return defaultStorage;
}

function newStableId(): string {
  return `cap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isCaptureItem(value: unknown): value is CaptureItem {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    record.id.length >= 8 &&
    (record.kind === 'text' || record.kind === 'link') &&
    typeof record.text === 'string' &&
    typeof record.createdAtMs === 'number' &&
    (record.status === 'pending' || record.status === 'synced' || record.status === 'failed') &&
    typeof record.attempts === 'number'
  );
}

async function readQueue(storage: CaptureStorageLike): Promise<CaptureItem[]> {
  try {
    const raw = await storage.getItem(QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isCaptureItem);
  } catch {
    return [];
  }
}

async function writeQueue(storage: CaptureStorageLike, queue: CaptureItem[]): Promise<void> {
  await storage.setItem(QUEUE_KEY, JSON.stringify(queue.slice(-MAX_QUEUE_ENTRIES)));
}

export function classifyCaptureText(text: string): CaptureItemKind {
  return /^https?:\/\//i.test(text.trim()) ? 'link' : 'text';
}

export async function enqueueCapture(
  input: { text: string; kind?: CaptureItemKind },
  storage: CaptureStorageLike = defaultStorage,
): Promise<CaptureItem> {
  const text = input.text.trim();
  if (!text) {
    throw new Error('Capture requires non-empty text.');
  }
  if (text.length > MAX_TEXT_LENGTH) {
    throw new Error(`Capture text exceeds ${MAX_TEXT_LENGTH} characters.`);
  }
  const kind = input.kind ?? classifyCaptureText(text);
  if (kind === 'link' && !/^https?:\/\//i.test(text)) {
    throw new Error('Link captures must be http(s) URLs.');
  }
  const queue = await readQueue(storage);
  const item: CaptureItem = {
    id: newStableId(),
    kind,
    text,
    createdAtMs: Date.now(),
    status: 'pending',
    attempts: 0,
  };
  queue.push(item);
  await writeQueue(storage, queue);
  return item;
}

export async function listCaptures(storage: CaptureStorageLike = defaultStorage): Promise<CaptureItem[]> {
  return readQueue(storage);
}

export async function getSyncableCaptures(
  storage: CaptureStorageLike = defaultStorage,
  nowMs: number = Date.now(),
  minRetryIntervalMs: number,
): Promise<CaptureItem[]> {
  const queue = await readQueue(storage);
  return queue.filter((item) => {
    if (item.status === 'synced') return false;
    if (item.lastAttemptMs !== undefined && nowMs - item.lastAttemptMs < minRetryIntervalMs) {
      return false;
    }
    return true;
  });
}

export async function markCaptureSynced(
  id: string,
  receivedAtMs: number,
  storage: CaptureStorageLike = defaultStorage,
): Promise<boolean> {
  const queue = await readQueue(storage);
  let found = false;
  const next = queue.map((item) => {
    if (item.id !== id) return item;
    found = true;
    return { ...item, status: 'synced' as const, syncedAtMs: Date.now(), receivedAtMs };
  });
  if (!found) return false;
  await writeQueue(storage, next);
  return true;
}

export async function markCaptureAttemptFailed(
  id: string,
  storage: CaptureStorageLike = defaultStorage,
): Promise<boolean> {
  const queue = await readQueue(storage);
  let found = false;
  const next = queue.map((item) => {
    if (item.id !== id) return item;
    found = true;
    return { ...item, status: 'failed' as const, attempts: item.attempts + 1, lastAttemptMs: Date.now() };
  });
  if (!found) return false;
  await writeQueue(storage, next);
  return true;
}

export async function clearSyncedCaptures(storage: CaptureStorageLike = defaultStorage): Promise<number> {
  const queue = await readQueue(storage);
  const remaining = queue.filter((item) => item.status !== 'synced');
  await writeQueue(storage, remaining);
  return queue.length - remaining.length;
}
