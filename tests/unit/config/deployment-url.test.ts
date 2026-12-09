import { describe, expect, it } from 'vitest';
import { resolveDeploymentUrl } from '@/config/runtime';

const base = {
  hasManual: false, hasBundleConfig: false, source: undefined, allowRefresh: true,
  latestUrl: 'https://agent-browser.staticduo.com/download/latest.json',
  fetchedWsUrl: 'wss://agent-browser.staticduo.com/ws', currentUrl: '',
};

describe('resolveDeploymentUrl', () => {
  it('takes the deployment URL when the install has none of its own', () => {
    expect(resolveDeploymentUrl(base)).toBe('wss://agent-browser.staticduo.com/ws');
  });

  it('never overrides a manual URL', () => {
    expect(resolveDeploymentUrl({ ...base, hasManual: true, source: 'manual', currentUrl: 'wss://mine/ws' })).toBeNull();
  });

  it('leaves a packaged config.json in charge', () => {
    expect(resolveDeploymentUrl({ ...base, hasBundleConfig: true })).toBeNull();
  });

  it('stays local-only when no feed URL was baked (dev)', () => {
    expect(resolveDeploymentUrl({ ...base, latestUrl: '' })).toBeNull();
  });

  it('rejects a wsUrl the server did not supply or that is not usable', () => {
    expect(resolveDeploymentUrl({ ...base, fetchedWsUrl: undefined })).toBeNull();
    expect(resolveDeploymentUrl({ ...base, fetchedWsUrl: '' })).toBeNull();
    expect(resolveDeploymentUrl({ ...base, fetchedWsUrl: 'wss://' })).toBeNull();
    expect(resolveDeploymentUrl({ ...base, fetchedWsUrl: 42 })).toBeNull();
  });

  it('refreshes a URL it supplied itself only when allowed and changed', () => {
    expect(resolveDeploymentUrl({ ...base, hasManual: true, source: 'deployment', currentUrl: 'wss://old/ws' }))
      .toBe('wss://agent-browser.staticduo.com/ws');
    expect(resolveDeploymentUrl({ ...base, hasManual: true, source: 'deployment', currentUrl: 'wss://agent-browser.staticduo.com/ws' }))
      .toBeNull();
    expect(resolveDeploymentUrl({ ...base, hasManual: true, source: 'deployment', allowRefresh: false, currentUrl: 'wss://old/ws' }))
      .toBeNull();
  });
});
