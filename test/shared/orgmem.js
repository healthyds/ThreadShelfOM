import { execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createOrgMem } from '../../src/routes/orgmem.js';
import { repoRoot } from './helpers.js';

export const tools = join(repoRoot, 'integrations', 'orgmem');
/** An installed copy of integrations/orgmem/qmd. Tests that need real QMD skip without it. */
export const qmdRuntime = process.env.ORGMEM_QMD_RUNTIME;

export const buildMap = (root, owner) =>
  execFileSync('python3', [
    join(tools, 'build_map.py'),
    ...['--owner', owner],
    ...['--source', join(root, 'data/users', `Orgmem-${owner}`)],
    ...['--vault', join(root, 'data/vaults', `OrgMem_${owner.toUpperCase()}`)],
    ...['--inputs', join(root, 'data', `inputs-${owner}.json`)],
    ...['--out', join(root, `map-${owner}.json`)],
  ]);

/** A fictional archive for two owners, with a configuration writer for each test. */
export const createWorkspace = async ({ qmd = false } = {}) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'threadshelf-orgmem-')));
  if (qmd) {
    execFileSync(join(tools, 'setup.sh'), [root], { env: process.env });
  } else {
    execFileSync('python3', [join(tools, 'make_synthetic.py'), join(root, 'data')]);
    for (const owner of ['alpha', 'beta']) buildMap(root, owner);
  }
  let count = 0;
  const configure = async (overrides = {}) => {
    const owner = overrides.owner ?? 'alpha';
    count += 1;
    const continuations = join(root, `cont-${count}`);
    await mkdir(continuations, { mode: 0o700 });
    const config = {
      owner,
      backend: qmd ? 'qmd' : 'synthetic',
      vault: join(root, 'data/vaults', `OrgMem_${owner.toUpperCase()}`),
      source: join(root, 'data/users', `Orgmem-${owner}`),
      index: qmd ? join(root, `index-${owner}`) : undefined,
      map: join(root, `map-${owner}.json`),
      continuations,
      ...overrides,
    };
    const file = join(root, `test-config-${count}.json`);
    await writeFile(file, JSON.stringify(config));
    return { file, config };
  };
  return { root, configure, cleanup: () => rm(root, { recursive: true, force: true }) };
};

/** Mount only the OrgMem routes, without LanceDB or models. */
export const serve = async (file, backend) => {
  const app = express();
  app.use(await createOrgMem(file, backend));
  app.use('/api', (_req, res) => res.json({ reached: true }));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, headers = {}) => {
    const response = await fetch(`${base}/api/orgmem/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  return {
    base,
    call,
    search: async (query, scope = 'everything', limit = 20) => {
      const { status, body } = await call('search', { query, scope, limit });
      if (status !== 200) throw new Error(`${status} ${body.code} ${body.error}`);
      return body.results;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

/** A stand-in QMD whose behaviour is a shell script. */
export const fakeQmd = async (root, name, script) => {
  const index = join(root, name);
  await mkdir(join(index, 'runtime/node_modules/.bin'), { recursive: true });
  const file = join(index, 'runtime/node_modules/.bin/qmd');
  await writeFile(
    file,
    `#!/bin/sh\n[ "$1" = --version ] && { echo "qmd 2.9.0 (fake)"; exit 0; }\n${script}\n`,
  );
  await chmod(file, 0o755);
  return index;
};

export const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
export { cp };
