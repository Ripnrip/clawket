/**
 * Hermes mDNS discovery contract — v1 (single source of truth).
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Discovery broke once because the host (Clawket bridge) and the clients
 * (HermesKit `NearbyDiscoveryLogic`, `ClawketNearbyDiscoveryModule`,
 * `apps/mobile/src/services/nearbyDiscovery.ts`) each owned half of the same
 * wire contract, in different repos, with no shared artifact and no test that
 * spanned the seam. The host advertised `_clawket-hermes._tcp` with TXT keys
 * `{backend, transport, displayName, wsPath}`; every client browsed
 * `_hermes._tcp` and read `{scheme, path, url, label, token}`. Each half was
 * independently correct; together, discovery was a guaranteed no-op — and a
 * rename on either side silently disabled a shipped feature instead of failing
 * a build.
 *
 * The durable fix is this module plus its conformance test: one published
 * contract that BOTH sides import and assert against, so a rename fails CI.
 *
 *   contract = service type  +  TXT schema  +  a validator
 *
 * If you change anything here, you are changing a published interface. Update
 * `hermes-discovery-contract.test.ts` in the same change.
 */

/** Contract revision. Bump on any breaking change to type or TXT schema. */
export const HERMES_DISCOVERY_CONTRACT_VERSION = 1;

/**
 * Service type as handed to the mDNS publisher (bare, no `_tcp` suffix —
 * `bonjour-service` appends `.local`/`_tcp` itself).
 */
export const HERMES_DISCOVERY_SERVICE_TYPE = 'hermes';

/** The DNS-SD type a browser (or `dns-sd -B`) uses. */
export const HERMES_DISCOVERY_DNS_SERVICE_TYPE = '_hermes._tcp';

/**
 * Historical types that older clients may still browse. New hosts may
 * optionally dual-publish these; new clients MUST accept them (see
 * `isHermesDiscoveryServiceType`).
 */
export const LEGACY_DISCOVERY_SERVICE_TYPES: readonly string[] = [
  'clawket-hermes',
  '_clawket-hermes._tcp',
];

/** TXT keys every v1 advertisement MUST carry. */
export const REQUIRED_TXT_KEYS: readonly string[] = ['scheme', 'path', 'url'];

/** TXT keys a v1 advertisement MAY carry. */
export const OPTIONAL_TXT_KEYS: readonly string[] = ['token', 'label'];

/**
 * Pre-contract keys, still emitted for backwards compatibility. Clients must
 * tolerate these when the canonical key is absent.
 */
export const LEGACY_TXT_KEYS: readonly string[] = [
  'backend',
  'transport',
  'displayName',
  'wsPath',
  'claim',
];

export interface DiscoveryTxtParseResult {
  scheme: string;
  path: string;
  /** Explicit advertised URL, if the host supplied one. */
  url?: string;
  label: string;
  token?: string;
}

export interface DiscoveryTxtValidation {
  ok: boolean;
  errors: string[];
}

/**
 * Validate a TXT record against the v1 contract. Used by the host (conformance
 * test on its own emitted payload) and available to clients for logging.
 */
export function validateHermesDiscoveryTxt(
  txt: Record<string, string> | undefined,
): DiscoveryTxtValidation {
  const errors: string[] = [];
  if (!txt) return { ok: false, errors: ['TXT record is missing entirely'] };

  for (const key of REQUIRED_TXT_KEYS) {
    const value = txt[key];
    if (typeof value !== 'string' || value.length === 0) {
      errors.push(`missing required TXT key "${key}"`);
    }
  }

  const scheme = txt.scheme?.trim();
  if (scheme && !/^[a-z][a-z0-9+.-]*$/i.test(scheme)) {
    errors.push(`TXT "scheme" is not a valid URL scheme: ${JSON.stringify(scheme)}`);
  }

  const path = txt.path?.trim();
  if (path && path.startsWith('/')) {
    errors.push(`TXT "path" must not start with "/" (got ${JSON.stringify(path)})`);
  }

  const url = txt.url?.trim();
  if (url) {
    try {
      const parsed = new URL(url);
      if (scheme && parsed.protocol.replace(/:$/, '') !== scheme.toLowerCase()) {
        errors.push(`TXT "url" scheme ${parsed.protocol} disagrees with TXT "scheme" ${scheme}`);
      }
    } catch {
      errors.push(`TXT "url" is not a parseable URL: ${JSON.stringify(url)}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * True when `type` is a Hermes discovery service type — canonical or legacy.
 * Clients browse with this predicate so a host on either side of the contract
 * change is still discoverable.
 */
export function isHermesDiscoveryServiceType(type: string): boolean {
  const normalized = type.trim().toLowerCase();
  return (
    normalized === HERMES_DISCOVERY_SERVICE_TYPE ||
    normalized === HERMES_DISCOVERY_DNS_SERVICE_TYPE ||
    LEGACY_DISCOVERY_SERVICE_TYPES.includes(normalized)
  );
}

/**
 * Tolerant TXT parser: prefers the canonical v1 keys and falls back to the
 * pre-contract keys, so an old host is still parseable by a new client. This is
 * the function clients should use; `validateHermesDiscoveryTxt` is the strict
 * form used to police the host.
 */
export function parseHermesDiscoveryTxt(
  txt: Record<string, string> | undefined,
): DiscoveryTxtParseResult {
  const record = txt ?? {};
  const scheme = (record.scheme ?? 'http').trim().toLowerCase();
  const rawPath = record.path ?? record.wsPath ?? '';
  const path = rawPath.trim().replace(/^\/+|\/+$/g, '');
  const url = record.url?.trim() || undefined;
  const label = (record.label ?? record.displayName ?? '').trim();
  const token = record.token?.trim() || undefined;

  return { scheme, path, ...(url ? { url } : {}), label, ...(token ? { token } : {}) };
}