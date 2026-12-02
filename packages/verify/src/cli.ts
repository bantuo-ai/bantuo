#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { formatReport, verifyText } from './report.ts';

/**
 * bantuo-verify <export.json> [--json]
 *
 * Exit 0: every implemented check passes. Exit 1: a check fails, or the file cannot be
 * verified. Exit 2: usage, or the file cannot be read. Offline: reads one file, nothing else.
 */
const args = process.argv.slice(2);
const json = args.includes('--json');
const files = args.filter((a) => a !== '--json');
if (files.length !== 1) {
  process.stderr.write('usage: bantuo-verify <export.json> [--json]\n');
  process.exit(2);
}
let text: string;
try {
  text = readFileSync(files[0]!, 'utf8');
} catch {
  process.stderr.write(`cannot read ${files[0]}\n`);
  process.exit(2);
}
const report = verifyText(text);
process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
process.exit(report.ok ? 0 : 1);
