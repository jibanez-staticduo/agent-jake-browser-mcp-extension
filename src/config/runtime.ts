/**
 * Runtime server configuration.
 *
 * Build-time CONFIG (VITE_WS_*) remains the fallback, but the server URL and
 * the auth token can be overridden at runtime from the popup and are
 * persisted in chrome.storage.local under the F-Multi / F-Descarga contract
 * keys:
 *   ajb.serverUrl     full ws(s)://host[:port][/path] entered by the user (S2)
 *   ajb.token         token obtained via pairing or typed by the user
 *   ajb.label         manual name for this device/browser
 *   ajb.connectionId  persistent UUID that identifies this browser install
 *   ajb.pairCode      pending pairing with its endpoint, revision and expiry
 *
 * A packaged `config.json` at the extension root (injected by the server when
 * it builds the download zip) sits between those two levels. Full precedence:
 *   1. ajb.serverUrl in chrome.storage.local  (manual override / pairing)
 *   2. config.json in the package            ({"version":1,"wsUrl":"wss://..."})
 *   3. build-time VITE_WS_* defaults
 * Any missing/invalid config.json falls back silently to level 3.
 */

import { CONFIG } from '@/types/config';
import { parseInstallInstance, type InstallInstance } from '@/background/update-package';

export const STORAGE_KEYS = {
  serverUrl: 'ajb.serverUrl',
  token: 'ajb.token',
  tokenUrl: 'ajb.tokenUrl',
  serverRevision: 'ajb.serverRevision',
  label: 'ajb.label',
  connectionId: 'ajb.connectionId',
  pairCode: 'ajb.pairCode',
  /** 'manual' when a person typed the URL; 'deployment' when the bootstrap filled it from the server. */
  serverUrlSource: 'ajb.serverUrlSource',
} as const;

export interface ParsedServerUrl {
  secure: boolean;
  hostname: string;
  port: number;
  /** Normalised path: '' or '/something' (never a bare '/'). */
  path: string;
}

export interface RuntimeServerConfig extends ParsedServerUrl {
  scheme: 'ws' | 'wss';
  /** Auth token for the effective endpoint. */
  token: string;
  /** Manual device/browser name; optional for older runtime fixtures. */
  label?: string;
  /** Persistent per-install UUID (always present). */
  connectionId: string;
  /** Where host/port/path came from. */
  source: ServerConfigSource;
  /** True when host/port/path come from ajb.serverUrl (source === 'manual'). */
  fromStorage: boolean;
}

export type ServerConfigSource = 'manual' | 'config.json' | 'build';
export interface BundleInstallConfig { server: ParsedServerUrl; installInstance?: InstallInstance }

function storageGet(keys: string[]): Promise<Record<string, unknown>> {
  return chrome.storage.local.get(keys) as Promise<Record<string, unknown>>;
}

function storageSet(items: Record<string, unknown>): Promise<void> {
  return chrome.storage.local.set(items);
}

function storageRemove(keys: string[]): Promise<void> {
  return chrome.storage.local.remove(keys);
}

/**
 * Parse a user-typed server URL. Accepts ws(s):// and http(s):// schemes;
 * a bare host (no scheme) is treated as secure (wss) so remote installs do
 * not silently downgrade. Returns null when the value is unusable.
 */
export function parseWsUrl(raw: string): ParsedServerUrl | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;

  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `wss://${trimmed}`;

  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }

  let secure: boolean;
  switch (url.protocol) {
    case 'ws:': secure = false; break;
    case 'wss:': secure = true; break;
    case 'http:': secure = false; break;
    case 'https:': secure = true; break;
    default: return null;
  }

  if (!url.hostname) return null;

  const port = url.port
    ? Number(url.port)
    : secure ? 443 : 80;
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;

  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');

  return { secure, hostname: url.hostname, port, path };
}

/**
 * Parsed `config.json` shipped inside the extension package (the server
 * injects it when serving /download). Loaded once per service-worker
 * lifetime; any problem (missing file, bad JSON, wrong version, invalid
 * wsUrl) resolves to null and the caller silently falls through.
 */
