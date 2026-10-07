import type { EventEmitter } from 'node:events';

import {
  HERMES_DISCOVERY_SERVICE_TYPE,
  validateHermesDiscoveryTxt,
} from './hermes-discovery-contract.js';

export interface BonjourService {
  name: string;
  type: string;
  port: number;
  host?: string;
  txt?: Record<string, string>;
  stop: (callback?: () => void) => void;
}

export interface BonjourOptions {
  /** Bridge HTTP host (without scheme). */
  host: string;
  /** Bridge HTTP port. */
  port: number;
  /** Bridge WebSocket path (e.g. `/v1/hermes/ws`). */
  wsPath: string;
  /** Optional auth token advertised in TXT record. */
  token?: string;
  /** Backend kind (e.g. `hermes`, `openclaw`, `agentzero`). */
  backend?: string;
  /** Transport kind (e.g. `local`, `tailscale`, `bonjour`). */
  transport?: string;
  /** Display name shown in discovery browsers. */
  displayName?: string;
  /** Service type override; default `_hermes._tcp` for the Hermes backend. */
  serviceType?: string;
  /** URL scheme advertised in the TXT record; default `ws`. */
  scheme?: string;
  /** How many seconds between mDNS probes; default 5000. */
  probeInterval?: number;
}

export interface BonjourAdvertiser {
  start(): Promise<void>;
  stop(): Promise<void>;
  getService(): BonjourService | null;
}

/**
 * Factory for the mDNS advertiser. Accepts a lazy importer so tests can inject
 * a mock bonjour service without pulling the real dependency.
 */
export function createBonjourAdvertiser(
  options: BonjourOptions,
  bonjourFactory: () => unknown = defaultBonjourFactory,
): BonjourAdvertiser {
  let service: BonjourService | null = null;

  return {
    async start() {
      if (service) return;
      const bonjour = await bonjourFactory() as {
        publish: (opts: {
          name: string;
          type: string;
          port: number;
          host?: string;
          txt?: Record<string, string>;
        }) => BonjourService;
      };
      const backend = options.backend ?? 'hermes';
      const type = options.serviceType ?? buildBonjourServiceType(backend);
      const displayName = options.displayName;
      const wsPath = (options.wsPath ?? '/v1/hermes/ws').replace(/^\/+/, '');
      const scheme = (options.scheme?.trim() || 'ws') as string;
      const tokenQuery = options.token ? `?token=${encodeURIComponent(options.token)}` : '';
      const bridgeUrl = `${scheme}://${options.host}:${options.port}/${wsPath}${tokenQuery}`;
      const txt: Record<string, string> = {
        // Client contract — see hermes-discovery-contract.ts. These keys are
        // validated by hermes-discovery-contract.test.ts and read by
        // HermesKit's NearbyDiscoveryLogic (macOS/iOS) and
        // apps/mobile/src/services/nearbyDiscovery.ts. A rename here silently
        // turns discovery into a no-op, which is why the conformance test exists.
        scheme,
        path: wsPath,
        url: bridgeUrl,
        ...(options.token ? { token: options.token } : {}),
        ...(displayName ? { label: displayName } : {}),
        // Legacy keys kept so older browsers keep working.
        backend,
        transport: options.transport ?? 'bonjour',
        ...(displayName ? { displayName } : {}),
        wsPath: options.wsPath ?? '/v1/hermes/ws',
      };
      // Self-police the published contract: if this ever fails, the host is
      // advertising something clients will not understand. The conformance test
      // in hermes-discovery-contract.test.ts asserts this stays green.
      const contract = validateHermesDiscoveryTxt(txt);
      if (!contract.ok) {
        console.warn(
          `[bonjour] advertisement violates the Hermes discovery contract: ${contract.errors.join('; ')}`,
        );
      }
      service = bonjour.publish({
        name: options.displayName
          ? `${options.displayName} @ ${options.host}:${options.port}`
          : `Clawket Hermes @ ${options.host}:${options.port}`,
        type,
        port: options.port,
        host: options.host,
        txt,
      });
    },

    async stop() {
      if (!service) return;
      const current = service;
      service = null;
      await new Promise<void>((resolve) => current.stop(() => resolve()));
    },

    getService() {
      return service;
    },
  };
}

async function defaultBonjourFactory(): Promise<unknown> {
  const { default: Bonjour } = await import('bonjour-service');
  return new Bonjour();
}

/**
 * Build the canonical Bonjour service type for a backend.
 */
export function buildBonjourServiceType(backend: string): string {
  const normalized = backend.toLowerCase().replace(/[^a-z0-9-]/g, '');
  // Hermes hosts advertise the documented `_hermes._tcp` type that every
  // Clawket/Hermes discovery client browses (HermesKit NearbyDiscoveryLogic,
  // ClawketNearbyDiscoveryModule, nearbyDiscovery.ts). Other backends stay
  // namespaced so they cannot collide with that contract.
  return normalized === 'hermes' ? HERMES_DISCOVERY_SERVICE_TYPE : `clawket-${normalized}`;
}

/**
 * Parse a discovered Bonjour service into the fields the Clawket app expects.
 */
export function parseBonjourService(service: BonjourService): {
  host: string;
  port: number;
  type: string;
  txt: Record<string, string>;
  displayName: string;
} {
  return {
    host: service.host ?? service.name,
    port: service.port,
    type: service.type,
    txt: service.txt ?? {},
    displayName: service.txt?.displayName ?? service.name,
  };
}
