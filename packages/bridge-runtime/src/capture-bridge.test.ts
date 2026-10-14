import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HermesLocalBridge } from './hermes';

/**
 * Integration coverage for the `capture.*` bridge methods wired into
 * HermesLocalBridge.dispatchRequest (HAB-1040). Exercises the real dispatch
 * path, not the CaptureInbox class in isolation.
 */
describe('HermesLocalBridge capture methods', () => {
  it('dispatches capture.push to the inbox and persists the capture', async () => {
    const hermesHomePath = mkdtempSync(join(tmpdir(), 'clawket-cap-home-'));
    const captureInboxRoot = mkdtempSync(join(tmpdir(), 'clawket-cap-inbox-'));
    const bridge = new HermesLocalBridge({
      hermesHomePath,
      sessionStorePath: join(hermesHomePath, 'sessions.json'),
      startHermesIfNeeded: false,
      captureInboxRoot,
    });

    const ack = await (bridge as any).dispatchRequest('capture.push', {
      id: 'cap-e2e-0001',
      kind: 'text',
      text: 'captured through dispatch',
    });
    expect(ack).toMatchObject({ id: 'cap-e2e-0001', deduped: false });

    // Deduped replay through the same dispatch path returns the original receipt.
    const replay = await (bridge as any).dispatchRequest('capture.push', {
      id: 'cap-e2e-0001',
      kind: 'text',
      text: 'different text, must be ignored',
    });
    expect(replay).toMatchObject({ id: 'cap-e2e-0001', deduped: true, receivedAtMs: ack.receivedAtMs });

    const record = JSON.parse(readFileSync(join(captureInboxRoot, 'cap-e2e-0001.json'), 'utf8'));
    expect(record.text).toBe('captured through dispatch');

    const listing = await (bridge as any).dispatchRequest('capture.list', {});
    expect(listing.total).toBe(1);
    expect(listing.entries[0]).toMatchObject({ id: 'cap-e2e-0001', kind: 'text' });
    expect(JSON.stringify(listing.entries)).not.toContain('captured through dispatch');

    await expect((bridge as any).dispatchRequest('capture.push', { id: 'bad', kind: 'text', text: 'x' }))
      .rejects.toThrow(/stable client-generated/);

    rmSync(hermesHomePath, { recursive: true, force: true });
    rmSync(captureInboxRoot, { recursive: true, force: true });
  });
});
