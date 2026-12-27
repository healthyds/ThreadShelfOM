// Measure QMD and the OrgMem layer on a workspace made by setup.sh.
// Usage: node --import tsx integrations/orgmem/benchmark.mjs WORKSPACE
import { execFileSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createArchive } from '../../src/orgmem/archive.js';
import { createQmdBackend } from '../../src/orgmem/backend.js';
import { loadOrgMemConfig } from '../../src/orgmem/config.js';

const root = resolve(process.argv[2]);
const config = await loadOrgMemConfig(join(root, 'config-alpha.json'));
const size = async (path) => (await stat(path)).size / 2 ** 20;
const map = JSON.parse(await readFile(config.map, 'utf8'));
const notes = Object.values(map.vault.counts).reduce((a, b) => a + b, 0);
const folder = (path) =>
  Number(execFileSync('du', ['-sb', path], { encoding: 'utf8' }).split('\t')[0]) / 2 ** 20;
console.log(`Notes ${notes}, messages ${map.chats.reduce((n, c) => n + c.messages, 0)}`);
console.log(
  `Vault ${folder(config.vault).toFixed(1)} MiB, QMD index ${(await size(join(config.index, 'index.sqlite'))).toFixed(1)} MiB, map ${(await size(config.map)).toFixed(2)} MiB`,
);
const queries = [
  'ORCHARD-17',
  '"amber telescope"',
  'valve trellis',
  'soil',
  'BX-12-3',
  'nonexistentword',
];
const summary = (list) => {
  const sorted = [...list].sort((a, b) => a - b);
  return `median ${Math.round(sorted[Math.floor(sorted.length / 2)])} ms, max ${Math.round(sorted.at(-1))} ms`;
};
const measure = async (label, fresh) => {
  let archive = createArchive(config, await createQmdBackend(config));
  if (!fresh) for (const query of queries) await archive.search(query, 'everything', 20);
  const times = { total: [], qmd: [], ours: [] };
  for (let round = 0; round < 5; round += 1) {
    for (const query of queries) {
      if (fresh) archive = createArchive(config, await createQmdBackend(config));
      const start = performance.now();
      const { timing } = await archive.search(query, 'everything', 20);
      times.total.push(performance.now() - start);
      times.qmd.push(timing.search_ms);
      times.ours.push(timing.attribute_ms);
    }
  }
  console.log(
    `${label}: total ${summary(times.total)}; QMD ${summary(times.qmd)}; attribution ${summary(times.ours)}`,
  );
};
await measure('Cold server state (map and transcripts reread)', true);
await measure('Warm server state', false);
console.log(`Server memory ${Math.round(process.memoryUsage().rss / 2 ** 20)} MiB`);
