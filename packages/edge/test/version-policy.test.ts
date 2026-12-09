import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { summary } from '../src/cli.ts';
import { rig, type Rig } from './harness.ts';

/**
 * The Claude Code version policy in a whole sweep (12/2): a minimum version, not a pinned one;
 * a new `@builtin` plugin allowed and warned about; a plugin that is not built in refused
 * unless the config's `allowPlugins` names it, and then reported every sweep.
 */

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const saved = (rig: Rig, id: string) => JSON.parse(readFileSync(join(rig.config.dataDir, 'runs', `${id}.json`), 'utf8')) as Record<string, unknown>;
const everyStep = <T>(o: T) => ({ reader: o, extractor: o, ruler: o });

describe('the Claude Code version policy in a sweep', () => {
  it('a newer Claude Code with a new @builtin plugin runs; the run record and the summary warn', async () => {
    const mod = { name: 'cc-plugin-new-mod', path: 'builtin', source: 'cc-plugin-new-mod@builtin' };
    r = await rig({ scenario: { init: everyStep({ version: '2.1.400', extraPlugins: [mod] }) } });
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(rep.refusals).toEqual([]);
    expect(rep.rulings).toBe(7);
    expect(rep.claudeCodeVersions).toEqual(['2.1.400']);
    expect(rep.newBuiltins).toEqual([{ name: 'cc-plugin-new-mod', version: '2.1.400' }]);
    expect(rep.unknownVersions).toEqual(['2.1.400']);
    const rec = saved(r, rep.sweepId);
    expect(rec['newBuiltins']).toEqual([{ name: 'cc-plugin-new-mod', version: '2.1.400' }]);
    expect(rec['unknownVersions']).toEqual(['2.1.400']);
    const s = summary(rep);
    expect(s).toContain('WARNING: new built-in plugin cc-plugin-new-mod on Claude Code 2.1.400: allowed by its @builtin source; review');
    expect(s).toContain('Claude Code 2.1.400 is not on the edge\'s known-version record: accepted (at or above the minimum 2.1.334); information only');
    // Plugin notes stay on this machine.
    expect(JSON.stringify(r.api.requests)).not.toContain('cc-plugin-new-mod');
  });

  it('2.1.335 (the 12/2 auto-update) with its built-ins runs, with no warning', async () => {
    r = await rig({ scenario: { init: everyStep({ version: '2.1.335' }) } });
    const rep = await r.run();
    expect(rep.refusals).toEqual([]);
    expect(rep.rulings).toBe(7);
    expect(rep.claudeCodeVersions).toEqual(['2.1.335']);
    expect(rep.newBuiltins).toEqual([]);
    expect(rep.unknownVersions).toEqual([]);
    expect(rep.allowedPlugins).toEqual([]);
    expect(summary(rep)).not.toMatch(/WARNING: new built-in|known-version record|allowed by your config/);
  });

  it('Claude Code below the minimum: every agent step stops, and the summary says to update', async () => {
    r = await rig({ scenario: { init: everyStep({ version: '2.1.333' }) } });
    const rep = await r.run();
    expect(rep.refusals).toHaveLength(1);
    expect(rep.refusals[0]).toMatchObject({ step: 'reader', code: 'VERSION_TOO_OLD' });
    expect(rep.callsByStep).toEqual({ reader: 1, extractor: 0, ruler: 0, summarizer: 0, drafter: 0 });
    expect(rep.rulings).toBe(0);
    const s = summary(rep);
    expect(s).toContain('Claude Code 2.1.333 is older than the minimum 2.1.334: update Claude Code');
    expect(s).toMatch(/stop: reader refused \(VERSION_TOO_OLD: .*\)\. Update Claude Code \(for example `claude update`\), then run the sweep again; no further agent step this sweep/);
  });

  it('a plugin that is not built in stops the sweep, unless allowPlugins names it; then every sweep reports it', async () => {
    const org = { name: 'org-hooks', path: '/managed/org-hooks', source: 'org-hooks@managed' };
    const init = everyStep({ extraPlugins: [org] });
    r = await rig({ scenario: { init } });
    const off = await r.run();
    expect(off.refusals).toHaveLength(1);
    expect(off.refusals[0]).toMatchObject({ step: 'reader', code: 'PLUGIN_NOT_BUILTIN', detail: 'not built in and not in allowPlugins: org-hooks (org-hooks@managed)' });
    expect(off.callsByStep).toEqual({ reader: 1, extractor: 0, ruler: 0, summarizer: 0, drafter: 0 });
    await r.close();

    r = await rig({ scenario: { init }, config: { allowPlugins: ['org-hooks'] } });
    const on = await r.run();
    expect(on.refusals).toEqual([]);
    expect(on.rulings).toBe(7);
    expect(on.allowedPlugins).toEqual([{ name: 'org-hooks', source: 'org-hooks@managed' }]);
    expect(saved(r, on.sweepId)['allowedPlugins']).toEqual([{ name: 'org-hooks', source: 'org-hooks@managed' }]);
    expect(summary(on)).toContain('allowed by your config: org-hooks (org-hooks@managed)');
    const again = await r.run();
    expect(summary(again)).toContain('allowed by your config: org-hooks (org-hooks@managed)');
  });
});
