import { describe, expect, it } from 'vitest';
import { resolveSetupInstances } from '@/config/setup-instances';

const dest = (name: string) => ({
  name, origin: `https://${name}.test`, wsUrl: `wss://${name}.test/ws`,
  baseUrl: 'https://x.test/v1', mcpUrl: 'https://y.test/mcp',
});

describe('resolveSetupInstances', () => {
  it('falls back to the StaticDuo defaults when unset', () => {
    for (const raw of [undefined, '', '   ']) {
      const out = resolveSetupInstances(raw);
      expect(Object.keys(out)).toEqual(['nas', 'defend', 'ari']);
    }
  });

  it('uses a deployment-supplied list instead of the defaults', () => {
    const out = resolveSetupInstances(JSON.stringify({ casa: dest('casa') }));
    expect(Object.keys(out)).toEqual(['casa']);
    expect(out.casa.wsUrl).toBe('wss://casa.test/ws');
  });

  it('an empty object disables the one-click destinations', () => {
    expect(resolveSetupInstances('{}')).toEqual({});
  });

  it('falls back to the defaults on malformed or invalid input', () => {
    expect(Object.keys(resolveSetupInstances('not json'))).toEqual(['nas', 'defend', 'ari']);
    expect(Object.keys(resolveSetupInstances('[]'))).toEqual(['nas', 'defend', 'ari']);
    // http origin / non-wss wsUrl / a bad entry alongside a good one: all-or-nothing.
    const bad = { ok: dest('ok'), bad: { ...dest('bad'), origin: 'http://insecure.test' } };
    expect(Object.keys(resolveSetupInstances(JSON.stringify(bad)))).toEqual(['nas', 'defend', 'ari']);
  });
});
