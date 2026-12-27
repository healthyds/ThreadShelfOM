import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startApiServer } from './helpers.js';
import { createWorkspace } from '../shared/orgmem.js';

describe('OrgMem mode in the full server', () => {
  let space;
  before(async () => {
    space = await createWorkspace();
  });
  after(() => space.cleanup());

  it('is absent by default', async () => {
    const app = await startApiServer({ env: { ORGMEM_CONFIG: '' } });
    try {
      assert.equal((await fetch(`${app.baseUrl}/api/orgmem/status`)).status, 404);
      const page = await fetch(`${app.baseUrl}/api/collections`);
      assert.equal(page.status, 200);
      assert.equal(page.headers.get('content-security-policy'), null);
    } finally {
      await app.stop();
    }
  });

  it('puts folder import, files and /v1 behind the sign-in and logs no content', async () => {
    const token = 'fictional-token-'.repeat(3);
    const accessTokenFile = join(space.root, 'token');
    await writeFile(accessTokenFile, token, { mode: 0o600 });
    const { file, config } = await space.configure({ accessTokenFile });
    const app = await startApiServer({ env: { ORGMEM_CONFIG: file } });
    const post = (path, body, cookie = '') =>
      fetch(app.baseUrl + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      });
    try {
      const ingest = { folderPath: config.source, collection: 'leak' };
      assert.equal((await post('/api/ingest-progress', ingest)).status, 401);
      assert.equal((await fetch(`${app.baseUrl}/api/collections`)).status, 401);
      assert.equal((await fetch(`${app.baseUrl}/v1/models`)).status, 401);
      const cookie = (await post('/api/orgmem/session', { token })).headers
        .get('set-cookie')
        .split(';')[0];
      const found = await post('/api/orgmem/search', { query: '"amber telescope"' }, cookie);
      assert.equal((await found.json()).results.length, 1);
      const log = app.output.join('');
      for (const text of ['amber', 'Recover an old draft', token]) assert.ok(!log.includes(text));
    } finally {
      await app.stop();
    }
  });
});
