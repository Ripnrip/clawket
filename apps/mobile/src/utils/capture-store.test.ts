import {
  classifyCaptureText,
  clearSyncedCaptures,
  enqueueCapture,
  getSyncableCaptures,
  listCaptures,
  markCaptureAttemptFailed,
  markCaptureSynced,
} from '../services/capture-store';
import { makeMemoryStorage } from './capture-test-utils';

describe('capture-store', () => {
  it('enqueues an immutable capture with a stable bridge-safe id', async () => {
    const storage = makeMemoryStorage();
    const item = await enqueueCapture({ text: 'remember the milk' }, storage);
    expect(item.id).toMatch(/^cap-[a-z0-9-]{8,}$/);
    expect(item.status).toBe('pending');
    expect(item.attempts).toBe(0);
    const queue = await listCaptures(storage);
    expect(queue).toHaveLength(1);
    expect(queue[0].text).toBe('remember the milk');
  });

  it('classifies links and rejects non-http link captures', async () => {
    expect(classifyCaptureText('https://example.com/x')).toBe('link');
    expect(classifyCaptureText('just text')).toBe('text');
    const storage = makeMemoryStorage();
    await expect(enqueueCapture({ text: 'ftp://x', kind: 'link' }, storage)).rejects.toThrow(/http\(s\)/);
    await expect(enqueueCapture({ text: '   ' }, storage)).rejects.toThrow(/non-empty/);
  });

  it('marks synced only for a matching id and keeps the item until cleared', async () => {
    const storage = makeMemoryStorage();
    const a = await enqueueCapture({ text: 'a' }, storage);
    const b = await enqueueCapture({ text: 'b' }, storage);
    expect(await markCaptureSynced('nonexistent-id', 123, storage)).toBe(false);
    expect(await markCaptureSynced(a.id, 123, storage)).toBe(true);
    const queue = await listCaptures(storage);
    expect(queue.find((c) => c.id === a.id)?.status).toBe('synced');
    expect(queue.find((c) => c.id === a.id)?.receivedAtMs).toBe(123);
    expect(queue.find((c) => c.id === b.id)?.status).toBe('pending');
    expect(await clearSyncedCaptures(storage)).toBe(1);
    expect(await listCaptures(storage)).toHaveLength(1);
  });

  it('increments attempts and applies retry backoff after a failure', async () => {
    const storage = makeMemoryStorage();
    const item = await enqueueCapture({ text: 'x' }, storage);
    expect(await markCaptureAttemptFailed(item.id, storage)).toBe(true);
    const failed = (await listCaptures(storage))[0];
    expect(failed.status).toBe('failed');
    expect(failed.attempts).toBe(1);
    expect(failed.lastAttemptMs).toBeGreaterThan(0);
    // Immediately after the failure the item is inside the retry window.
    const now = Date.now();
    expect(await getSyncableCaptures(storage, now, 30_000)).toHaveLength(0);
    // After the window it becomes syncable again.
    expect(await getSyncableCaptures(storage, now + 31_000, 30_000)).toHaveLength(1);
  });
});
