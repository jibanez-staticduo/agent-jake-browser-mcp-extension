/**
 * One-click pairing destinations ("Emparejar con servidor").
 *
 * The StaticDuo defaults below are the fallback. A deployment supplies its own
 * destinations through the build-time `VITE_SETUP_INSTANCES` JSON instead of
 * editing this file, so the shipped bundle pairs with the operator's servers
 * (or none) rather than StaticDuo's NAS/Defend/Ari. An empty object `{}`
 * disables the section; absent or malformed input falls back to the defaults.
 */
export type SetupDestination = {
  name: string;
  origin: string;
  wsUrl: string;
  baseUrl: string;
  mcpUrl: string;
};

const DEFAULT_SETUP_INSTANCES: Record<string, SetupDestination> = {
  nas: {
    name: 'NAS',
    origin: 'https://agent-browser.staticduo.com',
    wsUrl: 'wss://agent-browser.staticduo.com/ws',
    baseUrl: 'https://litellm.staticduo.com/v1',
    mcpUrl: 'https://agentgateway.staticduo.com/jake/mcp',
  },
  defend: {
    name: 'Defend (Fedora)',
    origin: 'https://agent-browser.defend.tech',
    wsUrl: 'wss://agent-browser.defend.tech/ws',
    baseUrl: 'https://litellm.defend.tech/v1',
    mcpUrl: 'https://agentgateway.staticduo.com/jake-defend/mcp',
  },
  ari: {
    name: 'Ari',
    origin: 'https://opencode-ari.staticduo.com',
    wsUrl: 'wss://opencode-ari.staticduo.com/browser-ws',
    baseUrl: 'https://litellm.staticduo.com/v1',
    mcpUrl: 'https://agentgateway.staticduo.com/jake/mcp',
  },
};

function isValidDestination(value: unknown): value is SetupDestination {
  const d = value as Partial<SetupDestination> | null;
  return !!d && typeof d.name === 'string'
    && /^https:\/\//.test(d.origin ?? '') && /^wss?:\/\//.test(d.wsUrl ?? '')
    && typeof d.baseUrl === 'string' && typeof d.mcpUrl === 'string';
}

export function resolveSetupInstances(raw: string | undefined): Record<string, SetupDestination> {
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_SETUP_INSTANCES;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return DEFAULT_SETUP_INSTANCES; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return DEFAULT_SETUP_INSTANCES;
  const entries = Object.entries(parsed);
  // All-or-nothing: a half-valid list would pair to a wrong host, so any bad
  // entry falls back to the defaults rather than shipping a broken button.
  if (!entries.every(([, dest]) => isValidDestination(dest))) return DEFAULT_SETUP_INSTANCES;
  return Object.fromEntries(entries) as Record<string, SetupDestination>;
}

export const SETUP_INSTANCES: Record<string, SetupDestination> =
  resolveSetupInstances(import.meta.env.VITE_SETUP_INSTANCES);

export type SetupInstance = string;

export function isSetupInstance(value: unknown): value is SetupInstance {
  return typeof value === 'string' && Object.hasOwn(SETUP_INSTANCES, value);
}

export type SetupPairingInfo = {
  state: 'idle' | 'starting' | 'pending' | 'approved' | 'expired' | 'error';
  instance?: SetupInstance;
  error?: string;
};