export const BUNDLE_CONFIG_FILE = 'config.json';

let bundleConfigCache: Promise<ParsedServerUrl | null> | null = null;

async function fetchBundleConfig(): Promise<ParsedServerUrl | null> {
  const config = await fetchBundleInstallConfig();
  return config && config !== 'invalid' ? config.server : null;
}

export async function fetchBundleInstallConfig(): Promise<BundleInstallConfig | 'invalid' | null> {
  try {
    const response = await fetch(chrome.runtime.getURL(BUNDLE_CONFIG_FILE));
    // Missing extension resources may surface as an error status or as an
    // opaque synthesized page; json() then throws and we catch below.
    if (response.status && response.status >= 400) return null;
    let raw: { version?: unknown; wsUrl?: unknown; installInstance?: unknown };
    try { raw = await response.json() as typeof raw; } catch { return 'invalid'; }
    if (!raw || typeof raw !== 'object') return 'invalid';
    if (raw.version !== 1) return 'invalid';
    if (typeof raw.wsUrl !== 'string') return 'invalid';
    const installInstance = parseInstallInstance(raw.installInstance);
    if (installInstance === null) return 'invalid';
    const trimmed = raw.wsUrl.trim();
    // The embedded config must be an explicit ws/wss URL — no bare hosts.
    if (!/^wss?:\/\//i.test(trimmed)) return 'invalid';
    const server = parseWsUrl(trimmed);
    return server ? { server, ...(installInstance ? { installInstance } : {}) } : 'invalid';
  } catch {
    return null;
  }
}

let bundleInstallConfigCache: Promise<BundleInstallConfig | 'invalid' | null> | null = null;
export function loadBundleInstallConfig(): Promise<BundleInstallConfig | 'invalid' | null> {
  if (!bundleInstallConfigCache) bundleInstallConfigCache = fetchBundleInstallConfig();
  return bundleInstallConfigCache;
}

/**
 * Cached load of the packaged config.json (promise memoised for the SW
 * lifetime, including negative results). Exported for diagnostics/tests.
 */
export function loadBundleConfig(): Promise<ParsedServerUrl | null> {
  if (!bundleConfigCache) {
    bundleConfigCache = fetchBundleConfig();
  }
  return bundleConfigCache;
}

/**
 * Ensure the persistent per-install connection UUID exists and return it.
 */
let connectionIdRequest: Promise<string> | undefined;

export function ensureConnectionId(): Promise<string> {
  if (!connectionIdRequest) {
    connectionIdRequest = loadOrCreateConnectionId().finally(() => { connectionIdRequest = undefined; });
  }
  return connectionIdRequest;
}

async function loadOrCreateConnectionId(): Promise<string> {
  const stored = await storageGet([STORAGE_KEYS.connectionId]);
  const existing = stored[STORAGE_KEYS.connectionId];
  if (typeof existing === 'string' && existing.length > 0) {
    return existing;
  }

  const id = crypto.randomUUID();
  await storageSet({ [STORAGE_KEYS.connectionId]: id });
  return id;
}

function withScheme(base: ParsedServerUrl): ParsedServerUrl & Pick<RuntimeServerConfig, 'scheme'> {
  return { ...base, scheme: base.secure ? 'wss' : 'ws' };
}

const buildEndpoint = withScheme({
  secure: CONFIG.WS_SECURE,
  hostname: CONFIG.WS_HOST,
  port: CONFIG.WS_PORT,
  path: CONFIG.WS_PATH ? `/${CONFIG.WS_PATH.replace(/^\/+/, '').replace(/\/+$/, '')}` : '',
});
const canonicalBuildEndpoint = parseWsUrl(buildDisplayUrl(buildEndpoint));
const buildServer = canonicalBuildEndpoint ? withScheme(canonicalBuildEndpoint) : buildEndpoint;

/** Resolve the endpoint from the caller's stored URL without reading or writing storage. */
export async function resolveServer(rawUrl: string) {
  const manual = parseWsUrl(rawUrl);
  if (manual) return { ...withScheme(manual), source: 'manual' as const };
  const bundle = await loadBundleConfig();
  if (bundle) return { ...withScheme(bundle), source: 'config.json' as const };
  return { ...buildServer, source: 'build' as const };
}

/**
 * Decide the server URL a deployment should supply, or null to leave things as they are.
 *
 * Pure: the caller reads storage, derives the origin from the baked feed URL and fetches the
 * server's wsUrl, then passes the outcome here. The deployment owns its server URL (the value its
 * server answers `/connections` with, the same one config.json carries); this only fills or refreshes
 * it when the install has no URL of its own — never over a manual URL, never over a packaged
 * config.json. A build with no feed URL (dev) stays on the local-only default.
 */
export function resolveDeploymentUrl(opts: {
  hasManual: boolean;
  hasBundleConfig: boolean;
  source: unknown;
  allowRefresh: boolean;
  latestUrl: string;
  fetchedWsUrl: unknown;
  currentUrl: string;
}): string | null {
  const fromDeployment = opts.source === 'deployment';
  if (!fromDeployment && opts.hasManual) return null;
  // A URL the deployment set is refreshed only on install/update, never on every service-worker
  // start — that would be polling the server on each wake.
  if (fromDeployment && !opts.allowRefresh) return null;
  if (!fromDeployment && !opts.hasManual && opts.hasBundleConfig) return null;
  if (!opts.latestUrl) return null;
  const ws = opts.fetchedWsUrl;
  if (typeof ws !== 'string' || !parseWsUrl(ws)) return null;
  if (ws === opts.currentUrl) return null;
  return ws;
}

function deploymentOrigin(latestUrl: string): string | null {
  if (!latestUrl) return null;
  try { return new URL(latestUrl).origin; } catch { return null; }
}

/**
 * Point this browser at the deployment's server when it has no URL of its own.
 *
 * A build shipped without config.json and without a manual URL would otherwise fall to the
 * local-only default and never recover (the 426 on a fresh install). The deployment's own server —
 * the one that published the update feed — is the source of truth for its wsUrl, the same value
 * config.json carries, read live. Opt-in: only runs when the operator baked VITE_LATEST_URL.
 *
 * Called on service-worker start (fill only) and on install/update (refresh too): a self-update ends
 * in chrome.runtime.reload(), which fires neither onInstalled nor onStartup, so the startup fill is
 * what recovers a browser that lost its config on an update. refresh=true (install/update) also
 * re-reads a URL the deployment set itself; startup leaves it alone so it never polls the server.
 * shortcut: a bootstrapped URL is refreshed on install/update, not on a live config edit; to move
 * browsers without a re-publish, change the feed and let them update.
 */
export async function bootstrapServerUrlFromDeployment(opts: { refresh?: boolean } = {}): Promise<boolean> {
  const stored = await storageGet([STORAGE_KEYS.serverUrl, STORAGE_KEYS.serverUrlSource]);
  const currentUrl = typeof stored[STORAGE_KEYS.serverUrl] === 'string' ? (stored[STORAGE_KEYS.serverUrl] as string) : '';
  const hasManual = currentUrl.trim() !== '';
  const source = stored[STORAGE_KEYS.serverUrlSource];
  const fromDeployment = source === 'deployment';
  // Decide before fetching so a well-configured browser does no network on each service-worker wake.
  if (!fromDeployment && hasManual) return false;
  if (fromDeployment && !opts.refresh) return false;
  if (!hasManual && (await loadBundleConfig()) !== null) return false;
  const origin = deploymentOrigin(CONFIG.LATEST_URL);
  if (!origin) return false;
  let fetchedWsUrl: unknown = null;
  try {
    const res = await fetch(`${origin}/connections`, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    if (res.ok) fetchedWsUrl = (await res.json() as { wsUrl?: unknown }).wsUrl;
  } catch {
    return false;
  }
  const wsUrl = resolveDeploymentUrl({
    hasManual, hasBundleConfig: false, source, allowRefresh: opts.refresh === true,
    latestUrl: CONFIG.LATEST_URL, fetchedWsUrl, currentUrl,
  });
  if (!wsUrl) return false;
  await storageSet({ [STORAGE_KEYS.serverUrl]: wsUrl, [STORAGE_KEYS.serverUrlSource]: 'deployment' });
  return true;
}

/** Read the server and its editable fields from one storage snapshot. */
export async function getServerSettings() {
  const stored = await storageGet([
    STORAGE_KEYS.serverUrl, STORAGE_KEYS.token, STORAGE_KEYS.tokenUrl, STORAGE_KEYS.serverRevision,
    STORAGE_KEYS.label, STORAGE_KEYS.connectionId,
  ]);
  const storedUrl = stored[STORAGE_KEYS.serverUrl];
  const storedServerUrl = typeof storedUrl === 'string' ? storedUrl : '';
  const server = await resolveServer(storedServerUrl);
  const effectiveUrl = buildDisplayUrl(server);
  const rawToken = stored[STORAGE_KEYS.token];
  const tokenUrl = stored[STORAGE_KEYS.tokenUrl];
  const storedToken = typeof rawToken === 'string' && tokenUrl === effectiveUrl ? rawToken : '';
  const hasUnboundToken = typeof rawToken === 'string' && rawToken.length > 0 && (typeof tokenUrl !== 'string' || !tokenUrl);
  const buildToken = effectiveUrl === buildDisplayUrl(buildServer) ? CONFIG.WS_TOKEN : '';
  const token = typeof rawToken !== 'string' || hasUnboundToken ? buildToken : storedToken;

  const storedId = stored[STORAGE_KEYS.connectionId];
  const connectionId = typeof storedId === 'string' && storedId ? storedId : await ensureConnectionId();
  const revision = stored[STORAGE_KEYS.serverRevision];

  const config: RuntimeServerConfig = {
    ...server,
    token,
    label: normalizeLabel(stored[STORAGE_KEYS.label]),
    connectionId,
    fromStorage: server.source === 'manual',
  };
  return {
    config, effectiveUrl, storedServerUrl, storedToken,
    serverRevision: typeof revision === 'string' ? revision : null,
    hasUnboundToken,
  };
}

export async function getEffectiveConfig(): Promise<RuntimeServerConfig> {
  return (await getServerSettings()).config;
}

/** Called under updateSettings so the caller's snapshot stays current through the write. */
export async function writeServerSettings(
  previous: Awaited<ReturnType<typeof getServerSettings>>,
  changes: { serverUrl?: string; token?: string; label?: string },
) {
  const { serverUrl, token, label } = changes;
  const values: Record<string, unknown> = {};
  const effectiveUrl = serverUrl === undefined ? previous.effectiveUrl : buildDisplayUrl(await resolveServer(serverUrl));
  let { serverRevision } = previous;
  if (serverUrl !== undefined || token !== undefined) {
    serverRevision = crypto.randomUUID();
    values[STORAGE_KEYS.serverRevision] = serverRevision;
  }
  if (serverUrl !== undefined) {
    values[STORAGE_KEYS.serverUrl] = serverUrl;
    // A save from the popup is a person's choice: it wins over the deployment bootstrap for good.
    values[STORAGE_KEYS.serverUrlSource] = 'manual';
  }
  if (token !== undefined) {
    values[STORAGE_KEYS.token] = token;
    values[STORAGE_KEYS.tokenUrl] = effectiveUrl;
  }
  if (label !== undefined) values[STORAGE_KEYS.label] = normalizeLabel(label);
  if (Object.keys(values).length) await storageSet(values);
  return { serverRevision, effectiveUrl };
}

/**
 * Save (or clear, with '' / null) the runtime server URL override.
 */
export async function setServerUrl(url: string | null): Promise<void> {
  const trimmed = (url ?? '').trim();
  if (!trimmed) {
    await storageRemove([STORAGE_KEYS.serverUrl]);
    return;
  }
  await storageSet({ [STORAGE_KEYS.serverUrl]: trimmed });
}

/**
 * Save an explicit token. '' is a real value: it clears the token (open LAN)
 * rather than falling back to the build default. Pass null to remove the
 * override entirely and fall back to CONFIG.WS_TOKEN.
 */
export async function setToken(token: string | null, boundUrl?: string): Promise<void> {
  if (token === null) {
    await storageRemove([STORAGE_KEYS.token, STORAGE_KEYS.tokenUrl]);
    return;
  }
  await storageSet({
    [STORAGE_KEYS.token]: token,
    [STORAGE_KEYS.tokenUrl]: boundUrl ?? (await getServerSettings()).effectiveUrl,
    [STORAGE_KEYS.serverRevision]: crypto.randomUUID(),
  });
}

/** Remove control characters and bound the manual connection name. */
export function normalizeLabel(label: unknown): string {
  return typeof label === 'string'
    ? label.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 128)
    : '';
}

export async function setLabel(label: string | null): Promise<void> {
  const normalized = normalizeLabel(label);
  if (!normalized) {
    await storageRemove([STORAGE_KEYS.label]);
    return;
  }
  await storageSet({ [STORAGE_KEYS.label]: normalized });
}

/**
 * WebSocket endpoint for a config: scheme://host[:port]/path with the
 * handshake query `token` / `label` (when set) and `connectionId`, URL-encoded.
 */
export function buildWsUrl(cfg: RuntimeServerConfig): string {
  const defaultPort = cfg.secure ? 443 : 80;
  const portSuffix = cfg.port === defaultPort ? '' : `:${cfg.port}`;
  const params = new URLSearchParams();
  if (cfg.token) params.set('token', cfg.token);
  params.set('connectionId', cfg.connectionId);
  const label = normalizeLabel(cfg.label);
  if (label) params.set('label', label);
  return `${cfg.scheme}://${cfg.hostname}${portSuffix}${cfg.path}?${params.toString()}`;
}

/** Endpoint without the handshake query, for display in the popup. */
export function buildDisplayUrl(cfg: ParsedServerUrl & Pick<RuntimeServerConfig, 'scheme'>): string {
  const defaultPort = cfg.secure ? 443 : 80;
  const portSuffix = cfg.port === defaultPort ? '' : `:${cfg.port}`;
  return `${cfg.scheme}://${cfg.hostname}${portSuffix}${cfg.path}`;
}

/**
 * HTTP(S) origin paired with a WS config (wss→https, ws→http), used for the
 * /pair/* endpoints and the download page.
 */
export function httpOrigin(cfg: RuntimeServerConfig): string {
  const scheme = cfg.secure ? 'https' : 'http';
  const defaultPort = cfg.secure ? 443 : 80;
  const portSuffix = cfg.port === defaultPort ? '' : `:${cfg.port}`;
  return `${scheme}://${cfg.hostname}${portSuffix}`;
}

/** Public capability check; null means a WS-only listener has no auth metadata. */
export async function serverRequiresToken(cfg: RuntimeServerConfig): Promise<boolean | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`${httpOrigin(cfg)}/connections`, {
      signal: controller.signal,
      cache: 'no-store',
    });
    // Dedicated WS listeners answer plain HTTP with 426. Let their handshake
    // enforce authentication; network failures and other HTTP errors still fail.
    if (response.status === 426) return null;
    if (!response.ok) throw new Error(`Server capability check failed: HTTP ${response.status}`);
    const body = await response.json() as { authEnabled?: unknown };
    if (typeof body?.authEnabled !== 'boolean') {
      throw new Error('Server capability check returned no authentication status');
    }
    return body.authEnabled;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Server capability check')) throw error;
    throw new Error('Server capability check failed: server unavailable or invalid response');
  } finally {
    clearTimeout(timeout);
  }
}

/** Whether the server URL currently comes from the user-editable override. */
export async function hasStoredServerUrl(): Promise<boolean> {
  const stored = await storageGet([STORAGE_KEYS.serverUrl]);
  return typeof stored[STORAGE_KEYS.serverUrl] === 'string'
    && (stored[STORAGE_KEYS.serverUrl] as string).trim() !== '';
}
