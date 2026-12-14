import { getCurrentSnapshot, getElementByRef } from './aria-tree';
import { getCompactElementByRef } from './compact-state';
import { CONFIG } from '@/types/config';

type Field = { origin: string; authorizedSelector: string; inputType: 'password' | 'text' };
type Prepared = { ticket: string; element: HTMLInputElement; form: HTMLFormElement | null; field: Field; url: string; expires: number };
let prepared: Prepared | undefined;
let filled: Prepared | undefined;

function findField(field: Field): HTMLInputElement | undefined {
  if (window !== window.top || location.origin !== field.origin) return;
  const matches = document.querySelectorAll(field.authorizedSelector);
  const el = matches[0];
  if (matches.length === 1 && el instanceof HTMLInputElement && el.type === field.inputType &&
      !el.matches(':disabled') && !el.readOnly && el.getClientRects().length > 0) return el;
}

export function preparePrivateField(field: Field & { selector?: string; ref?: string; ticket: string }) {
  prepared = undefined;
  const element = findField(field);
  if (!element || Boolean(field.selector) === Boolean(field.ref)) return false;
  let requested: NodeListOf<Element> | Array<Element | null>;
  if (field.selector) requested = document.querySelectorAll(field.selector);
  else if (field.ref && /^\d+$/.test(field.ref)) requested = [getCompactElementByRef(field.ref, CONFIG.MAX_SNAPSHOT_AGE_MS) ?? null];
  else if (field.ref && getCurrentSnapshot()) requested = [getElementByRef(field.ref)];
  else return false;
  if (requested.length !== 1 || requested[0] !== element) return false;
  prepared = {
    ticket: field.ticket, element, form: element.form,
    field: { origin: field.origin, authorizedSelector: field.authorizedSelector, inputType: field.inputType },
    url: location.href, expires: Date.now() + 24_000,
  };
  return true;
}

export function writePrivateField({ ticket, value }: { ticket: string; value: string }) {
  const grant = prepared;
  prepared = undefined;
  if (!grant || grant.ticket !== ticket || Date.now() > grant.expires || location.href !== grant.url || findField(grant.field) !== grant.element ||
      grant.element.form !== grant.form || !value || /[\r\n\0]/.test(value)) return false;

  const input = grant.element;
  if (input.maxLength >= 0 && value.length > input.maxLength) return false;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  if (findField(grant.field) !== input || input.form !== grant.form || input.value !== value) return false;
  filled = grant;
  return true;
}

export async function submitPrivateField({ ticket }: { ticket: string }) {
  const grant = filled;
  if (!grant || grant.ticket !== ticket || findField(grant.field) !== grant.element || !grant.element.value) return false;
  const { form } = grant;
  if (!form) return false;
  const read = (key: 'method' | 'target' | 'action' | 'enctype'): string =>
    Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, key)!.get!.call(form);
  const allowed = () => {
    if (grant.element.form !== form || findField(grant.field) !== grant.element || read('method') !== 'post') return;
    const target = read('target') || document.querySelector('base[target]')?.getAttribute('target') || '_self';
    const destination = new URL(read('action'), location.href);
    if (target.toLowerCase() === '_self' && destination.origin === grant.field.origin) return destination;
  };
  if (!allowed() || !HTMLFormElement.prototype.checkValidity.call(form)) return false;
  const destination = allowed();
  if (!destination) return false;
  const enctype = read('enctype');
  if (enctype !== 'application/x-www-form-urlencoded' && enctype !== 'multipart/form-data') return false;
  const data = new FormData(form);
  if (allowed()?.href !== destination.href || read('enctype') !== enctype) return false;
  const encoded = new URLSearchParams();
  if (enctype === 'application/x-www-form-urlencoded') {
    for (const [name, value] of data) encoded.append(name, typeof value === 'string' ? value : value.name);
  }
  filled = undefined;
  // The receiving page can observe the form data. Pin the network destination and do not follow redirects.
  void fetch(destination, {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'manual',
    body: enctype === 'multipart/form-data' ? data : encoded,
  }).catch(() => undefined);
  return true;
}
