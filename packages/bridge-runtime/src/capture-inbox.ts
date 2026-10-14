import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Durable, operator-owned Capture inbox (HAB-1040, phase 1 of the Talaria gap report).
 *
 * Semantics ported from Talaria's bridge contract:
 * - Captures are device-authored and immutable once acknowledged.
 * - A capture is confirmed ONLY after the Mac persists it and returns an ack
 *   carrying the exact client-supplied stable ID.
 * - Pushing the same stable ID twice is idempotent: the original receipt is
 *   returned with `deduped: true`; the payload is never overwritten.
 * - Plain links are stored, never fetched.
 * - Storage only. No agent execution, no Hermes API calls, no notifications.
 */

const DEFAULT_CAPTURE_INBOX_ROOT = join(homedir(), '.clawket', 'capture-inbox');
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const MAX_LIST_ENTRIES = 500;

export type CaptureKind = 'text' | 'link';

export type CapturePushAck = {
  id: string;
  receivedAtMs: number;
  deduped: boolean;
  bytes: number;
};

export type CaptureInboxEntry = {
  id: string;
  kind: CaptureKind;
  receivedAtMs: number;
  bytes: number;
  hasMedia: boolean;
  deviceId?: string;
  mediaFileName?: string;
};

export type CaptureInboxStorage = {
  rootDir: string;
  readFile: (path: string) => string;
  writeFile: (path: string, data: string) => void;
  listDir: (path: string) => string[];
  exists: (path: string) => boolean;
  mkdir: (path: string) => void;
};

