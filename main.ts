// Token Radar entrypoint: snapshot in, ranked board + dashboard data out.
//
//   node main.ts --input <snapshot.json|directory>
//
// Output goes to --output, else $MAKEFUN_OUTPUT_DIR, else /output. Writes
// board.json and data.js at the output root, copies this repo's dashboard/
// and screenshots/ into the output when they exist, and writes dossier.json
// last via the vendored make.fun library. Fully deterministic: no clock, no
// randomness, no locale-dependent formatting.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_NAME, boardIssue, buildRadar, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

const CAPS = {
  text_max_bytes: 65536,
  screenshots: { max: 4, max_bytes: 524288 },
  dashboard: { max_files: 400, max_bytes: 4194304 },
};

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory>\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { rows, validation, integrity, live, modelNote } = buildRadar(snapshot);

const issue = boardIssue(rows, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: self-check failed: ${issue}\n`);
  process.exit(1);
}
const integritySum = Object.values(integrity).reduce((a, b) => a + b, 0);
if (integritySum !== snapshot.protocols.length) {
  process.stderr.write(`token radar: self-check failed: integrity buckets sum to ${integritySum}, not ${snapshot.protocols.length}\n`);
  process.exit(1);
}

const radar = {
  meta: {
    model_name: MODEL_NAME,
    model_note: modelNote,
    as_of: snapshot.as_of,
    board_rows: rows.length,
    watchlist_rows: snapshot.watchlist.length,
    snapshot_protocols: snapshot.protocols.length,
  },
  validation,
  integrity,
  rows,
  live,
};

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows })}\n`);
writeFileSync(join(out, 'data.js'), `window.RADAR=${JSON.stringify(radar)};\n`);

function copyFiles(from: string, to: string): number {
  if (!existsSync(from)) return 0;
  mkdirSync(to, { recursive: true });
  let n = 0;
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    n++;
  }
  return n;
}

const dashCount = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shotCount = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));

// Dossier is written last. It needs dashboard/ and screenshots/ in the output;
// during local runs before those exist, warn and skip rather than fail, so
// board.json and data.js can still be validated.
let dossierNote = 'dossier.json written';
try {
  writeFileSync(join(out, 'dossier.json'), buildDossier(out, CAPS));
} catch (err) {
  dossierNote = `dossier.json skipped (${err instanceof Error ? err.message : String(err)})`;
  process.stderr.write(`token radar: ${dossierNote}\n`);
}

process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} watchlist, ${rows.length} board rows, ${live.length} live\n` +
    `token radar: validation over ${validation.peers} peers: LOO median abs log err ${validation.loo_median_abs_log_err}, within 2x ${validation.loo_within_2x_pct}%, within 3x ${validation.loo_within_3x_pct}%; ` +
    `baseline median abs log err ${validation.baseline_median_abs_log_err}, within 2x ${validation.baseline_within_2x_pct}%, within 3x ${validation.baseline_within_3x_pct}%; trimmed peers ${validation.trimmed_peers}\n` +
    `token radar: integrity ${JSON.stringify(integrity)} (sum ${integritySum})\n` +
    `token radar: copied dashboard (${dashCount} files) and screenshots (${shotCount} files); ${dossierNote}\n`,
);
