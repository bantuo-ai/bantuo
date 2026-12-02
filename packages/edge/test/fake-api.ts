import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HoldsPost, ItemsPost, manifestDecisionTypes, manifestHash, PackPost, parseDecisionType, RulingsPost, type PackManifest } from '@bantuo/core';

/**
 * An in-process stand-in for the plane's seat API, for the edge's tests. It checks every
 * body against core's wire schemas (strict: an unknown field is a 400, as on the plane),
 * keeps just enough state to answer like the plane, and records every request exactly as
 * it arrived, so a test can say what left the machine.
 */

export interface Captured { readonly method: string; readonly path: string; readonly auth: string | undefined; readonly raw: string }

export interface FakeApiOptions {
  /** Every request answers 503. */
  down?: boolean;
  /** Every request answers 401 SEAT_REVOKED. */
  revoked?: boolean;
  /** Answer 503 to the first n requests on a path. */
  failFirst?: Record<string, number>;
}

export class FakeApi {
  readonly requests: Captured[] = [];
  readonly manifests = new Map<string, PackManifest>();
  readonly items = new Map<string, { itemId: string; kind: string; contentHash: string; manifestHash: string }>();
  readonly holds = new Map<string, string>();
  readonly rulings: unknown[] = [];
  opts: FakeApiOptions;
  private readonly server: Server;
  private readonly fails = new Map<string, number>();
  url = '';

  constructor(opts: FakeApiOptions = {}) {
    this.opts = opts;
    this.server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => { raw += c.toString(); });
      req.on('end', () => {
        const path = (req.url ?? '').split('?')[0]!;
        this.requests.push({ method: req.method ?? '', path, auth: req.headers.authorization, raw });
        const [status, body] = this.answer(req.method ?? '', path, raw);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  close(): Promise<void> { return new Promise((r) => this.server.close(() => r())); }

  private answer(method: string, path: string, raw: string): [number, unknown] {
    if (this.opts.down) return [503, { code: 'UNAVAILABLE', message: 'down' }];
    if (this.opts.revoked) return [401, { code: 'SEAT_REVOKED', message: 'seat not authorized' }];
    const left = this.opts.failFirst?.[path] ?? 0;
    const done = this.fails.get(path) ?? 0;
    if (done < left) { this.fails.set(path, done + 1); return [503, { code: 'UNAVAILABLE', message: 'try again' }]; }
    const bad = (where: string): [number, unknown] => [400, { code: 'BAD_REQUEST', message: `invalid body at: ${where}` }];
    let body: unknown;
    if (method === 'POST') { try { body = JSON.parse(raw); } catch { return [400, { code: 'BAD_JSON', message: 'body is not JSON' }]; } }

    if (method === 'GET' && path === '/v1/sweep/plan') {
      return [200, { vocabularyVersion: 1, rules: [], decisionTypes: [], precedents: [], plantedMarkers: [], killSwitch: { person: false, channels: { linkedin: false, email: false, x: false } }, cursors: {}, budget: null, labels: {} }];
    }
    if (method === 'POST' && path === '/v1/packs') {
      const p = PackPost.safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      const h = manifestHash(p.data.manifest);
      this.manifests.set(h, p.data.manifest);
      return [200, { manifestHash: h }];
    }
    if (method === 'POST' && path === '/v1/items') {
      const p = ItemsPost.safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      for (const d of p.data.items) {
        const m = this.manifests.get(d.manifestHash);
        if (!m) return [409, { code: 'UNKNOWN_MANIFEST', message: 'unknown manifest' }];
        if (m.channel !== d.channel || !m.kinds.some((k) => k.kind === d.kind)) return [409, { code: 'KIND_NOT_IN_MANIFEST', message: 'kind' }];
      }
      return [200, {
        items: p.data.items.map((d) => {
          const key = `${d.channel}|${d.externalRef}`;
          const prev = this.items.get(key);
          const itemId = prev?.itemId ?? randomUUID();
          const status = !prev ? 'new' : prev.contentHash === d.contentHash ? 'unchanged' : 'changed';
          this.items.set(key, { itemId, kind: d.kind, contentHash: d.contentHash, manifestHash: d.manifestHash });
          return { externalRef: d.externalRef, itemId, status };
        }),
      }];
    }
    if (method === 'POST' && path === '/v1/holds') {
      const p = HoldsPost.safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      const known = new Set([...this.items.values()].map((i) => i.itemId));
      return [200, {
        holds: p.data.holds.map((h) => {
          if (!known.has(h.itemId)) return { itemId: h.itemId, status: 'rejected', code: 'UNKNOWN_ITEM' };
          const prev = this.holds.get(h.itemId);
          if (prev) return { itemId: h.itemId, holdId: prev, status: 'replayed' };
          const holdId = randomUUID();
          this.holds.set(h.itemId, holdId);
          return { itemId: h.itemId, holdId, status: 'raised' };
        }),
      }];
    }
    if (method === 'POST' && path === '/v1/rulings') {
      const p = RulingsPost.safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      return [200, {
        rulings: p.data.rulings.map((r) => {
          const item = [...this.items.values()].find((i) => i.itemId === r.itemId);
          if (!item) return { itemId: r.itemId, status: 'rejected', code: 'UNKNOWN_ITEM' };
          if (item.contentHash !== r.contentHash) return { itemId: r.itemId, status: 'rejected', code: 'STALE_CONTENT' };
          const m = this.manifests.get(item.manifestHash)!;
          const ok = manifestDecisionTypes(m).filter((t) => parseDecisionType(t).kind === item.kind).includes(r.decisionType as never);
          if (!ok) return { itemId: r.itemId, status: 'rejected', code: 'TYPE_NOT_IN_MANIFEST' };
          this.rulings.push(r);
          const held = this.holds.has(r.itemId);
          return {
            itemId: r.itemId, rulingId: randomUUID().replace(/-/g, '').padEnd(64, '0'), status: 'recorded',
            verdict: held ? { verdict: 'held', reason: 'hold', showsRuling: false } : { verdict: 'card', reason: r.answer !== 'settle' ? 'answer' : r.edgeChecks.length ? 'validation' : 'shadow', showsRuling: false },
          };
        }),
      }];
    }
    return [404, { code: 'NOT_FOUND', message: 'no such endpoint' }];
  }
}
