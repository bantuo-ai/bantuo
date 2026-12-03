import { z } from 'zod';
import { EVENTS, type EventType } from './events.ts';
import { PAYLOAD_STRING_PATTERNS } from './payload.ts';

/**
 * The payload lint (design, "Data lifecycle and deletion": "a schema lint refuses any
 * event payload field that is a free string outside a short allowlist of id and enum
 * fields, so content cannot drift into the log").
 *
 * It reads a payload schema through its JSON Schema form and accepts, at every leaf:
 * numbers, integers, booleans, null, enums and constants, and strings only when they
 * carry one of the allowlisted patterns (ids, hashes, timestamps, decision types,
 * segments). Objects must be closed (no additional properties).
 */

export interface LintViolation {
  readonly path: string;
  readonly problem: string;
}

const ALLOWED_PATTERNS = new Set(Object.values(PAYLOAD_STRING_PATTERNS).map((r) => r.source));

type JsonSchema = Record<string, unknown>;

function walk(s: JsonSchema, path: string, out: LintViolation[]): void {
  if ('const' in s || 'enum' in s) return;
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const alts = s[key];
    if (Array.isArray(alts)) {
      alts.forEach((alt, i) => walk(alt as JsonSchema, `${path}<${key}${i}>`, out));
      return;
    }
  }
  const type = s['type'];
  // A union of plain scalar types (a nullable boolean is `["boolean", "null"]`): it can hold no string.
  if (Array.isArray(type)) {
    if (type.length > 0 && type.every((t) => t === 'number' || t === 'integer' || t === 'boolean' || t === 'null')) return;
    out.push({ path, problem: `unsupported schema (${JSON.stringify(type)})` });
    return;
  }
  switch (type) {
    case 'number':
    case 'integer':
    case 'boolean':
    case 'null':
      return;
    case 'string': {
      const pattern = s['pattern'];
      if (typeof pattern !== 'string' || !ALLOWED_PATTERNS.has(pattern)) {
        out.push({ path, problem: 'free string: a payload string must be an id, hash, timestamp, decision type or segment' });
      }
      return;
    }
    case 'array': {
      const items = s['items'];
      if (items && typeof items === 'object' && !Array.isArray(items)) walk(items as JsonSchema, `${path}[]`, out);
      else out.push({ path, problem: 'array without a single item schema' });
      return;
    }
    case 'object': {
      if (s['additionalProperties'] !== false) out.push({ path, problem: 'open object: payload objects must be strict' });
      const props = (s['properties'] ?? {}) as Record<string, JsonSchema>;
      for (const [k, v] of Object.entries(props)) walk(v, path ? `${path}.${k}` : k, out);
      return;
    }
    default:
      out.push({ path, problem: `unsupported schema (${JSON.stringify(type ?? Object.keys(s))})` });
  }
}

/** Lint one payload schema. An empty list means it can hold no content. */
export function lintPayloadSchema(schema: z.ZodType): LintViolation[] {
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as JsonSchema;
  const out: LintViolation[] = [];
  walk(json, '', out);
  return out;
}

/** Lint every implemented event type's payload. */
export function lintVocabulary(): Array<{ type: EventType } & LintViolation> {
  const out: Array<{ type: EventType } & LintViolation> = [];
  for (const [type, spec] of Object.entries(EVENTS) as Array<[EventType, (typeof EVENTS)[EventType]]>) {
    if (spec.payload === null) continue;
    for (const v of lintPayloadSchema(spec.payload)) out.push({ type, ...v });
  }
  return out;
}
