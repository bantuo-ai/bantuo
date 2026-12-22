import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// `npm run deps` (scripts/deps.mjs): core and packs are rebuilt before the edge's check and test only when their build
// is not current, so the edge never rewrites core's dist/ while the gate's other packages load it (12/19, the verify flake).
const deps = (await import('../scripts/deps.mjs' as string)) as {
  STAMP: string;
  stale(pkg: string): boolean;
  buildDeps(root: string, names?: string[], run?: (pkg: string) => void): string[];
};
const bantuo = fileURLToPath(new URL('../../', import.meta.url));
const scriptOf = (name: string) => (JSON.parse(readFileSync(join(bantuo, name, 'package.json'), 'utf8')) as { scripts: { build: string } }).scripts.build;
const edgeModules = fileURLToPath(new URL('../node_modules', import.meta.url));

let roots: string[] = [];
afterEach(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); roots = []; });

/** A package like core: src/, tsconfig.build.json and core's own `build` script; tsc from the edge's node_modules. */
function pkg(root: string, name: string, src: Record<string, string> = { 'a.ts': 'export const a: number = 1;\n' }): string {
  const dir = join(root, name);
  mkdirSync(join(dir, 'src'), { recursive: true });
  for (const [f, t] of Object.entries(src)) writeFileSync(join(dir, 'src', f), t);
  writeFileSync(join(dir, 'tsconfig.build.json'), JSON.stringify({ compilerOptions: { rootDir: 'src', outDir: 'dist', module: 'nodenext', target: 'es2022', strict: true }, include: ['src'] }));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, type: 'module', scripts: { build: scriptOf('core') } }));
  symlinkSync(edgeModules, join(dir, 'node_modules'));
  return dir;
}
const build = (dir: string) => spawnSync('npm', ['run', 'build', '--silent'], { cwd: dir, encoding: 'utf8' });
const past = (f: string, secondsAgo: number) => { const t = Date.now() / 1000 - secondsAgo; utimesSync(f, t, t); };
const root = () => { const r = mkdtempSync(join(tmpdir(), 'bantuo-deps-')); roots.push(r); return r; };

describe('the build stamp (dist/.built)', () => {
  it('core and packs build with the same script, which removes the stamp first and writes it only after tsc exits 0', () => {
    expect(scriptOf('packs')).toBe(scriptOf('core'));
    expect(scriptOf('core')).toBe(`rm -f dist/${deps.STAMP} && tsc -p tsconfig.build.json && touch dist/${deps.STAMP}`);
  });

  it('a build that succeeded is current; a leftover output of a deleted source does not make it stale', () => {
    const p = pkg(root(), 'core');
    expect(build(p).status).toBe(0);
    expect(existsSync(join(p, 'dist', deps.STAMP))).toBe(true);
    expect(deps.stale(p)).toBe(false);
    // tsc never deletes the output of a source that was removed: an old file in dist/ (12/3 in the founder's clone).
    writeFileSync(join(p, 'dist', 'gone.js'), 'export {};\n');
    past(join(p, 'dist', 'gone.js'), 86400 * 16);
    expect(deps.stale(p)).toBe(false);
  });

  it('a FAILED build (tsc writes its .js on a type error and exits non-zero) leaves no stamp: the next run builds again', () => {
    const p = pkg(root(), 'core');
    expect(build(p).status).toBe(0);
    writeFileSync(join(p, 'src', 'a.ts'), 'export const a: number = "not a number";\n');
    const r = build(p);
    expect(r.status).not.toBe(0);
    expect(existsSync(join(p, 'dist', 'a.js'))).toBe(true); // the output is there, newer than every source
    expect(existsSync(join(p, 'dist', deps.STAMP))).toBe(false);
    expect(deps.stale(p)).toBe(true);
  });

  it('stale: no stamp; a source, tsconfig or package.json newer than it; a source with no built file (even an old one)', () => {
    const p = pkg(root(), 'core', { 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n' });
    expect(deps.stale(p)).toBe(true); // never built
    expect(build(p).status).toBe(0);
    past(join(p, 'dist', deps.STAMP), 60);
    for (const f of [join(p, 'src', 'a.ts'), join(p, 'tsconfig.build.json'), join(p, 'package.json')]) {
      for (const g of [join(p, 'src', 'a.ts'), join(p, 'src', 'b.ts'), join(p, 'tsconfig.build.json'), join(p, 'package.json')]) past(g, 120);
      expect(deps.stale(p)).toBe(false);
      writeFileSync(f, readFileSync(f)); // touched now: newer than the stamp
      expect(deps.stale(p), f).toBe(true);
    }
    for (const g of [join(p, 'src', 'a.ts'), join(p, 'tsconfig.build.json'), join(p, 'package.json')]) past(g, 120);
    writeFileSync(join(p, 'src', 'c.ts'), 'export const c = 3;\n');
    past(join(p, 'src', 'c.ts'), 120); // copied in with an old time: still stale, it has no built file
    expect(deps.stale(p)).toBe(true);
  });
});

describe('buildDeps (what `npm run deps` runs)', () => {
  it('current builds are left alone: nothing is run and dist/ is untouched', () => {
    const r = root();
    for (const n of ['core', 'packs']) expect(build(pkg(r, n)).status).toBe(0);
    const ran: string[] = [];
    expect(deps.buildDeps(r, ['core', 'packs'], (p) => { ran.push(p); })).toEqual([]);
    expect(ran).toEqual([]);
    expect(existsSync(join(r, 'core', 'dist', 'a.js'))).toBe(true);
  });

  it('a stale core is rebuilt from an empty dist/ (outputs of deleted sources go), and packs after it', () => {
    const r = root();
    for (const n of ['core', 'packs']) expect(build(pkg(r, n)).status).toBe(0);
    writeFileSync(join(r, 'core', 'dist', 'gone.js'), 'export {};\n');
    writeFileSync(join(r, 'core', 'src', 'a.ts'), 'export const a: number = 2;\n');
    const seen: Record<string, boolean> = {};
    expect(deps.buildDeps(r, ['core', 'packs'], (p) => { seen[p] = existsSync(join(p, 'dist')); expect(build(p).status).toBe(0); })).toEqual(['core', 'packs']);
    expect(seen).toEqual({ [join(r, 'core')]: false, [join(r, 'packs')]: false });
    expect(existsSync(join(r, 'core', 'dist', 'gone.js'))).toBe(false);
    expect(deps.stale(join(r, 'core'))).toBe(false);
  });

  it('only packs stale: core is left alone', () => {
    const r = root();
    for (const n of ['core', 'packs']) expect(build(pkg(r, n)).status).toBe(0);
    rmSync(join(r, 'packs', 'dist', deps.STAMP));
    const ran: string[] = [];
    expect(deps.buildDeps(r, ['core', 'packs'], (p) => { ran.push(p); })).toEqual(['packs']);
    expect(ran).toEqual([join(r, 'packs')]);
  });
});
