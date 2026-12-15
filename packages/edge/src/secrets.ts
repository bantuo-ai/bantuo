import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';

/**
 * Secrets the edge keeps: the seat token (from `bantuo login`, later) and the key that
 * encrypts the local store. On macOS both live in the login keychain; tests use the
 * in-memory store. Nothing here is ever written to a file or a log.
 */
export interface SecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
}

/** `xToken` (12/14): the X API app-only Bearer token (`bantuo-edge x-key set`), read by `sweep --channel x` only. */
export const SECRET = { seatToken: 'seat-token', storeKey: 'store-key', xToken: 'x-api-token' } as const;

export class MemorySecrets implements SecretStore {
  private readonly m = new Map<string, string>();
  constructor(init: Record<string, string> = {}) { for (const [k, v] of Object.entries(init)) this.m.set(k, v); }
  async get(name: string) { return this.m.get(name) ?? null; }
  async set(name: string, value: string) { this.m.set(name, value); }
}

type Run = (args: string[]) => Promise<{ code: number; stdout: string }>;

const run: Run = (args: string[]) => new Promise<{ code: number; stdout: string }>((resolve) => {
  execFile('security', args, { timeout: 30_000 }, (err, stdout) => {
    const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
    resolve({ code, stdout: String(stdout) });
  });
});

/**
 * The macOS login keychain, one generic password per name under one service.
 *
 * Known limit (security review F8d, 12/2; left open, see the README): an item that
 * `security add-generic-password` creates trusts `/usr/bin/security`, so any process running
 * as the same user can read it with `security find-generic-password -w`, without a prompt.
 * Narrowing the item's access list does not help while the edge itself reads through that
 * same binary: `-T ""` (no trusted app) makes every read, the edge's included, ask the person
 * in a dialog, which a scheduled sweep cannot answer; trusting only `security` is the
 * default. A closer fit needs a native keychain call from a signed binary. Until then the
 * seat token and the store key are as safe as the user account.
 */
/** `security`'s exit code when the item is not in the keychain (errSecItemNotFound). */
export const KEYCHAIN_NOT_FOUND = 44;

export class KeychainSecrets implements SecretStore {
  private readonly service: string;
  private readonly run: Run;
  /** `runner`: tests only (the `security` binary is the default). */
  constructor(service: string, runner: Run = run) { this.service = service; this.run = runner; }
  async get(name: string) {
    const r = await this.run(['find-generic-password', '-s', this.service, '-a', name, '-w']);
    // Only exit 44 (errSecItemNotFound) means "not there". Any other failure (a locked keychain, a timeout, a killed
    // `security`) throws: read as "not found", `storeKey` would make a fresh key and overwrite the real one with `-U`,
    // and the store could never be opened again (GAP-198 b).
    if (r.code === KEYCHAIN_NOT_FOUND) return null;
    if (r.code !== 0) throw new Error(`could not read ${name} from the keychain (security exit ${r.code})`);
    const v = r.stdout.replace(/\n$/, '');
    // An empty answer on exit 0 is not "not found" either (only exit 44 is): read as absent, `storeKey` would overwrite.
    if (!v.length) throw new Error(`could not read ${name} from the keychain (an empty value)`);
    return v;
  }
  async set(name: string, value: string) {
    // `-w value` is on the command line for the moment the call runs; `security` offers no stdin form.
    const r = await this.run(['add-generic-password', '-U', '-s', this.service, '-a', name, '-w', value]);
    if (r.code !== 0) throw new Error(`could not write ${name} to the keychain (security exit ${r.code})`);
  }
}

/** The store key: 32 random bytes, base64, made on first use and kept in the secret store. */
export async function storeKey(secrets: SecretStore): Promise<Buffer> {
  const have = await secrets.get(SECRET.storeKey);
  if (have) {
    const k = Buffer.from(have, 'base64');
    if (k.length !== 32) throw new Error('the store key in the keychain is not 32 bytes');
    return k;
  }
  const k = randomBytes(32);
  await secrets.set(SECRET.storeKey, k.toString('base64'));
  return k;
}
