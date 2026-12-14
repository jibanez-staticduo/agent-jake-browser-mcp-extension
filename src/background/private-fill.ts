import { z } from 'zod';
import type { TabManager } from './tab-manager';
import { isExtensionReloading } from './self-update';

const STORAGE_KEY = 'ajb.privateFillTabs';
const target = z.object({ targetTabId: z.number().int().positive(), sessionId: z.string().min(1) });
const field = target.extend({
  alias: z.string(), origin: z.string(), authorizedSelector: z.string(), inputType: z.enum(['password', 'text']),
  selector: z.string().optional(), ref: z.string().optional(),
});
const write = target.extend({ ticket: z.string().uuid(), value: z.string().min(1).max(16_384) });
const submit = target.extend({ alias: z.string(), origin: z.string(), authorizedSelector: z.string() });
type Grant = z.infer<typeof field> & { documentId: string; windowId: number; url: string; ticket: string; expires: number; connectionSignal?: AbortSignal };

export function isPrivateFillMessage(type: string): boolean {
  return type === 'private_fill_prepare' || type === 'private_fill_write' || type === 'private_fill_submit';
}

async function currentDocument(tabId: number, origin: string) {
  const [tab, frame] = await Promise.all([chrome.tabs.get(tabId), chrome.webNavigation.getFrame({ tabId, frameId: 0 })]);
  if (!tab.url || tab.pendingUrl || tab.status === 'loading' || !frame || frame.errorOccurred ||
      frame.documentLifecycle !== 'active' || frame.parentFrameId !== -1 || frame.url !== tab.url) return;
  const url = new URL(frame.url);
  if (!['https:', 'http:'].includes(url.protocol) || url.origin !== origin) return;
  return { documentId: frame.documentId, windowId: tab.windowId, url: frame.url };
}

async function inDocument(tabId: number, documentId: string, action: string, payload: Record<string, unknown>) {
  const response = await chrome.tabs.sendMessage(tabId, { action, payload }, { documentId });
  return response?.success === true && response.data === true;
}

export class PrivateFill {
  private readonly pending = new Map<number, Grant>();
  private readonly filled = new Map<number, Grant>();
  private readonly protectedTabs = new Set<number>();

  async initialize(): Promise<void> {
    const stored = (await chrome.storage.session.get(STORAGE_KEY))[STORAGE_KEY];
    if (Array.isArray(stored)) {
      const tabs = new Set((await chrome.tabs.query({})).map(tab => tab.id));
      for (const id of stored) if (tabs.has(id)) this.protectedTabs.add(id);
    }
    chrome.tabs.onRemoved.addListener(id => {
      this.pending.delete(id);
      this.filled.delete(id);
      if (this.protectedTabs.delete(id)) void this.save().catch(() => undefined);
    });
    chrome.tabs.onReplaced?.addListener((added, removed) => {
      this.pending.delete(removed);
      this.filled.delete(removed);
      if (this.protectedTabs.delete(removed)) {
        this.protectedTabs.add(added);
        void this.save().catch(() => undefined);
      }
    });
    // Invalidate a ticket even if the original document returns from BFCache.
    const invalidate = ({ tabId, frameId }: { tabId: number; frameId: number }) => {
      if (frameId === 0) this.pending.delete(tabId);
    };
    chrome.webNavigation.onBeforeNavigate?.addListener(event => {
      invalidate(event);
      if (event.frameId === 0) this.filled.delete(event.tabId);
    });
    chrome.webNavigation.onHistoryStateUpdated?.addListener(invalidate);
    chrome.webNavigation.onReferenceFragmentUpdated?.addListener(invalidate);
  }

  private save() {
    // Only browser-local tab IDs survive service-worker suspension. Tickets and values never do.
    return chrome.storage.session.set({ [STORAGE_KEY]: [...this.protectedTabs] });
  }

  isProtected(tabId: number): boolean {
    return this.protectedTabs.has(tabId);
  }

  hasProtectedTabs(): boolean {
    return this.protectedTabs.size > 0;
  }

  async handle(type: string, payload: unknown, signal: AbortSignal, browser: TabManager, connectionSignal?: AbortSignal) {
    signal.throwIfAborted();
    if (type === 'private_fill_prepare') {
      const request = field.parse(payload);
      if (isExtensionReloading() || this.isProtected(request.targetTabId)) return { prepared: false };
      const document = await currentDocument(request.targetTabId, request.origin);
      if (!document) return { prepared: false };
      signal.throwIfAborted();
      const ticket = crypto.randomUUID();
      const ready = await inDocument(request.targetTabId, document.documentId, 'privateFieldPrepare', {
        origin: request.origin, authorizedSelector: request.authorizedSelector, inputType: request.inputType,
        selector: request.selector, ref: request.ref, ticket,
      });
      signal.throwIfAborted();
      if (!ready || isExtensionReloading()) return { prepared: false };
      this.pending.set(request.targetTabId, { ...request, ...document, ticket, expires: Date.now() + 20_000, connectionSignal });
      return { ticket };
    }

    if (type === 'private_fill_write') {
      const request = write.parse(payload);
      const grant = this.pending.get(request.targetTabId);
      if (!grant || grant.ticket !== request.ticket || grant.sessionId !== request.sessionId || grant.connectionSignal !== connectionSignal ||
          Date.now() > grant.expires || this.isProtected(request.targetTabId)) return { filled: false };
      if (!await this.isCurrent(grant, true) || this.pending.get(request.targetTabId) !== grant || isExtensionReloading()) return { filled: false };
      signal.throwIfAborted();
      this.protectedTabs.add(request.targetTabId);
      let dispatched = false;
      try {
        browser.eventsFor(request.targetTabId).reset();
        await this.save();
        signal.throwIfAborted();
        if (!await this.isCurrent(grant, true) || this.pending.get(request.targetTabId) !== grant) return { filled: false };
        signal.throwIfAborted();
        this.pending.delete(request.targetTabId);
        dispatched = true;
      } finally {
        if (!dispatched) {
          this.protectedTabs.delete(request.targetTabId);
          await this.save().catch(() => undefined);
        }
      }
      const filled = await inDocument(request.targetTabId, grant.documentId, 'privateFieldWrite', {
        ticket: request.ticket, value: request.value,
      });
      if (filled) this.filled.set(request.targetTabId, grant);
      return { filled };
    }

    const request = submit.parse(payload);
    const grant = this.filled.get(request.targetTabId);
    if (!grant || grant.connectionSignal !== connectionSignal || grant.alias !== request.alias || grant.origin !== request.origin || grant.authorizedSelector !== request.authorizedSelector ||
        grant.sessionId !== request.sessionId || !await this.isCurrent(grant)) return { submitted: false };
    signal.throwIfAborted();
    const submitted = await inDocument(request.targetTabId, grant.documentId, 'privateFieldSubmit', { ticket: grant.ticket });
    if (submitted) this.filled.delete(request.targetTabId);
    return { submitted };
  }

  private async isCurrent(grant: Grant, matchUrl = false): Promise<boolean> {
    const current = await currentDocument(grant.targetTabId, grant.origin);
    return current?.documentId === grant.documentId && current.windowId === grant.windowId && (!matchUrl || current.url === grant.url);
  }
}
