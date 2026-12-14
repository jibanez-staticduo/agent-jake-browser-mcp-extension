import { PrivateFill } from './private-fill';
/**
 * Manages the tabs the agent drives. Each tab holds its own debugger session and its own state:
 * two sessions working in different tabs never touch each other (INFRA-907).
 */

import { log, isSecretLogging } from '@/utils/logger';
import { AgentWindows } from './agent-windows';
import { logDebuggerDetachFailure } from './debugger-diagnostics';
import { logTab, logError } from './activity-log';
import type { TabInfo } from '@/types/messages';
import { DEBUGGER, TIMEOUTS } from '@/constants';
import { PageEventLog } from './page-events';
import { passkeysForHost, rpIdMatchesHost, savePasskeys, summarize, type PasskeySummary, type StoredPasskey } from './passkey-vault';
import { captureTopBand, findUsePasskeyButton, ONEPASSWORD_CLICK_HOST, ONEPASSWORD_PROMPT_ELEMENT, type PromptPoint } from './onepassword-prompt';

type DetectedPopup = TabInfo & { openerTabId: number; sourceFrameId: number; privatePopupEligible: boolean };

/**
 * Runs in every document of a controlled tab (see installWebAuthnGuard). Pins
 * navigator.credentials.get/create to CredentialsContainer.prototype — Chrome's own
 * implementation, which a page-world override leaves untouched — so the call reaches the
 * virtual authenticator. The PublicKeyCredential capability checks are pinned too while they
 * are still native.
 *
 * In a document that was already loaded when we got there (a popup, a tab the agent switches
 * to, a cross-site iframe), 1Password has usually made its own get/create non-configurable
 * first. Then the page gets a stand-in container instead: navigator.credentials (a
 * configurable getter on Navigator.prototype) returns an object whose methods run Chrome's
 * implementation on the real container. Idempotent per document.
 *
 * Self-contained on purpose: it is serialized for CDP and injected with chrome.scripting.
 */
export function pinWebAuthn(): void {
  const mark = Symbol.for('agent-jake.webauthn-pinned');
  const nav = window.navigator;
  const creds = nav && (nav.credentials as CredentialsContainer & Record<PropertyKey, unknown>);
  const proto = window.CredentialsContainer && CredentialsContainer.prototype;
  if (!creds || !proto || creds[mark]) return;
  const methods = proto as unknown as Record<string, unknown>;
  for (const name of ['get', 'create']) {
    const native = methods[name];
    try {
      Object.defineProperty(creds, name, { configurable: false, enumerable: true, get: () => native, set: () => {} });
    } catch (_) { /* already non-configurable: the stand-in below takes over */ }
  }
  if (creds.get !== proto.get || creds.create !== proto.create) {
    const standIn = Object.create(proto) as Record<PropertyKey, unknown>;
    for (const name of ['get', 'create', 'store', 'preventSilentAccess']) {
      const native = methods[name];
      if (typeof native !== 'function') continue;
      const call = { [name](...args: unknown[]) { return native.apply(creds, args); } }[name];
      Object.defineProperty(standIn, name, { enumerable: true, value: call });
    }
    Object.defineProperty(standIn, mark, { value: true });
    try {
      Object.defineProperty(nav, 'credentials', { configurable: false, enumerable: true, get: () => standIn });
    } catch (_) { /* navigator.credentials itself is taken: nothing more we can do here */ }
  }
  const pkc = window.PublicKeyCredential as unknown as Record<string, unknown> | undefined;
  if (pkc) {
    for (const name of ['isUserVerifyingPlatformAuthenticatorAvailable', 'isConditionalMediationAvailable', 'getClientCapabilities']) {
      const fn = pkc[name];
      if (typeof fn === 'function' && /\[native code\]/.test(Function.prototype.toString.call(fn))) {
        try { Object.defineProperty(pkc, name, { configurable: false, writable: false, value: fn }); } catch (_) { /* taken */ }
      }
    }
  }
  Object.defineProperty(creds, mark, { value: true });
}

export const WEBAUTHN_PIN_SCRIPT = `(${pinWebAuthn.toString()})();`;

/** The guard: holds no credential, verifies no user, answers without user presence. */
const GUARD_AUTHENTICATOR = {
  protocol: 'ctap2',
  transport: 'usb',
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: false,
  automaticPresenceSimulation: true,
} as const;

/** For one passkey ceremony only: a platform authenticator that verifies the user. */
const CEREMONY_AUTHENTICATOR = {
  protocol: 'ctap2',
  transport: 'internal',
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
} as const;

/** Under the server's 30 s request timeout, with room for the click itself. */
export const PASSKEY_CEREMONY_TIMEOUT_MS = 20_000;
const PASSKEY_POLL_MS = 250;
/** A sign-in is over when the URL has not moved for this long and the tab is complete (INFRA-374). */
const PASSKEY_LAND_QUIET_MS = 2_000;
/** Extra room after the deadline for a redirect chain to settle before we call it landed anyway. */
const PASSKEY_LAND_CAP_MS = 15_000;
/** How long 1Password gets to show its «Use passkey» prompt after the site's button (INFRA-374). */
const PASSKEY_PROMPT_WAIT_MS = 10_000;
/** captureVisibleTab allows two calls a second. */
const PASSKEY_PROMPT_POLL_MS = 500;

/** The URL as it is reported: a query string can carry a single-use token, and it is nobody's business. */
function withoutQueryAndFragment(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch (_) {
    return '';
  }
}

export type PasskeyMode = 'enroll' | 'use';

/** Whose passkey signs: the agent's own vault (INFRA-585) or 1Password's (INFRA-374). */
export type PasskeySource = 'agent' | '1password';

export interface PasskeyCeremonyOptions {
  source?: PasskeySource;
  /** For source "1password": the rpIds the server allows. The tab host must be one, or a subdomain of one. */
  rpIds?: string[];
  /**
   * For source "1password", between the reload and the click: the refs of the old document are
   * gone with it, so the handler finds the button again here and points the click at it (INFRA-374).
   */
  afterReload?: () => Promise<void>;
  /** Call fence: do not trigger a late reload after the MCP request has been cut. */
  signal?: AbortSignal;
}

export interface PasskeyOutcome {
  mode: PasskeyMode;
  host: string;
  /** completed: the site created (enroll) or used (use) a credential; timeout: it never asked. */
  ceremony: 'completed' | 'timeout';
  passkeys: PasskeySummary[];
  /** Only when putting the guard back failed twice: the tab must not browse on. */
  guardRestored?: false;
  /** Only for a 1Password ceremony (INFRA-374): the key never comes back, so there are no passkeys to list. */
  source?: PasskeySource;
  rpId?: string;
  /** Only for a 1Password ceremony: where the tab ended up, without query or fragment. */
  landedOn?: string;
  /** Only for a 1Password ceremony: the x86's native host clicked 1Password's prompt (INFRA-1171, condition 2). */
  osClick?: boolean;
}

interface CdpCredential {
  credentialId: string;
  isResidentCredential: boolean;
  rpId?: string;
  privateKey: string;
  userHandle?: string;
  signCount: number;
}

/**
 * The TabManager as one tool call sees it: pinned to the call's tab, so a handler never chooses a
 * tab and cannot act on the one another session is driving (INFRA-907). The pinned methods are the
 * ones that used to read the single connected tab; the rest take a tab id explicitly, as always.
 */
export type PinnedMethodName =
  | 'sendDebuggerCommand' | 'waitForDebuggerEvent' | 'beginFileChooser' | 'endFileChooser'
  | 'startNewTabDetection' | 'stopNewTabDetection' | 'beginPopupGesture' | 'endPopupGesture' | 'runPasskeyCeremony' | 'closeTab'
  | 'sendTabToBack' | 'reapplyLiveConnectionUi' | 'isAutoAttached';

export interface CallTab extends Omit<TabManager, PinnedMethodName | 'markDebuggerDetached' | 'reattachDebugger'> {
  /** The tab of this call: the one the server named, or the tab in front bound as the user's own. */
  tabId(): Promise<number>;
  /** The tab the server named, without binding anything: null when the call names none. */
  routedTabId(): number | null;
  /** The tab already chosen for this call, or null while nothing has been resolved (never binds one). */
  currentTabId(): number | null;
  sendDebuggerCommand<T>(method: string, params?: Record<string, unknown>, timeout?: number): Promise<T>;
  waitForDebuggerEvent<T = Record<string, unknown>>(method: string, timeout?: number, signal?: AbortSignal): Promise<T>;
  beginFileChooser(): void;
  endFileChooser(): void;
  startNewTabDetection(): void;
  beginPopupGesture(): void;
  endPopupGesture(): void;
  stopNewTabDetection(): DetectedPopup | null;
  runPasskeyCeremony<T>(mode: PasskeyMode, action: () => Promise<T>, options?: PasskeyCeremonyOptions): Promise<{ result: T; passkey: PasskeyOutcome }>;
  closeTab(tabId?: number): Promise<number>;
  sendTabToBack(tabId?: number): Promise<number | null>;
  reapplyLiveConnectionUi(): Promise<void>;
  isAutoAttached(): boolean;
}

