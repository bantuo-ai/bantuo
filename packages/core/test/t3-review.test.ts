import { describe, expect, it } from 'vitest';
import { cutCodePoints } from '../src/text.ts';
import { DEFAULT_DEEP_LINK_HOSTS, deepLinkHostsOf, manifestHash, PackManifest } from '../src/wire.ts';
import { MANIFEST } from './fixtures.ts';

/** Review of T3 P3/P4 (12/2): the shared code-point cutter, and deep-link hosts declared by the pack. */

describe('cutCodePoints', () => {
  it('cuts to the unit cap without splitting a surrogate pair', () => {
    expect(cutCodePoints('abcdef', 4)).toBe('abcd');
    expect(cutCodePoints(`ab😀`, 3)).toBe('ab');
    expect(cutCodePoints(`ab😀`, 4)).toBe('ab😀');
    expect(cutCodePoints('😀😀😀', 5)).toBe('😀😀');
    expect(cutCodePoints('', 10)).toBe('');
    expect(cutCodePoints('  x  ', 10)).toBe('  x  ');
  });
});

describe('deepLinkHosts (manifest)', () => {
  it('is optional: a manifest without it keeps its hash and gets the channel default', () => {
    expect(PackManifest.parse(MANIFEST)).toEqual(MANIFEST);
    expect(manifestHash(MANIFEST)).toBe(manifestHash(PackManifest.parse(MANIFEST)));
    expect(deepLinkHostsOf({ ...MANIFEST, channel: 'linkedin' })).toEqual(DEFAULT_DEEP_LINK_HOSTS['linkedin']);
    expect(deepLinkHostsOf({ ...MANIFEST, channel: 'email' })).toEqual([]);
  });
  it('a declared list wins; hosts are plain lower-case names with no port, scheme, path or wildcard', () => {
    expect(deepLinkHostsOf({ ...MANIFEST, channel: 'email', deepLinkHosts: ['mail.google.com'] })).toEqual(['mail.google.com']);
    for (const bad of ['WWW.LINKEDIN.COM', 'www.linkedin.com:443', 'https://www.linkedin.com', 'www.linkedin.com/x', '*.linkedin.com', 'localhost', 'www.lınkedin.com', 'a..b.com', '-a.com', 'a.com.', '']) {
      expect(PackManifest.safeParse({ ...MANIFEST, deepLinkHosts: [bad] }).success, bad).toBe(false);
    }
    expect(PackManifest.safeParse({ ...MANIFEST, deepLinkHosts: ['www.xn--linkedn-yxa.com'] }).success).toBe(true); // punycode is a name like any other: it must be listed to pass
    expect(PackManifest.safeParse({ ...MANIFEST, deepLinkHosts: ['a.com', 'a.com'] }).success).toBe(false);
    expect(PackManifest.safeParse({ ...MANIFEST, deepLinkHosts: [] }).success).toBe(false);
  });
});
