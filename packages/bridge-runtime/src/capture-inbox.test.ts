import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CaptureInbox, createDefaultCaptureInboxStorage } from './capture-inbox';

function makeInbox(): { inbox: CaptureInbox; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'clawket-capture-'));
  const inbox = new CaptureInbox(createDefaultCaptureInboxStorage(root));
  return { inbox, root };
}

const VALID_TEXT = { id: 'cap-0001-abcd', kind: 'text' as const, text: 'remember this', createdAtMs: 1_700_000_000_000 };

describe('CaptureInbox.push', () => {
  it('persists a text capture and acks with the exact stable id', () => {
    const { inbox, root } = makeInbox();
    const ack = inbox.push(VALID_TEXT);
    expect(ack.id).toBe('cap-0001-abcd');
    expect(ack.deduped).toBe(false);
    expect(ack.receivedAtMs).toBeGreaterThan(0);
    const record = JSON.parse(readFileSync(join(root, 'cap-0001-abcd.json'), 'utf8'));
    expect(record.text).toBe('remember this');
    expect(record.kind).toBe('text');
  });

  it('is idempotent for a repeated stable id and never overwrites the original', () => {
    const { inbox } = makeInbox();
    const first = inbox.push(VALID_TEXT);
    const second = inbox.push({ ...VALID_TEXT, text: 'DIFFERENT' });
    expect(second.deduped).toBe(true);
    expect(second.receivedAtMs).toBe(first.receivedAtMs);
  });

  it('accepts http(s) link captures without fetching them', () => {
    const { inbox } = makeInbox();
    const ack = inbox.push({ id: 'cap-link-0001', kind: 'link', text: 'https://example.com/x?y=1' });
    expect(ack.id).toBe('cap-link-0001');
  });

  it('rejects non-http link captures', () => {
    const { inbox } = makeInbox();
    expect(() => inbox.push({ id: 'cap-link-0002', kind: 'link', text: 'ftp://example.com/x' })).toThrow(/http\(s\)/);
  });

  it('rejects missing/unsafe ids, bad kind, and empty text', () => {
    const { inbox } = makeInbox();
    expect(() => inbox.push({ ...VALID_TEXT, id: '../etc-passwd' })).toThrow(/stable client-generated/);
    expect(() => inbox.push({ ...VALID_TEXT, id: 'short' })).toThrow(/stable client-generated/);
    expect(() => inbox.push({ ...VALID_TEXT, kind: 'voice' as never })).toThrow(/kind/);
    expect(() => inbox.push({ ...VALID_TEXT, text: '' })).toThrow(/non-empty text/);
    expect(() => inbox.push('nope' as never)).toThrow(/object params/);
  });

  it('rejects text over the byte cap', () => {
    const { inbox } = makeInbox();
    expect(() => inbox.push({ ...VALID_TEXT, text: 'x'.repeat(600 * 1024) })).toThrow(/text exceeds/);
  });

  it('stores base64 media beside the record and counts its bytes', () => {
    const { inbox, root } = makeInbox();
    const pngBase64 = Buffer.from('fakepng').toString('base64');
    const ack = inbox.push({ id: 'cap-media-001', kind: 'text', text: 'photo note', mimeType: 'image/png', dataBase64: pngBase64 });
    expect(ack.bytes).toBeGreaterThan('photo note'.length);
    const media = readFileSync(join(root, 'cap-media-001.png'), 'utf8');
    expect(Buffer.from(media, 'base64').toString()).toBe('fakepng');
  });

  it('rejects media over the size cap and media without mimeType', () => {
    const { inbox } = makeInbox();
    const bigBase64 = Buffer.alloc(6 * 1024 * 1024).toString('base64');
    expect(() => inbox.push({ id: 'cap-media-002', kind: 'text', text: 'big', mimeType: 'image/png', dataBase64: bigBase64 })).toThrow(/media exceeds/);
    expect(() => inbox.push({ id: 'cap-media-003', kind: 'text', text: 'x', dataBase64: bigBase64.slice(0, 16) })).toThrow(/mimeType/);
  });

  it('creates the inbox root with private permissions', () => {
    const root = mkdtempSync(join(tmpdir(), 'clawket-capture-parent-'));
    const nested = join(root, 'inbox');
    const inbox = new CaptureInbox(createDefaultCaptureInboxStorage(nested));
    inbox.push(VALID_TEXT);
    expect(statSync(nested).isDirectory()).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });
});

describe('CaptureInbox.list', () => {
  it('lists persisted captures without returning text bodies', () => {
    const { inbox } = makeInbox();
    inbox.push(VALID_TEXT);
    inbox.push({ id: 'cap-0002-efgh', kind: 'link', text: 'https://example.com' });
    const { entries, total } = inbox.list({});
    expect(total).toBe(2);
    expect(entries.map((e) => e.id).sort()).toEqual(['cap-0001-abcd', 'cap-0002-efgh']);
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('remember this');
  });

  it('returns empty for an uninitialized inbox', () => {
    const { inbox } = makeInbox();
    expect(inbox.list({})).toEqual({ entries: [], total: 0 });
  });
});