/**
 * Chrome refuses every debugger command on a tab that holds a frame of ANOTHER extension
 * ("Cannot access a chrome-extension:// URL of different extension"). Password managers
 * inject exactly that: 1Password's inline autofill menu is a chrome-extension:// iframe that
 * appears on any login page with a saved item, and from then on click/type/evaluate all fail.
 * Removing those frames from the DOM lifts the block; the manager re-creates them on the
 * next focus, so nothing of theirs breaks.
 */
export const FOREIGN_EXTENSION_FRAME_ERROR = 'different extension';

/** chrome.debugger.sendCommand that lifts a foreign-extension-frame block once and retries. */
async function sendCommandLiftingForeignFrames(tabId: number, method: string, params?: { [key: string]: unknown }): Promise<unknown> {
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (error) {
    if (!((error as Error).message ?? '').includes(FOREIGN_EXTENSION_FRAME_ERROR)) throw error;
    await purgeForeignExtensionFrames(tabId).catch(() => 0);
    return chrome.debugger.sendCommand({ tabId }, method, params);
  }
}

/**
 * Tabs in a 1Password ceremony (INFRA-374). When 1Password's «Use passkey» prompt comes in,
 * Chrome drops our debugger, and getting it back purges the foreign frames: the prompt went with
 * them and 1Password was left waiting on a UI that no longer existed (measured 05-11). In these
 * tabs the purge spares that one element; the ceremony purges it itself when it is over.
 */
const onePasswordCeremonyTabs = new Set<number>();

export async function purgeForeignExtensionFrames(tabId: number): Promise<number> {
  // Not allFrames: that includes the foreign extension frame itself, and injecting there fails
  // the whole call with the very error we are trying to lift. Web frames only.
  const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
  const frameIds = frames.filter((f) => /^(https?|file):/.test(f.url)).map((f) => f.frameId);
  if (!frameIds.length) return 0;
  const results = await chrome.scripting.executeScript({
    target: { tabId, frameIds },
    injectImmediately: true, // see setLiveConnectionCloseGuard
    args: [chrome.runtime.id, onePasswordCeremonyTabs.has(tabId) ? ONEPASSWORD_PROMPT_ELEMENT : ''],
    func: (ownId: string, spare: string) => {
      let removed = 0;
      const foreign = (src: string) => src.startsWith('chrome-extension://') && !src.startsWith(`chrome-extension://${ownId}/`);
      const sweep = (root: Document | ShadowRoot) => {
        root.querySelectorAll('iframe').forEach((f) => {
          if (foreign(f.src || '')) { f.remove(); removed++; }
        });
        root.querySelectorAll('*').forEach((el) => {
          const tag = el.tagName.toLowerCase();
          if (tag.startsWith('com-1password-') && tag !== spare) { el.remove(); removed++; return; }
          if (el.shadowRoot) sweep(el.shadowRoot);
        });
      };
      sweep(document);
      return removed;
    },
  });
  return results.reduce((n, r) => n + (typeof r.result === 'number' ? r.result : 0), 0);
}

/** Storage keys of the build before INFRA-907, which held the browser's single connected tab. */
const LEGACY_TAB_KEY = 'connectedTabId';
const LEGACY_AUTO_ATTACHED_KEY = 'autoAttachedTabId';

/**
 * Everything the debugger holds on ONE tab. It used to live on the manager, one copy for the whole
 * browser, which is why a second session had to let go of the first tab to use its own (INFRA-907).
 */
class TabSession {
  debuggerAttached = false;
  captureEvents = false;
  /** The tab is the user's own, reached by auto-attach and not opened or chosen by the agent. */
  autoAttached = false;
  disconnecting = false;
  pendingNewTab: DetectedPopup | null = null;
  popupTargets = 0;
  popupGesture = false;
  popupGestureUrls: string[] = [];
  newTabListener: Parameters<typeof chrome.webNavigation.onCreatedNavigationTarget.addListener>[0] | null = null;
  fileChooserInProgress = false;
  webauthnPinIdentifier: string | null = null;
  webauthnAuthenticatorId: string | null = null;
  /** Bumped on detach so the waiters of this tab die and nobody else's. */
  generation = 0;
  readonly events = new PageEventLog();
}

export interface CdpStatus {
  connectedTabId: number | null; debuggerAttached: boolean; canExecuteCdp: boolean; lastCdpError: string | null;
}

