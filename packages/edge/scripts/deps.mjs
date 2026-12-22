// Build core, then packs, ONLY when their build is not current (`npm run deps`, before check and test).
// 12/19: it rebuilt both every time. The quality gate builds them first and then runs edge, verify and plane side by
// side, so the edge's two rebuilds rewrote core's dist/ while the other two packages were loading it: a file read
// half-written fails that package's run for nothing (reproduced: verify's CLI exited 1 with "does not provide an
// export named"). Now a current build is left alone.
//
// "Current" is a stamp, `dist/.built`, that the package's own `build` script writes only after tsc exits 0 (and
// removes before it starts): so a failed build (tsc still writes its .js on a type error) leaves no stamp and the
// next run builds again, and leftover outputs of a deleted source never make a build look stale. A source, tsconfig or
// package.json newer than the stamp, or a source with no built file, is stale. A stale build is rebuilt from an empty
// dist/ (outputs of deleted sources go), and a core rebuild rebuilds packs, which is built against it.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STAMP = '.built';

function files(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
}

/** True when the package's build is not current: no stamp, an input newer than it, or a source with no built file. */
export function stale(pkg) {
  const src = join(pkg, 'src');
  const dist = join(pkg, 'dist');
  const stamp = join(dist, STAMP);
  if (!existsSync(stamp)) return true;
  const built = statSync(stamp).mtimeMs;
  const inputs = [...files(src), ...readdirSync(pkg).filter((f) => /^tsconfig.*\.json$|^package\.json$/.test(f)).map((f) => join(pkg, f))];
  for (const f of inputs) {
    if (statSync(f).mtimeMs > built) return true;
    if (f.endsWith('.ts') && !f.endsWith('.d.ts') && f.startsWith(src) && !existsSync(join(dist, f.slice(src.length).replace(/\.ts$/, '.js')))) return true;
  }
  return false;
}

/** Build each of `names` under `root` that is stale, in order; once one is rebuilt, every later one is too. */
export function buildDeps(root, names = ['core', 'packs'], run = (pkg) => execFileSync('npm', ['run', 'build', '--prefix', pkg], { stdio: 'inherit' })) {
  const built = [];
  for (const name of names) {
    const pkg = join(root, name);
    if (!built.length && !stale(pkg)) continue;
    rmSync(join(pkg, 'dist'), { recursive: true, force: true });
    run(pkg);
    built.push(name);
  }
  return built;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) buildDeps(fileURLToPath(new URL('../..', import.meta.url)));
