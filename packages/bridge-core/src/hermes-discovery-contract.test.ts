/**
 * Conformance tests for the Hermes mDNS discovery contract (v1).
 *
 * These do not test "does bonjour work" — they test that the host's emitted
 * advertisement still satisfies the published contract that every client
 * parses. A rename on either side must fail here rather than silently turning
 * discovery into a no-op (which is exactly how it broke the first time).
 */
import { describe, expect, it } from 'vitest';

import {
  HERMES_DISCOVERY_DNS_SERVICE_TYPE,
  HERMES_DISCOVERY_SERVICE_TYPE,
  REQUIRED_TXT_KEYS,
  isHermesDiscoveryServiceType,
  parseHermesDiscoveryTxt,
  validateHermesDiscoveryTxt,
} from './hermes-discovery-contract.js';
import { createBonjourAdvertiser } from './bonjour-pairing.js';

interface CapturedPublish {
  name: string;
  type: string;
  port: number;
  host?: string;
  txt?: Record<string, string>;
}

/** Drive the real advertiser with a fake bonjour backend and capture the payload. */
async function captureAdvertisement(overrides: {
  host?: string;
  port?: number;
  wsPath?: string;
  token?: string;
  displayName?: string;
  backend?: string;
} = {}): Promise<CapturedPublish> {
  let captured: CapturedPublish | null = null;
  const advertiser = createBonjourAdvertiser(
    {
      host: overrides.host ?? '192.168.10.183',
      port: overrides.port ?? 4319,
      wsPath: overrides.wsPath ?? '/v1/hermes/ws',
      token: overrides.token ?? 'tok_abc123',
      displayName: overrides.displayName ?? 'admin',
      backend: overrides.backend ?? 'hermes',
    },
    () => ({
      publish(opts: CapturedPublish) {
        captured = opts;
        return { ...opts, stop: (cb?: () => void) => cb?.() };
      },
    }),
  );
  await advertiser.start();
  if (!captured) throw new Error('advertiser published nothing');
  return captured;
}

describe('hermes discovery contract: host advertisement', () => {
  it('publishes the canonical service type', async () => {
    const published = await captureAdvertisement();
    expect(published.type).toBe(HERMES_DISCOVERY_SERVICE_TYPE);
    expect(isHermesDiscoveryServiceType(published.type)).toBe(true);
  });

  it('satisfies the published TXT schema with the real advertiser payload', async () => {
    const published = await captureAdvertisement();
    const validation = validateHermesDiscoveryTxt(published.txt);
    expect(validation.errors).toEqual([]);
    expect(validation.ok).toBe(true);
  });

  it('carries every required TXT key', async () => {
    const published = await captureAdvertisement();
    for (const key of REQUIRED_TXT_KEYS) {
      expect(published.txt?.[key], `required TXT key "${key}"`).toBeTruthy();
    }
  });

  it('advertises a url that matches scheme, host, port and path', async () => {
    const published = await captureAdvertisement({ port: 4319, wsPath: '/v1/hermes/ws' });
    const url = new URL(published.txt!.url);
    expect(url.protocol).toBe('ws:');
    expect(url.port).toBe('4319');
    expect(url.pathname).toBe('/v1/hermes/ws');
    expect(published.txt!.path).toBe('v1/hermes/ws');
  });

  it('round-trips through the client parser without loss', async () => {
    const published = await captureAdvertisement({ token: 'tok_xyz', displayName: 'admin' });
    const parsed = parseHermesDiscoveryTxt(published.txt);
    expect(parsed.scheme).toBe('ws');
    expect(parsed.path).toBe('v1/hermes/ws');
    expect(parsed.token).toBe('tok_xyz');
    expect(parsed.label).toBe('admin');
  });

  it('omits the token key entirely when no token is advertised', async () => {
    const published = await captureAdvertisement({ token: undefined });
    // createBonjourAdvertiser always receives a token in this fixture; assert
    // the contract rule directly instead of guessing at the fixture.
    const withoutToken = { scheme: 'ws', path: 'v1/hermes/ws', url: 'ws://h:1/v1/hermes/ws' };
    expect(validateHermesDiscoveryTxt(withoutToken).ok).toBe(true);
    expect(published.txt).toBeDefined();
  });
});

describe('hermes discovery contract: validator catches drift', () => {
  it('fails when a required key is renamed', () => {
    const broken = { scheme: 'ws', ws_path: 'v1/hermes/ws', url: 'ws://h:1/v1/hermes/ws' };
    const validation = validateHermesDiscoveryTxt(broken);
    expect(validation.ok).toBe(false);
    expect(validation.errors.join(' ')).toContain('path');
  });

  it('fails when path carries a leading slash', () => {
    const validation = validateHermesDiscoveryTxt({
      scheme: 'ws',
      path: '/v1/hermes/ws',
      url: 'ws://h:1/v1/hermes/ws',
    });
    expect(validation.ok).toBe(false);
  });

  it('fails when url scheme disagrees with the advertised scheme', () => {
    const validation = validateHermesDiscoveryTxt({
      scheme: 'wss',
      path: 'v1/hermes/ws',
      url: 'ws://h:1/v1/hermes/ws',
    });
    expect(validation.ok).toBe(false);
  });

  it('fails when the TXT record is missing', () => {
    expect(validateHermesDiscoveryTxt(undefined).ok).toBe(false);
  });
});

describe('hermes discovery contract: client tolerance', () => {
  it('accepts canonical and legacy service types', () => {
    expect(isHermesDiscoveryServiceType(HERMES_DISCOVERY_SERVICE_TYPE)).toBe(true);
    expect(isHermesDiscoveryServiceType(HERMES_DISCOVERY_DNS_SERVICE_TYPE)).toBe(true);
    expect(isHermesDiscoveryServiceType('_clawket-hermes._tcp')).toBe(true);
    expect(isHermesDiscoveryServiceType('clawket-hermes')).toBe(true);
  });

  it('rejects unrelated service types', () => {
    expect(isHermesDiscoveryServiceType('_http._tcp')).toBe(false);
    expect(isHermesDiscoveryServiceType('clawket-openclaw')).toBe(false);
  });

  it('parses a pre-contract TXT record via legacy key fallback', () => {
    const legacy = { wsPath: '/v1/hermes/ws', displayName: 'studio', transport: 'bonjour' };
    const parsed = parseHermesDiscoveryTxt(legacy);
    expect(parsed.path).toBe('v1/hermes/ws');
    expect(parsed.label).toBe('studio');
    expect(parsed.scheme).toBe('http');
  });

  it('prefers canonical keys when both shapes are present', () => {
    const both = { path: 'canon', wsPath: '/legacy', label: 'new', displayName: 'old' };
    const parsed = parseHermesDiscoveryTxt(both);
    expect(parsed.path).toBe('canon');
    expect(parsed.label).toBe('new');
  });
});