export function createDefaultCaptureInboxStorage(rootDir?: string): CaptureInboxStorage {
  const resolvedRoot = rootDir ?? DEFAULT_CAPTURE_INBOX_ROOT;
  return {
    rootDir: resolvedRoot,
    readFile: (path) => readFileSync(path, 'utf8'),
    writeFile: (path, data) => writeFileSync(path, data, { encoding: 'utf8', mode: 0o600 }),
    listDir: (path) => readdirSync(path),
    exists: (path) => existsSync(path),
    mkdir: (path) => mkdirSync(path, { recursive: true, mode: 0o700 }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isStableId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/.test(value);
}

function captureRecordPath(storage: CaptureInboxStorage, id: string): string {
  // The stable ID is constrained to a safe charset by isStableId, so it can be
  // used directly as a filename without traversal risk.
  return join(storage.rootDir, `${id}.json`);
}

function readAck(storage: CaptureInboxStorage, id: string): CapturePushAck | null {
  const path = captureRecordPath(storage, id);
  if (!storage.exists(path)) return null;
  try {
    const parsed = JSON.parse(storage.readFile(path)) as Record<string, unknown>;
    const receivedAtMs = typeof parsed.receivedAtMs === 'number' ? parsed.receivedAtMs : 0;
    const bytes = typeof parsed.bytes === 'number' ? parsed.bytes : 0;
    if (!Number.isFinite(receivedAtMs) || !Number.isFinite(bytes)) return null;
    return { id, receivedAtMs, deduped: true, bytes };
  } catch {
    return null;
  }
}

function ensureRoot(storage: CaptureInboxStorage): void {
  if (!storage.exists(storage.rootDir)) {
    storage.mkdir(storage.rootDir);
  }
}

/** Decode and validate optional base64 media. Returns raw bytes length + decoded buffer. */
function decodeMedia(id: string, dataBase64: string, mimeType: string): { buffer: Buffer; bytes: number } {
  if (!/^[a-z0-9.+/-]+$/i.test(mimeType) || mimeType.length > 128) {
    throw new Error('capture.push rejected: invalid mimeType.');
  }
  let buffer: Buffer;
  try {
    buffer = Buffer.from(dataBase64, 'base64');
  } catch {
    throw new Error('capture.push rejected: media must be valid base64.');
  }
  if (buffer.length === 0) {
    throw new Error('capture.push rejected: media payload is empty.');
  }
  if (buffer.length > MAX_MEDIA_BYTES) {
    throw new Error(`capture.push rejected: media exceeds ${MAX_MEDIA_BYTES} bytes (got ${buffer.length}).`);
  }
  return { buffer, bytes: buffer.length };
}

function mediaFileNameFor(id: string, mimeType: string): string {
  const ext = mimeType.split('/')[1]?.replace(/[^a-z0-9.-]/gi, '') || 'bin';
  return `${id}.${ext}`;
}

export class CaptureInbox {
  private readonly storage: CaptureInboxStorage;

  constructor(storage: CaptureInboxStorage = createDefaultCaptureInboxStorage()) {
    this.storage = storage;
  }

  public push(params: unknown): CapturePushAck {
    if (!isRecord(params)) {
      throw new Error('capture.push requires an object params payload.');
    }
    const id = params.id;
    if (!isStableId(id)) {
      throw new Error('capture.push requires id: a stable client-generated identifier (8-128 safe chars).');
    }
    const kind = params.kind;
    if (kind !== 'text' && kind !== 'link') {
      throw new Error('capture.push requires kind: "text" or "link".');
    }
    const text = readString(params.text);
    if (text === undefined) {
      throw new Error('capture.push requires a non-empty text payload.');
    }
    const textBytes = Buffer.byteLength(text, 'utf8');
    if (textBytes > MAX_TEXT_BYTES) {
      throw new Error(`capture.push rejected: text exceeds ${MAX_TEXT_BYTES} bytes (got ${textBytes}).`);
    }
    if (kind === 'link' && !/^https?:\/\//i.test(text.trim())) {
      throw new Error('capture.push rejected: link captures must be http(s) URLs. Links are stored, never fetched.');
    }
    const deviceId = readString(params.deviceId);
    const mimeType = readString(params.mimeType);
    const dataBase64 = readString(params.dataBase64);

    ensureRoot(this.storage);

    // Idempotence: an already-persisted stable ID returns the original receipt.
    const existing = readAck(this.storage, id);
    if (existing) return existing;

    const receivedAtMs = Date.now();
    let media: { fileName: string; bytes: number } | null = null;
    if (dataBase64 !== undefined) {
      if (mimeType === undefined) {
        throw new Error('capture.push rejected: dataBase64 requires mimeType.');
      }
      const decoded = decodeMedia(id, dataBase64, mimeType);
      const fileName = mediaFileNameFor(id, mimeType);
      this.storage.writeFile(join(this.storage.rootDir, fileName), decoded.buffer.toString('base64'));
      media = { fileName, bytes: decoded.bytes };
    }

    const record = {
      id,
      kind,
      text,
      createdAtMs: typeof params.createdAtMs === 'number' && Number.isFinite(params.createdAtMs)
        ? params.createdAtMs
        : undefined,
      receivedAtMs,
      deviceId,
      mimeType,
      media,
      bytes: textBytes,
    };
    this.storage.writeFile(captureRecordPath(this.storage, id), JSON.stringify(record, null, 2));

    return {
      id,
      receivedAtMs,
      deduped: false,
      bytes: textBytes + (media?.bytes ?? 0),
    };
  }

  public list(params: unknown): { entries: CaptureInboxEntry[]; total: number } {
    if (!this.storage.exists(this.storage.rootDir)) {
      return { entries: [], total: 0 };
    }
    const limitParam = isRecord(params) && typeof params.limit === 'number' && Number.isFinite(params.limit)
      ? Math.max(1, Math.min(Math.floor(params.limit), MAX_LIST_ENTRIES))
      : MAX_LIST_ENTRIES;
    const names = this.storage.listDir(this.storage.rootDir)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .slice(0, limitParam);
    const entries: CaptureInboxEntry[] = [];
    for (const name of names) {
      try {
        const parsed = JSON.parse(this.storage.readFile(join(this.storage.rootDir, name))) as Record<string, unknown>;
        if (parsed.id !== name.replace(/\.json$/, '')) continue;
        if (parsed.kind !== 'text' && parsed.kind !== 'link') continue;
        entries.push({
          id: parsed.id as string,
          kind: parsed.kind,
          receivedAtMs: typeof parsed.receivedAtMs === 'number' ? parsed.receivedAtMs : 0,
          bytes: typeof parsed.bytes === 'number' ? parsed.bytes : 0,
          hasMedia: parsed.media != null && typeof parsed.media === 'object',
          deviceId: readString(parsed.deviceId),
          mediaFileName: parsed.media && typeof parsed.media === 'object'
            ? readString((parsed.media as Record<string, unknown>).fileName)
            : undefined,
        });
      } catch {
        // Skip unreadable records rather than failing the whole listing.
      }
    }
    return { entries, total: entries.length };
  }
}
