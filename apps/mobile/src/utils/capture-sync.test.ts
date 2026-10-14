import { enqueueCapture, listCaptures } from '../services/capture-store';
import { flushCaptureQueue } from '../services/capture-sync';
import { makeMemoryStorage } from './capture-test-utils';

type QueuedCall = { method: string; params: Record<string, unknown> };

function makeClient(handler: (call: QueuedCall) => unknown) {
  const calls: QueuedCall[] = [];
  return {
    calls,
    async request<T>(_method: string, params?: object): Promise<T> {
      const call = { method: _method, params: (params ?? {}) as Record<string, unknown> };
      calls.push(call);
      return handler(call) as T;
    },
  };
}

describe('flushCaptureQueue', () => {
  it('marks a capture synced only on an ack carrying the exact stable id', async () => {
    const storage = makeMemoryStorage();
    const item = await enqueueCapture({ text: 'https://example.com/a' }, storage);
    const client = makeClient((call) => {
      expect(call.method).toBe('capture.push');
      expect(call.params.id).toBe(item.id);
      expect(call.params.kind).toBe('link');
      return { id: item.id, receivedAtMs: 42, deduped: false };
    });
    const result = await flushCaptureQueue(client, { storage });
    expect(result).toMatchObject({ attempted: 1, synced: 1, failed: 0 });
    const stored = (await listCaptures(storage))[0];
    expect(stored.status).toBe('synced');
    expect(stored.receivedAtMs).toBe(42);
  });

  it('does NOT mark synced when the ack id mismatches (late/wrong ack)', async () => {
    const storage = makeMemoryStorage();
    await enqueueCapture({ text: 'hello' }, storage);
    const client = makeClient(() => ({ id: 'cap-someone-else', receivedAtMs: 42, deduped: false }));
    const result = await flushCaptureQueue(client, { storage });
    expect(result.synced).toBe(0);
    expect(result.failed).toBe(1);
    const stored = (await listCaptures(storage))[0];
    expect(stored.status).toBe('failed');
    expect(stored.attempts).toBe(1);
  });

  it('records a failed attempt when the bridge throws', async () => {
    const storage = makeMemoryStorage();
    await enqueueCapture({ text: 'will fail' }, storage);
    const client = makeClient(() => {
      throw new Error('bridge down');
    });
    const result = await flushCaptureQueue(client, { storage });
    expect(result).toMatchObject({ attempted: 1, synced: 0, failed: 1 });
  });

  it('skips captures inside the retry backoff window and retries after it', async () => {
    const storage = makeMemoryStorage();
    await enqueueCapture({ text: 'first' }, storage);
    const failing = makeClient(() => {
      throw new Error('down');
    });
    await flushCaptureQueue(failing, { storage });
    // Second attempt inside the window: nothing is attempted.
    const recovered = makeClient((call) => ({ id: String(call.params.id), receivedAtMs: 1, deduped: false }));
    const soon = await flushCaptureQueue(recovered, { storage, nowMs: Date.now() + 5_000 });
    expect(soon.attempted).toBe(0);
    // After the window: retried and acked.
    const later = await flushCaptureQueue(recovered, { storage, nowMs: Date.now() + 60_000 });
    expect(later.attempted).toBe(1);
    expect(later.synced).toBe(1);
    expect((await listCaptures(storage))[0].status).toBe('synced');
  });

  it('pushes captures sequentially', async () => {
    const storage = makeMemoryStorage();
    for (const text of ['one', 'two', 'three']) {
      await enqueueCapture({ text }, storage);
    }
    const inFlight: string[] = [];
    const client = makeClient(async (call: QueuedCall) => {
      inFlight.push(String(call.params.id));
      if (inFlight.length > 1) throw new Error('concurrent push detected');
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight.pop();
      return { id: String(call.params.id), receivedAtMs: 1, deduped: false };
    });
    const result = await flushCaptureQueue(client, { storage });
    expect(result.synced).toBe(3);
  });
});