export class TabManager {
  readonly privateFill = new PrivateFill();
  private readonly agentWindows = new AgentWindows();
  /** One per tab the agent drives. The debugger is exclusive per tab, so this is the unit of isolation. */
  private readonly sessions = new Map<number, TabSession>();
  private frameCommitListener: ((details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => void) | null = null;

  private session(tabId: number): TabSession {
    let session = this.sessions.get(tabId);
    if (!session) {
      session = new TabSession();
      this.sessions.set(tabId, session);
    }
    return session;
  }

  /** The tab's session only when we hold the debugger on it: what "connected" used to mean. */
  private driving(tabId: number): TabSession | undefined {
    const session = this.sessions.get(tabId);
    return session?.debuggerAttached ? session : undefined;
  }

  /**
   * Initialize tab manager, restoring the tabs we were driving from storage.
   */
  async initialize(): Promise<void> {
    // Chrome swaps a tab for a new one (new id) on prerender activation and similar: without
    // following it, every command after that answers "No tab with id" on a tab that is open.
    // A tab the user closed takes its session with it: there is nothing left to drive.
    chrome.tabs.onRemoved.addListener((removedTabId) => {
      if (this.sessions.delete(removedTabId)) void this.saveDrivenTabs();
    });

    chrome.tabs.onReplaced?.addListener((addedTabId, removedTabId) => {
      const session = this.sessions.get(removedTabId);
      if (!session) return;
      log.info(`Driven tab ${removedTabId} was replaced by ${addedTabId}; following it`);
      this.sessions.delete(removedTabId);
      session.debuggerAttached = false;
      this.sessions.set(addedTabId, session);
      void this.saveDrivenTabs();
    });

    await this.privateFill.initialize();
    const stored = await chrome.storage.local.get([DEBUGGER.STORAGE_KEY, DEBUGGER.AUTO_ATTACHED_KEY, LEGACY_TAB_KEY, LEGACY_AUTO_ATTACHED_KEY]);
    // Before INFRA-907 these keys held the single connected tab: adopt it so the upgrade does not
    // drop the close guard off a tab the agent was driving.
    const legacy = typeof stored[LEGACY_TAB_KEY] === 'number' ? [stored[LEGACY_TAB_KEY] as number] : [];
    if (legacy.length) await chrome.storage.local.remove([LEGACY_TAB_KEY, LEGACY_AUTO_ATTACHED_KEY]);
    const driven = [...new Set([...(Array.isArray(stored[DEBUGGER.STORAGE_KEY]) ? (stored[DEBUGGER.STORAGE_KEY] as number[]) : []), ...legacy])];
    const autoAttached = Array.isArray(stored[DEBUGGER.AUTO_ATTACHED_KEY]) ? (stored[DEBUGGER.AUTO_ATTACHED_KEY] as number[]) : [];
    if (stored[LEGACY_AUTO_ATTACHED_KEY] === legacy[0]) autoAttached.push(legacy[0]);
    for (const tabId of driven) {
      if (!await this.tabExists(tabId)) continue;
      // A service-worker restart must not turn the user's tab into one the agent owns.
      this.session(tabId).autoAttached = autoAttached.includes(tabId);
      await this.setLiveConnectionCloseGuard(tabId, true);
    }
    if (driven.length) await this.saveDrivenTabs();
  }

  /** Probe one tab without changing the debugger sessions of the other tabs. */
  async getCdpStatus(tabId: number | null = this.drivenTabIds()[0] ?? null): Promise<CdpStatus> {
    if (tabId !== null && this.privateFill.isProtected(tabId)) {
      return { connectedTabId: tabId, debuggerAttached: false, canExecuteCdp: false, lastCdpError: 'Private credential tab' };
    }
    if (tabId === null) return { connectedTabId: null, debuggerAttached: false, canExecuteCdp: false, lastCdpError: 'CDP_NOT_READY: No tab connected' };
    let attached = await this.isDebuggerAttached(tabId);
    let error: string | null = null;
    try {
      if (!attached) { await this.attachDebugger(tabId); attached = true; }
      await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', { expression: '1', returnByValue: true });
    } catch (cause) {
      error = isSecretLogging() ? 'Secret operation CDP failure' : cause instanceof Error ? cause.message : String(cause);
    }
    return { connectedTabId: tabId, debuggerAttached: attached, canExecuteCdp: error === null, lastCdpError: error };
  }

  /** Which tabs we drive, so a service-worker restart picks them up again. */
  private async saveDrivenTabs(): Promise<void> {
    const driven = [...this.sessions].filter(([, session]) => session.debuggerAttached).map(([tabId]) => tabId);
    await chrome.storage.local.set({
      [DEBUGGER.STORAGE_KEY]: driven,
      [DEBUGGER.AUTO_ATTACHED_KEY]: driven.filter((tabId) => this.sessions.get(tabId)?.autoAttached),
    });
  }

  /**
   * True when the tab is the user's own, bound by auto-attach (see the call's tab in
   * tool-handlers.ts) rather than opened (browser_new_tab) or chosen (browser_switch_tab, the
   * popup) by the agent. Whatever navigates must not drive such a tab: it opens a background one.
   */
  isAutoAttached(tabId: number): boolean {
    return this.sessions.get(tabId)?.autoAttached === true;
  }

  /** Tabs we hold the debugger on: what `list_tabs` reports as `connected`. */
  drivenTabIds(): number[] {
    return [...this.sessions].filter(([, session]) => session.debuggerAttached).map(([tabId]) => tabId);
  }

  /** The console and network captured for ONE tab — never another tab's history. */
  eventsFor(tabId: number): PageEventLog {
    return this.session(tabId).events;
  }

  /**
   * Take the debugger for ONE tab. The tabs another session is driving keep theirs: that is the
   * whole point of INFRA-907 — until now this let go of the previous tab before looking at the new
   * one, so every command of a second session dropped the first session's debugger.
   * If tabUrl is chrome://newtab/, navigates to about:blank first.
   */
  async connectTab(tabId: number, tabUrl?: string, options: { autoAttached?: boolean } = {}): Promise<void> {
    if (this.privateFill.isProtected(tabId)) throw new Error('Private credential tab');
    // If tab is chrome://newtab/, navigate to about:blank first
    // (Chrome blocks extensions from accessing chrome:// URLs)
    if (tabUrl === 'chrome://newtab/') {
      await this.waitForNextTabLoad(tabId, () => chrome.tabs.update(tabId, { url: 'about:blank' }));
    }

    // Verify tab exists
    if (!await this.tabExists(tabId)) {
      await logError('tab_connect', `Tab ${tabId} does not exist`, { tabId });
      throw new Error(`Tab ${tabId} does not exist`);
    }

    const session = this.session(tabId);
    session.autoAttached = options.autoAttached === true;
    if (session.debuggerAttached && !session.disconnecting) {
      await this.saveDrivenTabs();
      return; // already ours: nothing to re-enable, and no other tab to disturb
    }

    try {
      await this.attachDebugger(tabId);
      session.captureEvents = true;

      // Get tab info for logging
      const tab = await chrome.tabs.get(tabId);
      const title = tab.title || tab.url || `Tab ${tabId}`;
      await this.setLiveConnectionCloseGuard(tabId, true);
      await this.saveDrivenTabs();

      log.info(`Connected to tab: ${tabId}`);
      await logTab('tab_connect', `Connected to: ${title}`, true, { tabId, url: tab.url });
    } catch (error) {
      await logError('tab_connect', `Failed to connect: ${(error as Error).message}`, { tabId });
      throw error;
    }
  }

  /**
   * Let go of ONE tab: its debugger, its captures and its waiters. Other tabs are untouched.
   */
  async disconnectTab(tabId: number): Promise<void> {
    const session = this.sessions.get(tabId);
    if (!session) return;

    session.captureEvents = false;
    this.cancelEventWaiters(tabId);
    session.events.reset();
    session.disconnecting = true;
    try {
      await this.setLiveConnectionCloseGuard(tabId, false);
    } finally {
      await this.detachDebugger(tabId);
      this.sessions.delete(tabId);
      if (!this.sessions.size && this.frameCommitListener) {
        chrome.webNavigation.onCommitted.removeListener(this.frameCommitListener);
        this.frameCommitListener = null;
      }
      this.cancelEventWaiters(tabId);
      session.events.reset();
      session.disconnecting = false;
      await this.saveDrivenTabs();
    }

    log.info(`Disconnected from tab: ${tabId}`);
    await logTab('tab_disconnect', `Disconnected from tab ${tabId}`, true, { tabId });
  }

  /** Whether a tab still exists (routeToTargetTab checks before connecting). */
  async hasTab(tabId: number): Promise<boolean> {
    return this.tabExists(tabId);
  }

  /**
   * Check if a tab exists.
   */
  private async tabExists(tabId: number): Promise<boolean> {
    try {
      await chrome.tabs.get(tabId);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Check if debugger is actually attached to a tab.
   * Uses chrome.debugger.getTargets() for accurate state.
   */
  /**
   * Are *we* attached to that tab? `getTargets()[].attached` cannot answer: it is true for
   * any attached client — DevTools, another extension, a Playwright `connectOverCDP` — and
   * not only for us. The one thing that tells our client apart is Chrome accepting a
   * command from it; `Runtime.enable` is idempotent and is what we send next anyway.
   */
  private async isDebuggerAttached(tabId: number): Promise<boolean> {
    try {
      await sendCommandLiftingForeignFrames(tabId, 'Runtime.enable');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Attach debugger to tab for input simulation.
   *
   * We always try the attach, because Chrome allows several debugger clients on the same
   * tab and grants us one even when DevTools or a CDP client already holds it. Only when
   * Chrome answers "Another debugger" is there a question of whose it is, and a command —
   * not the target list — is what answers it.
   */
  private async attachDebugger(tabId: number): Promise<void> {
    const session = this.session(tabId);
    session.captureEvents = false;
    this.cancelEventWaiters(tabId);
    session.events.reset();
    session.debuggerAttached = false;

    try {
      log.info(`Attaching debugger to tab ${tabId}...`);
      try {
        await chrome.debugger.attach({ tabId }, DEBUGGER.PROTOCOL_VERSION);
      } catch (error) {
        if (!((error as Error).message ?? '').includes(FOREIGN_EXTENSION_FRAME_ERROR)) throw error;
        const removed = await purgeForeignExtensionFrames(tabId).catch(() => 0);
        log.warn(`Foreign extension frame blocked the attach to tab ${tabId}; removed ${removed}, retrying`);
        await chrome.debugger.attach({ tabId }, DEBUGGER.PROTOCOL_VERSION);
      }
      session.debuggerAttached = true;
      log.info(`Debugger attached to tab ${tabId}`);
    } catch (error) {
      const message = (error as Error).message ?? '';
      if (message.includes('Another debugger') || message.includes('Already attached')) {
        // Either the client holding it is us (then commands work), or it is DevTools.
        if (await this.isDebuggerAttached(tabId)) {
          session.debuggerAttached = true;
          log.debug(`Debugger was already ours on tab ${tabId}`);
        } else {
          const typedError = new Error(`CDP_DEBUGGER_BUSY: ${message}`);
          log.warn('Debugger already attached by another client');
          throw typedError;
        }
      } else {
        log.error('Failed to attach debugger:', error);
        throw error;
      }
    }

    // Always enable domains after attaching or detecting existing attachment
    // These calls are idempotent (safe to call multiple times)
    await this.enableDebuggerDomains(tabId);
    session.captureEvents = true;
  }

  /**
   * Enable required debugger protocol domains.
   */
  private async enableDebuggerDomains(tabId: number): Promise<void> {
    for (const domain of ['Runtime', 'Page', 'DOM'] as const) {
      try {
        await sendCommandLiftingForeignFrames(tabId, `${domain}.enable`);
        log.info(`${domain} domain enabled`);
      } catch (enableError) {
        throw new Error(`CDP_NOT_READY: Failed to enable ${domain} domain: ${(enableError as Error).message}`);
      }
    }

    // Console and network capture (see page-events.ts). Not fatal: input keeps working
    // without them, only browser_network_requests / console come back empty.
    for (const domain of ['Network', 'Log'] as const) {
      try {
        await chrome.debugger.sendCommand({ tabId }, `${domain}.enable`);
      } catch (enableError) {
        log.warn(`${domain} domain not enabled:`, enableError);
      }
    }

    // A hidden tab gets no CDP mouse/key input at all (Chrome, measured with an http page: 0
    // events, while the tools answered "clicked"/"typed") and paints lazily. With focus
    // emulation the page counts as visible and focused: it gets the input and paints for the
    // capture, so nothing has to bring the agent's tab in front of the user.
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    } catch (error) {
      log.warn('Focus emulation not enabled: input to a hidden tab will be lost', error);
    }

    await this.installWebAuthnGuard(tabId);
    await this.installDialogAutoAccept(tabId);
  }

  /**
   * An agent cannot touch a security key, so a WebAuthn request (passkey, security-key 2FA)
   * must not raise Chrome's native "Use your security key" dialog: it covers the page, waits
   * for a hand nobody will lend and keeps the site from offering its other method — the
   * authenticator-app code that browser_fill_secret types from 1Password.
   *
   * With the native UI off and one virtual authenticator that holds no credential, every
   * navigator.credentials call fails at once with NotAllowedError and the site falls back.
   * The authenticator verifies no user and its responses carry no user presence, so it cannot
   * register a passkey either. It lives on the tab, across navigations, until we detach.
   *
   * A password-manager extension (1Password) replaces navigator.credentials.get/create in the
   * page and keeps for itself the requests that name no account (discoverable passkey sign-in,
   * registration): they wait on its own unlock UI forever and never reach the authenticator
   * above. WEBAUTHN_PIN_SCRIPT hands those entry points back to Chrome's own implementation in
   * every document of the tab, before the extension's content script runs, and in the document
   * already loaded. Not fatal: without it only the native dialog comes back.
   */
  private async installWebAuthnGuard(tabId: number): Promise<void> {
    const target = { tabId };
    const session = this.session(tabId);
    try {
      // Dropping the previous session's authenticator keeps a re-attach at exactly one.
      await chrome.debugger.sendCommand(target, 'WebAuthn.disable').catch(() => undefined);
      await chrome.debugger.sendCommand(target, 'WebAuthn.enable', { enableUI: false });
      await this.addGuardAuthenticator(tabId);

      // One copy per session: a re-attach on the same session would otherwise stack them.
      if (session.webauthnPinIdentifier) {
        await chrome.debugger.sendCommand(target, 'Page.removeScriptToEvaluateOnNewDocument', {
          identifier: session.webauthnPinIdentifier,
        }).catch(() => undefined);
      }
      const { identifier } = await chrome.debugger.sendCommand(target, 'Page.addScriptToEvaluateOnNewDocument', {
        source: WEBAUTHN_PIN_SCRIPT,
        runImmediately: true,
      }) as { identifier: string };
      session.webauthnPinIdentifier = identifier;

      // CDP scripts only reach the tab's own process; cross-site iframes get the pin through
      // chrome.scripting, now and whenever one commits a document. One listener for every tab we
      // drive: it decides per event which tab the commit belongs to.
      if (!this.frameCommitListener) {
        this.frameCommitListener = (details) => {
          if (this.sessions.get(details.tabId)?.webauthnPinIdentifier && details.frameId !== 0) {
            void this.pinWebAuthnInFrames(details.tabId, [details]);
          }
        };
        chrome.webNavigation.onCommitted.addListener(this.frameCommitListener);
      }
      await this.pinWebAuthnInFrames(tabId);
    } catch (error) {
      log.warn('WebAuthn guard not installed, native security-key dialogs may appear:', error);
    }
  }

  private async addGuardAuthenticator(tabId: number): Promise<void> {
    const target = { tabId };
    const { authenticatorId } = await chrome.debugger.sendCommand(target, 'WebAuthn.addVirtualAuthenticator', {
      options: GUARD_AUTHENTICATOR,
    }) as { authenticatorId: string };
    await chrome.debugger.sendCommand(target, 'WebAuthn.setResponseOverrideBits', { authenticatorId, isBadUP: true });
    this.session(tabId).webauthnAuthenticatorId = authenticatorId;
  }

  /**
   * Lifts the WebAuthn guard for ONE ceremony that `action` (a click) starts, then puts it back
   * (INFRA-585). The guard authenticator is swapped for one that verifies the user:
   *  - enroll: it holds nothing and lets the site create a passkey, which is kept in the
   *    extension (passkey-vault.ts);
   *  - use: it holds only the agent's passkeys whose rpId covers the tab's host, and lets the
   *    site sign in with one.
   * It waits for the site to create or use a credential, up to PASSKEY_CEREMONY_TIMEOUT_MS.
   * Whatever happens, the ceremony authenticator goes and the guard comes back.
   *
   * With `source: "1password"` (INFRA-374) none of this vault is involved: 1Password's own
   * extension signs the ceremony in the page — see `runOnePasswordCeremony`.
   */
  async runPasskeyCeremony<T>(
    tabId: number,
    mode: PasskeyMode,
    action: () => Promise<T>,
    options?: PasskeyCeremonyOptions,
  ): Promise<{ result: T; passkey: PasskeyOutcome }> {
    options?.signal?.throwIfAborted();
    if (!this.sessions.has(tabId)) throw new Error('No tab connected');
    const tab = await chrome.tabs.get(tabId);
    const url = tab.url ?? '';
    if (!/^https:/.test(url)) throw new Error(`Passkeys need an https page, not ${url || 'an empty tab'}`);
    const host = new URL(url).hostname;
    if ((options?.source ?? 'agent') === '1password') {
      return this.runOnePasswordCeremony(tabId, tab, mode, action, options ?? {}, host);
    }
    const known = await passkeysForHost(host);
    if (mode === 'use' && !known.length) {
      throw new Error(`No agent passkey enrolled for ${host}: enroll one first (browser_passkey with mode: "enroll" on the site's "add a passkey" button, signed in)`);
    }

    // Chrome checks focus in the BROWSER, not in the page: a WebAuthn request from a tab that is not the active one of
    // its window fails with «the page does not have focus» even with focus emulation on (measured on webauthn.io,
    // 05-10-2026). So the tab is the active one of its window for the ceremony only, and the previous one comes back.
    const previous = tab.active ? undefined
      : (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0]?.id;
    // Before the guard comes off: if activating fails, the tab keeps its guard.
    if (!tab.active) await chrome.tabs.update(tabId, { active: true });
    const target = { tabId };
    const session = this.session(tabId);
    if (session.webauthnAuthenticatorId) {
      await chrome.debugger.sendCommand(target, 'WebAuthn.removeVirtualAuthenticator', {
        authenticatorId: session.webauthnAuthenticatorId,
      }).catch(() => undefined);
      session.webauthnAuthenticatorId = null;
    }
    let authenticatorId: string | undefined;
    let guardRestored = true;
    let result: T;
    let done: StoredPasskey[];
    try {
      ({ authenticatorId } = await chrome.debugger.sendCommand(target, 'WebAuthn.addVirtualAuthenticator', {
        options: CEREMONY_AUTHENTICATOR,
      }) as { authenticatorId: string });
      if (mode === 'use') {
        for (const p of known) {
          await chrome.debugger.sendCommand(target, 'WebAuthn.addCredential', {
            authenticatorId,
            credential: {
              credentialId: p.credentialId,
              isResidentCredential: p.isResidentCredential,
              rpId: p.rpId,
              privateKey: p.privateKey,
              ...(p.userHandle ? { userHandle: p.userHandle } : {}),
              signCount: p.signCount,
            },
          });
        }
      }
      const deadline = Date.now() + PASSKEY_CEREMONY_TIMEOUT_MS;
      result = await action();
      done = await this.waitForPasskeyCeremony(target, authenticatorId, mode, known, host, deadline);
      if (done.length) await savePasskeys(done);
    } finally {
      if (authenticatorId) {
        await chrome.debugger.sendCommand(target, 'WebAuthn.removeVirtualAuthenticator', { authenticatorId })
          .catch((error) => log.warn('[Passkey] ceremony authenticator not removed:', error));
      }
      guardRestored = await this.restoreWebAuthnGuard(tabId);
      if (previous !== undefined) {
        await chrome.tabs.update(previous, { active: true })
          .catch((error) => log.warn('[Passkey] previous tab not restored:', error));
      }
    }
    return {
      result,
      passkey: {
        mode,
        host,
        ceremony: done.length ? 'completed' : 'timeout',
        passkeys: summarize(done.length ? done : known),
        ...(guardRestored ? {} : { guardRestored: false as const }),
      },
    };
  }

  /**
   * A 1Password ceremony (INFRA-374): the key lives in Dani's vault and only 1Password's own
   * extension can sign with it, so nothing here holds a key — we get out of its way and watch the
   * page. The guard comes off and the tab reloads, because the pin leaves `get`/`create`
   * non-configurable in a document that is already loaded: 1Password can only hook a fresh one.
   * Then the click starts the ceremony, 1Password shows its prompt and the x86's native host clicks
   * it (`clickOnePasswordPrompt`), and the site navigating away is the only sign of a signature we
   * can see. Afterwards the guard always goes back on, with a reload so the pin is
   * in the document the session is left in (the cookies keep the login).
   */
  private async runOnePasswordCeremony<T>(
    tabId: number,
    tab: chrome.tabs.Tab,
    mode: PasskeyMode,
    action: () => Promise<T>,
    options: PasskeyCeremonyOptions,
    host: string,
  ): Promise<{ result: T; passkey: PasskeyOutcome }> {
    const rpIds = options.rpIds ?? [];
    if (mode !== 'use') {
      throw new Error('1Password passkeys only sign in (mode "use"): the agent never enrolls a key in Dani\'s vault');
    }
    const rpId = rpIds.find((allowed) => rpIdMatchesHost(allowed, host));
    if (!rpId) {
      throw new Error(`1Password passkeys are allowed here only for ${rpIds.join(', ') || 'no site'}; ${host} is not one of them`);
    }

    // Same focus rule as the agent ceremony: Chrome checks it in the browser, not in the page.
    const previous = tab.active ? undefined : (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0]?.id;
    if (!tab.active) await chrome.tabs.update(tabId, { active: true });

    const url = tab.url ?? '';
    let result: T;
    let landedOn = '';
    let osClick = false;
    let guardRestored = true;
    try {
      onePasswordCeremonyTabs.add(tabId);
      await this.dropWebAuthnGuard(tabId);
      options.signal?.throwIfAborted();
      await this.waitForNextTabLoad(tabId, () => chrome.tabs.reload(tabId));
      // The refs of the reloaded document are its own: the handler points the click at the button again.
      options.signal?.throwIfAborted();
      await options.afterReload?.();
      options.signal?.throwIfAborted();
      result = await action();
      options.signal?.throwIfAborted();
      osClick = await this.clickOnePasswordPrompt(tabId, tab.windowId, url, host, options.signal);
      options.signal?.throwIfAborted();
      const landed = await this.waitForSignInToLand(tabId, url, options.signal);
      if (!landed) {
        // No second click: a stray click on :0 lands wherever the focus is (INFRA-1171, condition 2).
        throw new Error(`1Password did not sign after the click on its «Use passkey» prompt: the page never moved`);
      }
      // Still on the sign-in host and on a page that says it went wrong: the ceremony failed.
      const where = new URL(landed);
      if (where.hostname === host && (/\/error\b/.test(where.pathname) || where.pathname.includes('/challenge/'))) {
        throw new Error(`1Password did not complete the sign-in: the page ended at ${landed}`);
      }
      landedOn = landed;
    } finally {
      // The ceremony is decided by now, so 1Password's own frame is no longer the one signing:
      // the debugger cannot work with it in the page (condition 6, INFRA-1171). Only after the
      // redirects settled: reloading in the middle of them burns a single-use token.
      onePasswordCeremonyTabs.delete(tabId);
      if (!options.signal?.aborted) await purgeForeignExtensionFrames(tabId).catch(() => 0);
      // Chrome may have dropped the debugger when the prompt came in: attaching again puts the guard back too.
      if (this.session(tabId).debuggerAttached) await this.installWebAuthnGuard(tabId);
      else await this.attachDebugger(tabId).catch((error) => log.warn('[Passkey] debugger not back after the 1Password ceremony:', error));
      guardRestored = this.session(tabId).webauthnAuthenticatorId !== null;
      if (!options.signal?.aborted) {
        await this.waitForNextTabLoad(tabId, () => chrome.tabs.reload(tabId)).catch(() => false);
      }
      if (previous !== undefined && !options.signal?.aborted) {
        await chrome.tabs.update(previous, { active: true })
          .catch((error) => log.warn('[Passkey] previous tab not restored:', error));
      }
    }

    return {
      result,
      passkey: {
        mode, host, ceremony: 'completed', passkeys: [], source: '1password', rpId, landedOn, osClick,
        ...(guardRestored ? {} : { guardRestored: false as const }),
      },
    };
  }

  /**
   * 1Password answers the site's request with its «Use passkey» prompt and signs only after a real
   * click on it, which the debugger cannot give (see onepassword-prompt.ts). Once the prompt is in
   * the page, its button is found in a capture of this ceremony, the window is focused and the tab
   * retitled to a nonce, and the x86's native host clicks there only if the focused window carries
   * that title. Returns false when the page moved on by itself: nothing to click.
   */
  private async clickOnePasswordPrompt(tabId: number, windowId: number, from: string, host: string, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + PASSKEY_PROMPT_WAIT_MS;
    let shown = false;
    let point: PromptPoint | null = null;
    let viewport = { width: 0, height: 0 };
    for (;;) {
      signal?.throwIfAborted();
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab?.url && tab.url !== from) return false;
      const [probe] = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        injectImmediately: true,
        args: [ONEPASSWORD_PROMPT_ELEMENT],
        func: (element: string) => (document.querySelector(element) ? window.devicePixelRatio : 0),
      }).catch(() => []);
      const dpr = typeof probe?.result === 'number' ? probe.result : 0;
      if (dpr > 0) {
        shown = true;
        const capture = await captureTopBand(windowId, dpr);
        signal?.throwIfAborted();
        point = findUsePasskeyButton(capture.rgba, capture.width, capture.bandHeight, dpr);
        viewport = { width: capture.width, height: capture.height };
        if (point) break;
      }
      if (Date.now() >= deadline) {
        throw new Error(shown
          ? '1Password\'s prompt is in the page but its «Use passkey» button was not found in the capture'
          : `1Password showed no prompt for ${host}: it is locked or holds no passkey here`);
      }
      await new Promise((resolve) => setTimeout(resolve, PASSKEY_PROMPT_POLL_MS));
    }

    const nonce = `agent-jake-passkey-${crypto.randomUUID()}`;
    signal?.throwIfAborted();
    await chrome.windows.update(windowId, { focused: true });
    signal?.throwIfAborted();
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      injectImmediately: true,
      args: [nonce],
      func: (title: string) => { document.title = title; },
    });
    signal?.throwIfAborted();
    let answer: { ok?: boolean; error?: string } | undefined;
    try {
      answer = await chrome.runtime.sendNativeMessage(ONEPASSWORD_CLICK_HOST, { action: 'click', window: nonce, viewport, point });
    } catch (error) {
      throw new Error(`The native host ${ONEPASSWORD_CLICK_HOST} did not answer (agent-browser-sync installs it on the x86): ${(error as Error).message}`);
    }
    if (!answer?.ok) throw new Error(`The native host did not click 1Password's prompt: ${answer?.error ?? 'no answer'}`);
    log.info(`[Passkey] OS click on 1Password's prompt for ${host}`);
    return true;
  }

  /**
   * Out of 1Password's way on this tab: the pin script goes, the guard authenticator goes, the
   * WebAuthn domain is dropped. Each step is best effort — an already-dead session answers nothing.
   */
  private async dropWebAuthnGuard(tabId: number): Promise<void> {
    const session = this.session(tabId);
    if (session.webauthnPinIdentifier) {
      await sendCommandLiftingForeignFrames(tabId, 'Page.removeScriptToEvaluateOnNewDocument', {
        identifier: session.webauthnPinIdentifier,
      }).catch(() => undefined);
      session.webauthnPinIdentifier = null;
    }
    if (session.webauthnAuthenticatorId) {
      await sendCommandLiftingForeignFrames(tabId, 'WebAuthn.removeVirtualAuthenticator', {
        authenticatorId: session.webauthnAuthenticatorId,
      }).catch(() => undefined);
      session.webauthnAuthenticatorId = null;
    }
    await sendCommandLiftingForeignFrames(tabId, 'WebAuthn.disable').catch(() => undefined);
  }

  /**
   * The end of a 1Password sign-in, in two phases. First the site has to move at all, until the
   * deadline; a sign-in that never started is no sign-in. Then the redirect chain has to settle:
   * the URL quiet for PASSKEY_LAND_QUIET_MS with the tab `complete`, up to the deadline plus
   * PASSKEY_LAND_CAP_MS — the first change is not the end (Google goes through several hops, and a
   * failed one lands on an error page). Returns the final URL without query or fragment, or null
   * when the page never moved. A chain that never settles counts as landed: the caller still gets
   * the error check on where it ended.
   */
  private async waitForSignInToLand(tabId: number, from: string, signal?: AbortSignal): Promise<string | null> {
    const deadline = Date.now() + PASSKEY_CEREMONY_TIMEOUT_MS;
    for (;;) {
      signal?.throwIfAborted();
      const url = (await chrome.tabs.get(tabId).catch(() => null))?.url ?? '';
      if (url && url !== from) break;
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, PASSKEY_POLL_MS));
    }

    const cap = deadline + PASSKEY_LAND_CAP_MS;
    let last = '';
    let quietSince = Date.now();
    for (;;) {
      signal?.throwIfAborted();
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const url = tab?.url ?? '';
      if (url !== last) {
        last = url;
        quietSince = Date.now();
      }
      if (tab?.status === 'complete' && Date.now() - quietSince >= PASSKEY_LAND_QUIET_MS) break;
      if (Date.now() >= cap) break;
      await new Promise((resolve) => setTimeout(resolve, PASSKEY_POLL_MS));
    }
    return withoutQueryAndFragment(last) || last;
  }

  /** Guard back after a ceremony; if that fails, the full install (WebAuthn reset + guard + pin). */
  private async restoreWebAuthnGuard(tabId: number): Promise<boolean> {
    try {
      await this.addGuardAuthenticator(tabId);
      return true;
    } catch (error) {
      log.warn('[Passkey] WebAuthn guard not restored, reinstalling it:', error);
    }
    await this.installWebAuthnGuard(tabId);
    return this.session(tabId).webauthnAuthenticatorId !== null;
  }

  /**
   * Polls the ceremony authenticator until the site created a credential (enroll) or signed
   * with one (use: its sign count went up). Returns those credentials, or [] at the deadline.
   * Only credentials whose rpId covers the tab host count: one for any other site is never kept.
   */
  private async waitForPasskeyCeremony(
    target: { tabId: number },
    authenticatorId: string,
    mode: PasskeyMode,
    known: StoredPasskey[],
    host: string,
    deadline: number,
  ): Promise<StoredPasskey[]> {
    const before = new Map(known.map((p) => [p.credentialId, p.signCount]));
    for (;;) {
      const { credentials } = await chrome.debugger.sendCommand(target, 'WebAuthn.getCredentials', {
        authenticatorId,
      }) as { credentials: CdpCredential[] };
      const changed = (credentials ?? []).filter((c) =>
        mode === 'enroll' ? !before.has(c.credentialId) : c.signCount > (before.get(c.credentialId) ?? Infinity));
      if (changed.length) {
        const now = new Date().toISOString();
        return changed.map((c) => ({
          credentialId: c.credentialId,
          rpId: c.rpId ?? known.find((p) => p.credentialId === c.credentialId)?.rpId ?? '',
          privateKey: c.privateKey,
          ...(c.userHandle ? { userHandle: c.userHandle } : {}),
          signCount: c.signCount,
          isResidentCredential: c.isResidentCredential,
          enrolledAt: known.find((p) => p.credentialId === c.credentialId)?.enrolledAt ?? now,
        })).filter((p) => p.rpId && rpIdMatchesHost(p.rpId, host)); // only the tab host's (security, INFRA-585)
      }
      if (Date.now() >= deadline) return [];
      await new Promise((resolve) => setTimeout(resolve, PASSKEY_POLL_MS));
    }
  }

  /**
   * Run pinWebAuthn in the tab's web frames (all of them, or the ones given). Not allFrames:
   * a foreign extension frame (1Password's) fails the whole call, so web frames only.
   */
  private async pinWebAuthnInFrames(tabId: number, frames?: Array<{ frameId: number; url: string }>): Promise<void> {
    try {
      const candidates = frames ?? (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
      const frameIds = candidates.filter((f) => /^https?:/.test(f.url)).map((f) => f.frameId);
      if (!frameIds.length) return;
      await chrome.scripting.executeScript({
        target: { tabId, frameIds },
        world: 'MAIN',
        injectImmediately: true,
        func: pinWebAuthn,
      });
    } catch (error) {
      log.debug('WebAuthn pin not injected in frames:', error);
    }
  }

  /** Only one upload may consume the next file chooser event of a tab. */
  beginFileChooser(tabId: number): void {
    const session = this.session(tabId);
    if (session.disconnecting) throw new Error('Tab is disconnecting');
    if (session.fileChooserInProgress) throw new Error('A file chooser upload is already in progress');
    session.fileChooserInProgress = true;
  }

  endFileChooser(tabId: number): void {
    const session = this.sessions.get(tabId);
    if (session) session.fileChooserInProgress = false;
  }

  private cancelEventWaiters(tabId: number): void {
    const session = this.sessions.get(tabId);
    if (session) session.generation++;
    for (const waiter of [...this.eventWaiters]) {
      if (waiter.tabId === tabId) waiter.reject(new Error('Debugger event wait canceled because the tab detached'));
    }
  }

  async setChooserFiles(tabId: number, backendNodeId: number, files: string[]): Promise<void> {
    const session = this.sessions.get(tabId);
    if (!session || session.disconnecting) throw new Error('Tab changed during file upload');
    // Pin the command to the original tab; reattachment would invalidate the chooser node.
    await chrome.debugger.sendCommand({ tabId }, 'DOM.setFileInputFiles', { backendNodeId, files });
  }

  async setFileChooserInterception(tabId: number, enabled: boolean): Promise<void> {
    if (enabled && this.session(tabId).disconnecting) throw new Error('Tab changed during file upload');
    await chrome.debugger.sendCommand({ tabId }, 'Page.setInterceptFileChooserDialog', { enabled });
  }

  /** Resolve with the next matching event from one tab. */
  waitForDebuggerEvent<T = Record<string, unknown>>(tabId: number, method: string, timeout = 10000, signal?: AbortSignal): Promise<T> {
    const session = this.sessions.get(tabId);
    if (!session || session.disconnecting) return Promise.reject(new Error(`No debugger session for tab ${tabId}`));
    const generation = session.generation;
    return new Promise<T>((resolve, reject) => {
      const waiter = { method, tabId, generation, resolve: (params: unknown) => {
        cleanup();
        resolve(params as T);
      }, reject: (error: Error) => {
        cleanup();
        reject(error);
      } };
      const cleanup = () => {
        clearTimeout(timer);
        this.eventWaiters.delete(waiter);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error(`Stopped waiting for ${method}`));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out after ${timeout}ms waiting for ${method}`));
      }, timeout);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.eventWaiters.add(waiter);
    });
  }

  private eventWaiters = new Set<{
    method: string; tabId: number; generation: number;
    resolve: (params: unknown) => void; reject: (error: Error) => void;
  }>();

  private async installDialogAutoAccept(tabId: number): Promise<void> {
    const debuggerTarget = { tabId };

    chrome.debugger.onEvent.removeListener(this.handleDebuggerEvent);
    chrome.debugger.onEvent.addListener(this.handleDebuggerEvent);

    try {
      await chrome.debugger.sendCommand(debuggerTarget, 'Page.setInterceptFileChooserDialog', { enabled: false });
    } catch {
      // Not all Chrome versions expose this command; dialog auto-accept below is enough.
    }
  }

  private handleDebuggerEvent = async (
    source: chrome.debugger.Debuggee,
    method: string,
    params?: object
  ): Promise<void> => {
    const session = source.tabId === undefined ? undefined : this.sessions.get(source.tabId);
    if (!session) {
      return; // an event of a tab we do not drive (another session's, DevTools', the user's)
    }

    if (session.captureEvents && !this.privateFill.isProtected(source.tabId!)) {
      session.events.handle(method, params as Record<string, unknown> | undefined);
    }
    if (method === 'Page.windowOpen' && !('sessionId' in source && source.sessionId) && session.popupGesture) {
      const event = params as { userGesture?: boolean; url?: string } | undefined;
      if (event?.userGesture === true && typeof event.url === 'string') session.popupGestureUrls.push(event.url);
    }

    for (const waiter of this.eventWaiters) {
      if (waiter.method === method && waiter.tabId === source.tabId && waiter.generation === session.generation) {
        waiter.resolve(params ?? {});
      }
    }

    if (method !== 'Page.javascriptDialogOpening') {
      return;
    }

    const eventParams = params as { type?: string } | undefined;
    const dialogType = String(eventParams?.type || '');
    const accept = dialogType === 'beforeunload' || dialogType === 'confirm' || dialogType === 'alert';

    try {
      await chrome.debugger.sendCommand(
        { tabId: source.tabId },
        'Page.handleJavaScriptDialog',
        { accept }
      );
      log.info(`[Dialog] Auto-handled ${dialogType || 'javascript'} dialog`);
    } catch (error) {
      log.warn('[Dialog] Failed to auto-handle JavaScript dialog:', error);
    }
  };

  /**
   * Detach debugger from ONE tab. The shared onEvent listener stays: it dispatches by tab.
   */
  private async detachDebugger(tabId: number): Promise<void> {
    const session = this.session(tabId);
    // Always reset flag
    session.debuggerAttached = false;
    session.webauthnPinIdentifier = null; // the session's scripts go with it
    session.webauthnAuthenticatorId = null; // and its authenticators

    try {
      await chrome.debugger.detach({ tabId });
      log.debug(`Debugger detached from tab ${tabId}`);
    } catch (error) {
      // May already be detached
      logDebuggerDetachFailure(error);
    }
  }

  /**
   * Reattach debugger to one tab. Called when the debugger is unexpectedly detached.
   */
  async reattachDebugger(tabId: number): Promise<void> {
    if (!this.sessions.has(tabId)) {
      throw new Error('No tab connected');
    }

    // Mark as detached so attachDebugger will do full attach
    this.session(tabId).debuggerAttached = false;

    await this.attachDebugger(tabId);
    log.info(`[TabManager] Debugger reattached to tab ${tabId}`);
  }

  /**
   * Mark one tab's debugger as detached (called from the onDetach listener, which says which tab).
   * Answers whether the tab was ours at all: a tab we only read events for is not one to reattach.
   */
  markDebuggerDetached(tabId: number): boolean {
    const session = this.sessions.get(tabId);
    if (!session) return false;
    const wasDriving = session.debuggerAttached;
    session.captureEvents = false;
    this.cancelEventWaiters(tabId);
    session.events.reset();
    session.debuggerAttached = false;
    session.webauthnPinIdentifier = null;
    session.webauthnAuthenticatorId = null;
    void this.saveDrivenTabs();
    return wasDriving;
  }

  /**
   * Send a debugger command to ONE tab, attaching its debugger if that tab has none yet.
   * Never touches another tab: two sessions driving two tabs run their commands at the same time.
   */
  async sendDebuggerCommand<T>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    timeout: number = 25000 // 25 seconds default timeout (less than WS timeout of 30s)
  ): Promise<T> {
    const session = this.session(tabId);
    let retriedAfterDetach = false;
    let retriedAfterPurge = false;

    while (true) {
      // Check actual debugger state (not just our flag) and attach if needed
      const attached = await this.isDebuggerAttached(tabId);
      if (!attached) {
        log.warn(`[sendDebuggerCommand] Debugger not on tab ${tabId} yet, attaching...`);
        await this.attachDebugger(tabId);
      }

      log.debug(`[sendDebuggerCommand] Executing ${method}`, {
        tabId,
        hasParams: params !== undefined,
      });

      // Wrap Chrome's debugger command in a timeout
      const commandPromise = chrome.debugger.sendCommand(
        { tabId },
        method,
        params
      ) as Promise<T>;

      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => {
          reject(new Error(`Debugger command timed out after ${timeout}ms: ${method}`));
        }, timeout);
      });

      try {
        const result = await Promise.race([commandPromise, timeoutPromise]);
        log.debug(`[sendDebuggerCommand] ${method} completed successfully`);
        return result;
      } catch (error) {
        const message = (error as Error)?.message || String(error);
        log.error(`[sendDebuggerCommand] ${method} failed:`, error);

        if (message.includes(FOREIGN_EXTENSION_FRAME_ERROR) && !retriedAfterPurge) {
          retriedAfterPurge = true;
          const removed = await purgeForeignExtensionFrames(tabId).catch(() => 0);
          log.warn(`[sendDebuggerCommand] foreign extension frame blocked ${method}; removed ${removed}, retrying`);
          continue;
        }

        if (message.includes('Debugger is not attached')) {
          if (retriedAfterDetach) {
            throw new Error(`CDP_NOT_READY: ${message}`);
          }

          retriedAfterDetach = true;
          await this.attachDebugger(tabId);
          continue;
        }

        throw error;
      }
    }
  }

  /**
   * List all open tabs.
   * Only marks a tab as "active" if it's the active tab in the last focused normal window.
   */
  async listTabs(): Promise<TabInfo[]> {
    // The active tab of the last focused window, found without an `active: true` filter so the
    // only `active: true` writes left in this file are the passkey ceremony's (INFRA-413).
    const currentTab = (await chrome.tabs.query({ lastFocusedWindow: true })).find(tab => tab.active);
    const currentTabId = currentTab?.id;

    const tabs = await chrome.tabs.query({});

    return tabs.map(tab => ({
      id: tab.id!,
      url: this.privateFill.isProtected(tab.id!) ? '' : tab.url || '',
      title: this.privateFill.isProtected(tab.id!) ? 'Private credential tab' : tab.title || '',
      // Only mark the specific current tab as active
      active: tab.id === currentTabId,
      connected: this.driving(tab.id!) !== undefined,
      windowId: tab.windowId,
    }));
  }

  /**
   * Create a new tab and optionally connect to it.
   *
   * Opens in the agent's own space (INFRA-448): an unfocused window, or an inactive tab in a
   * verified session window. The agent never brings a tab to the front of the user's view.
   */
  async createTab(url: string, connect = true, windowId?: number): Promise<{ tab: TabInfo; loaded: boolean; windowCreated: boolean; windowId: number }> {
    // The WebAuthn guard's page script only beats a password manager's content script in
    // documents created after we attach (see installWebAuthnGuard). So a tab we are going to
    // drive opens blank, we attach, and only then does it load the URL.
    const guardFirst = connect && /^https?:/i.test(url);
    const { tab, windowCreated } = await this.agentWindows.openTab(guardFirst ? 'about:blank' : url, windowId);
    // Not waited for unless we connect; and a page that outlasts TAB_LOAD_WAIT is still a tab we
    // opened and drive: it stays connected and the answer says loaded:false (it is not an error).
    let loaded = tab.status === 'complete';

    if (connect && tab.id) {
      if (guardFirst) {
        await this.waitForTabLoad(tab.id);
        await this.connectTab(tab.id);
        try {
          loaded = await this.waitForNextTabLoad(tab.id, () => chrome.tabs.update(tab.id!, { url }));
        } catch (error) {
          // Do not leave a connected about:blank behind.
          await chrome.tabs.remove(tab.id).catch(() => undefined);
          throw error;
        }
      } else {
        loaded = await this.waitForTabLoad(tab.id);
        await this.connectTab(tab.id);
      }
    }

    const current = guardFirst && tab.id ? await chrome.tabs.get(tab.id).catch(() => tab) : tab;
    return {
      tab: {
        id: tab.id!,
        url: current.url || url,
        title: current.title || '',
        active: current.active,
        connected: connect && this.driving(tab.id!) !== undefined,
        windowId: tab.windowId,
      },
      loaded,
      windowId: tab.windowId!,
      windowCreated,
    };
  }

  /**
   * Ordinary agent commands never activate tabs (INFRA-448): the agent's tabs were never in
   * front, so there is nothing to push back. The native passkey ceremony keeps its own
   * explicit activation and restore in the guard flow.
   */
  async sendTabToBack(_tabId?: number): Promise<number | null> {
    return null;
  }

  /**
   * Switch to a different tab.
   */
  async switchTab(tabId: number): Promise<void> {
    if (!await this.tabExists(tabId)) {
      throw new Error(`Tab ${tabId} does not exist`);
    }

    // Connects the debugger; never activates (INFRA-448): the agent drives without stealing
    // the user's view.
    await this.connectTab(tabId);
  }

  /**
   * Close one tab, letting go of its debugger first — best-effort (INFRA-930): a renderer frozen in
   * JS never answers the detach or the guard script, and the server's tab-reaper needs close_tab to
   * actually close the hung tab. After TIMEOUTS.DISCONNECT_CUT the tab is removed anyway; the pending
   * detach dies with it and tabs.onRemoved deletes whatever session the disconnect left behind.
   */
  async closeWindow(windowId: number, tabIds: number[], signal?: AbortSignal) {
    // A frozen renderer can block guard cleanup forever; window closure must remain bounded.
    return this.agentWindows.closeWindow(windowId, tabIds, async id => {
      signal?.throwIfAborted();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        await Promise.race([
          this.disconnectTab(id).catch(() => undefined),
          new Promise<void>((resolve, reject) => {
            timer = setTimeout(resolve, TIMEOUTS.DISCONNECT_CUT);
            if (signal) {
              onAbort = () => reject(signal.reason);
              signal.addEventListener('abort', onAbort, { once: true });
              if (signal.aborted) onAbort();
            }
          }),
        ]);
        signal?.throwIfAborted();
      } finally {
        clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
      }
    }, signal);
  }

  async closeTab(tabId: number): Promise<number> {
    if (!Number.isSafeInteger(tabId) || tabId <= 0) throw new Error("Tab ID must be a positive integer");
    await Promise.race([
      this.disconnectTab(tabId).catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, TIMEOUTS.DISCONNECT_CUT)),
    ]);
    await chrome.tabs.remove(tabId);
    // Provenance cleanup is best-effort and must not hold the close response hostage.
    await Promise.race([
      this.agentWindows.prune().catch(() => undefined),
      new Promise<void>(resolve => setTimeout(resolve, TIMEOUTS.DISCONNECT_CUT)),
    ]);
    log.info(`Closed tab: ${tabId}`);
    return tabId;
  }

  /**
   * Re-apply live connection UI on one tab after page navigations/reloads.
   */
  async reapplyLiveConnectionUi(tabId: number): Promise<void> {
    if (!this.sessions.has(tabId)) {
      return;
    }

    await this.setLiveConnectionCloseGuard(tabId, true);
  }

  /**
   * Watch for tabs a click in ONE tab opens. Call this before actions that might open new tabs.
   */
  startNewTabDetection(tabId: number): void {
    const session = this.session(tabId);
    // Clear any previous state
    session.pendingNewTab = null;
    session.popupTargets = 0;
    session.popupGestureUrls = [];

    // Remove existing listener if any
    if (session.newTabListener) {
      chrome.webNavigation.onCreatedNavigationTarget.removeListener(session.newTabListener);
    }

    session.newTabListener = ({ tabId: createdId, sourceTabId, sourceFrameId, url }) => {
      if (sourceTabId !== tabId) return;
      session.popupTargets++;
      session.pendingNewTab = { id: createdId, openerTabId: tabId, sourceFrameId, url, title: '', active: false, connected: false, privatePopupEligible: false };
    };

    chrome.webNavigation.onCreatedNavigationTarget.addListener(session.newTabListener);
    log.debug('[NewTabDetection] Started listening for new tabs');
  }

  beginPopupGesture(tabId: number): void {
    this.session(tabId).popupGesture = true;
  }

  endPopupGesture(tabId: number): void {
    this.session(tabId).popupGesture = false;
  }

  /**
   * Stop watching one tab and return any tab it opened, or null.
   */
  stopNewTabDetection(tabId: number): DetectedPopup | null {
    const session = this.sessions.get(tabId);
    if (!session) return null;

    if (session.newTabListener) {
      chrome.webNavigation.onCreatedNavigationTarget.removeListener(session.newTabListener);
      session.newTabListener = null;
      log.debug('[NewTabDetection] Stopped listening for new tabs');
    }

    const newTab = session.pendingNewTab;
    session.pendingNewTab = null;

    if (newTab) {
      newTab.privatePopupEligible = session.popupTargets === 1 && newTab.sourceFrameId === 0 &&
        !!newTab.url && /^https?:/i.test(newTab.url) && session.popupGestureUrls.length === 1 &&
        session.popupGestureUrls[0] === newTab.url;
      log.info(`[NewTabDetection] Returning detected new tab: ${newTab.id}`);
    }

    return newTab;
  }

  /**
   * Wait for the tab's current load: resolves at once when it is already complete.
   * See `tabLoadWait` for the answer and the failures.
   */
  public waitForTabLoad(tabId: number, timeout: number = TIMEOUTS.TAB_LOAD_WAIT): Promise<boolean> {
    return this.tabLoadWait(tabId, timeout, 'load');
  }

  /**
   * Run `trigger` (a navigation or a reload) and wait for the load it starts. The listeners are
   * armed first, so a load that ends while the trigger is still running is not lost, and a load
   * that was complete before the trigger does not count. If the trigger fails, its own error is
   * the answer. `until` is 'domcontentloaded' to stop at the top frame's DOMContentLoaded;
   * anything else waits for the tab's `complete`.
   */
  public waitForNextTabLoad(
    tabId: number,
    trigger: () => Promise<unknown>,
    timeout: number = TIMEOUTS.TAB_LOAD_WAIT,
    until: 'load' | 'domcontentloaded' = 'load',
  ): Promise<boolean> {
    return this.tabLoadWait(tabId, timeout, until, trigger);
  }

  /**
   * The one bounded wait for a page load. Resolves true at the milestone and false when
   * `timeout` runs out: a page that never finishes loading is not an error, the tab is still
   * ours. Rejects only if the tab is closed or does not exist, or the trigger fails. Every exit
   * removes the listeners and the timer.
   */
  private tabLoadWait(
    tabId: number,
    timeout: number,
    until: 'load' | 'domcontentloaded',
    trigger?: () => Promise<unknown>,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const watchDcl = until === 'domcontentloaded';
      let finished = false;
      const finish = (settle: () => void) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        chrome.tabs.onRemoved.removeListener(onRemoved);
        if (watchDcl) chrome.webNavigation.onDOMContentLoaded.removeListener(onDomContentLoaded);
        settle();
      };
      const loaded = () => finish(() => resolve(true));
      const fail = (error: unknown) => finish(() => reject(error));
      const onUpdated = (id: number, changeInfo: { status?: string }) => {
        if (id === tabId && changeInfo.status === 'complete') loaded();
      };
      const onRemoved = (id: number) => {
        if (id === tabId) fail(new Error(`Tab ${tabId} was closed while loading`));
      };
      const onDomContentLoaded = (details: { tabId: number; frameId: number }) => {
        if (details.tabId === tabId && details.frameId === 0) loaded();
      };
      const timer = setTimeout(() => finish(() => resolve(false)), timeout);

      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.onRemoved.addListener(onRemoved);
      if (watchDcl) chrome.webNavigation.onDOMContentLoaded.addListener(onDomContentLoaded);

      // Run after the listeners are armed. Without a trigger the tab's current state answers.
      const start = trigger ?? (async () => { if ((await chrome.tabs.get(tabId)).status === 'complete') loaded(); });
      new Promise((run) => run(start())).catch(fail); // called now; a synchronous throw is a rejection too
    });
  }

  /**
   * Clear any live-connection UI/guards from old extension builds.
   * Automation tabs must stay unobstructed for agent-driven clicks.
   */
  private async setLiveConnectionCloseGuard(tabId: number, _enabled: boolean): Promise<void> {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        // Without it executeScript waits for document_idle, and a page that never finishes loading never
        // gets there: connecting, switching, closing or leaving that tab would hang (INFRA-699).
        injectImmediately: true,
        func: () => {
          const host = window as unknown as Record<string, unknown>;
          const keys = {
            state: '__agentJakeLiveCloseGuardMessage',
            handler: '__agentJakeLiveCloseGuardHandler',
            banner: '__agentJakeLiveCloseGuardBanner',
            moveHandler: '__agentJakeLiveBannerMoveHandler',
            overlay: '__agentJakeLiveCloseGuardOverlay',
            dismissed: '__agentJakeLiveCloseGuardOverlayDismissed',
            style: '__agentJakeLiveCloseGuardStyle',
          };

          const existingBeforeUnload = host[keys.handler];
          if (typeof existingBeforeUnload === 'function') {
            window.removeEventListener('beforeunload', existingBeforeUnload as EventListener);
          }

          const moveHandler = host[keys.moveHandler];
          if (typeof moveHandler === 'function') {
            window.removeEventListener('mousemove', moveHandler as EventListener);
          }

          for (const key of [keys.banner, keys.overlay, keys.style]) {
            const element = host[key] as Element | undefined;
            element?.remove?.();
            host[key] = null;
          }

          host[keys.state] = '';
          host[keys.handler] = null;
          host[keys.moveHandler] = null;
          host[keys.dismissed] = null;
          window.onbeforeunload = null;

          document.querySelectorAll(
            '.agent-jake-live-banner, .agent-jake-live-overlay, #agent-jake-live-close-guard-style'
          ).forEach((element) => element.remove());
        },
      });
    } catch {
      // Best effort: restricted pages cannot be scripted.
    }
  }

}
