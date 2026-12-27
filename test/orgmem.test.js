import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createArchive } from '../src/orgmem/archive.js';
import { createSyntheticBackend } from '../src/orgmem/backend.js';
import { loadOrgMemConfig } from '../src/orgmem/config.js';
import { createContinuations, loopbackBaseUrl } from '../src/orgmem/continuation.js';
import { countMatches, normalizeOrgMemQuery, queryPatterns } from '../src/orgmem/query.js';
import {
  buildMap,
  createWorkspace,
  fakeQmd,
  qmdRuntime,
  readJson,
  serve,
} from './shared/orgmem.js';

const only = (hits) => {
  assert.equal(hits.length, 1);
  return hits[0];
};

describe('OrgMem query contract', () => {
  const holds = (text, query) => {
    const patterns = queryPatterns(query);
    return patterns.length > 0 && countMatches(text, patterns) === patterns.length;
  };
  it('follows QMD lexical syntax', () => {
    assert.ok(holds('Label ORCHARD-17.', 'orchard-17'));
    assert.ok(!holds('ORCHARD-170', 'ORCHARD-17'));
    assert.ok(holds('an Amber\ntelescope', '"amber telescope"'));
    assert.ok(!holds('telescope amber', '"amber telescope"'));
    assert.ok(holds('irrigation', 'irrig'));
    assert.ok(holds('CAFÉ', 'cafe') && holds('cafe', 'café'));
    assert.ok(holds('これは日本語です', '日本語'));
    assert.deepEqual(queryPatterns('*** ((('), []);
    assert.equal(queryPatterns('pump -valve -"old pump"').length, 1);
  });
  it('rejects options, control characters and oversized input', () => {
    for (const bad of ['', '  ', '-c other', '--json', 'a\nb', 'a\0b', 'x'.repeat(257), 7, null]) {
      assert.throws(() => normalizeOrgMemQuery(bad), { code: 'invalid_query' });
    }
    assert.equal(normalizeOrgMemQuery(' $(id); `id` | "x" '), '$(id); `id` | "x"');
  });
});

describe('OrgMem search and reading', () => {
  let space;
  let app;
  before(async () => {
    space = await createWorkspace();
    app = await serve((await space.configure()).file);
  });
  after(async () => {
    await app.close();
    await space.cleanup();
  });

  it('opens a phrase at its exact message, across providers and scopes', async () => {
    const hit = only(await app.search('"amber telescope"'));
    assert.equal(hit.attribution, 'message');
    assert.equal(hit.seq, 4);
    assert.equal(hit.role, 'assistant');
    assert.match(hit.snippet, /amber telescope/);

    const hits = await app.search('ORCHARD-17');
    assert.deepEqual(
      new Set(hits.map((h) => h.scope)),
      new Set(['conversations', 'documents', 'retrieval']),
    );
    assert.ok(new Set(hits.map((h) => h.provider).filter(Boolean)).size >= 3);
    for (const scope of ['conversations', 'documents', 'artifacts', 'retrieval']) {
      assert.ok((await app.search('ORCHARD-17', scope)).every((h) => h.scope === scope));
    }
    assert.equal((await app.search('juniper', 'artifacts')).length, 0);
    assert.deepEqual(await app.search('nonexistentword'), []);
  });

  it('keeps identical titles, branches and undated chats apart', async () => {
    const monday = only(await app.search('quince'));
    const friday = only(await app.search('damson'));
    assert.equal(monday.title, friday.title);
    assert.notEqual(monday.chat, friday.chat);
    const branch = only(await app.search('heliotrope'));
    assert.equal(branch.chat, 'demo-10');
    assert.match(branch.branch, /^branch-/);
    const undated = only(await app.search('sundial'));
    assert.equal(undated.date, null);
  });

  it('labels words spread over several messages as a partial match', async () => {
    const hit = only(await app.search('regulator toolbox'));
    assert.equal(hit.attribution, 'partial');
  });

  it('follows a note split in the middle of a message', async () => {
    const hit = only(await app.search('"vermilion compass"'));
    assert.deepEqual([hit.part, hit.parts, hit.seq, hit.attribution], [2, 2, 4, 'message']);
    const inside = only(await app.search('"row 61999 humidity"'));
    assert.deepEqual([inside.part, inside.seq], [2, 2]);
  });

  it('reads a long thread in windows and lists every match', async () => {
    const hit = only(await app.search('"cobalt lantern"'));
    assert.equal(hit.matches, 2);
    const { body } = await app.call('read', {
      note: hit.note,
      query: '"cobalt lantern"',
      around: 286,
      size: 40,
    });
    assert.deepEqual(body.matches, [114, 286]);
    assert.equal(body.window.length, 40);
    assert.ok(body.window.some((m) => m.seq === 286));
    assert.equal(body.total, 400);
    const tail = await app.call('read', { note: hit.note, from: 396, size: 40 });
    assert.deepEqual(
      tail.body.window.map((m) => m.seq),
      [396, 397, 398, 399, 400],
    );
  });

  it('reports a newer revision and links artifacts, documents and retrieval both ways', async () => {
    assert.equal(only(await app.search('"tangerine relay"')).state, 'superseded');
    const main = (await app.search('"rootstock seed"', 'conversations'))[0];
    const { body } = await app.call('read', { note: main.note });
    assert.equal(body.related.length, 3);
    assert.equal(body.siblings.length, 1);
    const passage = body.related.find((r) => r.message === 's2');
    const note = (await app.call('read', { note: passage.note })).body;
    assert.deepEqual(
      note.linkedFrom.map((l) => l.seq),
      [2],
    );
    assert.equal(note.verified, true);
    const image = body.related.find((r) => r.title === 'label.png');
    assert.match(
      (await app.call('read', { note: image.note })).body.text,
      /Image kept in the vault as images\/[0-9a-f]{64}\.png/,
    );
    const pdf = only(await app.search('"saffron almanac"'));
    assert.match((await app.call('read', { note: pdf.note })).body.text, /Extracted PDF text/);
  });

  it('never crosses owners', async () => {
    assert.deepEqual(await app.search('obsidian key'), []);
    const beta = await serve((await space.configure({ owner: 'beta' })).file);
    const hit = only(await beta.search('ORCHARD-17'));
    assert.equal(hit.account, 'home');
    assert.equal((await app.call('read', { note: hit.note })).status, 404);
    await beta.close();
    const mixed = await space.configure({ map: join(space.root, 'map-beta.json') });
    const wrong = await serve(mixed.file);
    assert.equal((await wrong.call('status')).body.code, 'map_owner');
    assert.equal((await wrong.call('search', { query: 'orchard' })).status, 503);
    await wrong.close();
  });

  it('rejects hostile paths, scopes, limits and symlinks', async () => {
    for (const note of [
      '../../etc/passwd.md',
      'conversations/../../x.md',
      '/etc/passwd',
      'conversations//x.md',
      'conversations/.hidden.md',
      'browse/x.md',
      'conversations/a%2f..%2fb.md',
      `conversations/${'a'.repeat(1100)}.md`,
      'constructor',
    ]) {
      assert.equal((await app.call('read', { note })).status, 400, note);
    }
    for (const body of [
      { query: 'x', scope: 'other' },
      { query: 'x', limit: 51 },
      { query: 'x', limit: 1.5 },
      { query: ['x'] },
    ]) {
      assert.equal((await app.call('search', body)).status, 400);
    }
    const vault = join(space.root, 'data/vaults/OrgMem_ALPHA');
    await symlink('/etc/passwd', join(vault, 'documents/link-0123456789abcdef.md'));
    assert.equal(
      (await app.call('read', { note: 'documents/link-0123456789abcdef.md' })).status,
      404,
    );
    await symlink(
      join(space.root, 'data/vaults/OrgMem_BETA/conversations'),
      join(vault, 'documents/beta'),
    );
    const other = await readdir(join(vault, 'documents/beta/chatgpt/history-home'));
    assert.equal(
      (await app.call('read', { note: `documents/beta/chatgpt/history-home/${other[0]}` })).status,
      404,
    );
    await rm(join(vault, 'documents/link-0123456789abcdef.md'));
    await rm(join(vault, 'documents/beta'));
    const big = await fetch(`${app.base}/api/orgmem/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'x'.repeat(600_000) }),
    });
    assert.equal(big.status, 413);
    const broken = await fetch(`${app.base}/api/orgmem/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"query": "zebra-secret"',
    });
    assert.equal(broken.status, 400);
    assert.ok(!(await broken.text()).includes('zebra'));
  });

  it('refuses other sites and rebinding', async () => {
    const body = { query: 'orchard' };
    assert.equal((await app.call('search', body, { origin: 'https://evil.invalid' })).status, 403);
  });
});

describe('OrgMem stale sources', () => {
  it('falls back to the note when a source changes, then recovers with a new map', async () => {
    const space = await createWorkspace();
    const { file, config } = await space.configure();
    const app = await serve(file);
    try {
      const hit = only(await app.search('"amber telescope"'));
      const map = await readJson(config.map);
      const path = join(config.source, map.chats[map.notes[hit.note].chat].path);
      const original = await readFile(path);
      await appendFile(path, '\n');
      const stale = only(await app.search('"amber telescope"'));
      assert.equal(stale.attribution, 'note');
      assert.match(stale.reason, /changed/);
      const view = (await app.call('read', { note: hit.note })).body;
      assert.equal(view.kind, 'note');
      assert.match(view.text, /amber telescope/);
      assert.throws(() => buildMap(space.root, 'alpha'));
      await writeFile(path, original);
      buildMap(space.root, 'alpha');
      assert.equal(only(await app.search('"amber telescope"')).attribution, 'message');

      const damaged = { ...map, version: 2 };
      await writeFile(config.map, JSON.stringify(damaged));
      assert.equal((await app.call('status')).body.code, 'map_version');
      await rm(config.map);
      assert.equal((await app.call('status')).body.code, 'map_unavailable');
    } finally {
      await app.close();
      await space.cleanup();
    }
  });
});

describe('OrgMem sign-in and configuration', () => {
  let space;
  before(async () => {
    space = await createWorkspace();
  });
  after(() => space.cleanup());

  it('covers every API with a per-owner token', async () => {
    const token = 'fictional-token-'.repeat(3);
    const accessTokenFile = join(space.root, 'token');
    await writeFile(accessTokenFile, `${token}\n`, { mode: 0o600 });
    const app = await serve((await space.configure({ accessTokenFile })).file);
    try {
      assert.equal((await app.call('search', { query: 'orchard' })).status, 401);
      for (const path of ['/api/ingest-progress', '/API/files', '/v1/models']) {
        assert.equal((await fetch(app.base + path)).status, 401, path);
      }
      assert.equal((await app.call('session', { token: 'wrong' })).status, 401);
      const signedIn = await app.call('session', { token });
      const cookie = signedIn.headers.get('set-cookie');
      assert.match(cookie, /HttpOnly; SameSite=Strict/);
      assert.ok(!cookie.includes(token));
      const session = cookie.split(';')[0];
      const found = await app.call('search', { query: 'quince' }, { cookie: session });
      assert.equal(found.status, 200);
      assert.match(found.headers.get('content-security-policy'), /img-src 'self' data:/);
      const beta = await serve((await space.configure({ owner: 'beta', accessTokenFile })).file);
      assert.equal((await beta.call('status', undefined, { cookie: session })).status, 401);
      await beta.close();
    } finally {
      await app.close();
    }
  });

  it('requires a login, the QMD backend and private folders for a real vault', async () => {
    const vault = join(space.root, 'data/vaults/OrgMem_ALPHA');
    const marker = join(vault, '.orgmem-synthetic');
    await rename(marker, `${marker}-off`);
    try {
      await assert.rejects(
        loadOrgMemConfig((await space.configure()).file),
        /fictional vaults only/,
      );
      const index = await fakeQmd(space.root, 'fake-real', 'echo "[]"');
      await assert.rejects(
        loadOrgMemConfig((await space.configure({ backend: 'qmd', index })).file),
        /accessTokenFile/,
      );
    } finally {
      await rename(`${marker}-off`, marker);
    }
    const inside = join(vault, 'documents');
    await assert.rejects(
      loadOrgMemConfig((await space.configure({ continuations: inside })).file),
      /outside the vault/,
    );
    const link = join(space.root, 'vault-link');
    await symlink(vault, link);
    await assert.rejects(loadOrgMemConfig((await space.configure({ vault: link })).file), /vault/);
    await assert.rejects(
      loadOrgMemConfig((await space.configure({ continuation: { provider: 'openrouter' } })).file),
      /local only/,
    );
  });
});

describe('OrgMem QMD process', () => {
  let space;
  before(async () => {
    space = await createWorkspace();
  });
  after(() => space.cleanup());

  const withFake = async (name, script, check) => {
    const index = await fakeQmd(space.root, name, script);
    const app = await serve((await space.configure({ backend: 'qmd', index })).file);
    try {
      await check(app, index);
    } finally {
      await app.close();
    }
  };

  it('passes one argument vector and an isolated environment', async () => {
    const script = 'printf "%s\\n" "$@" > "$HOME/args"; env > "$HOME/env"; echo "[]"';
    process.env.ORGMEM_TEST_SECRET = 'leak';
    try {
      await withFake('fake-args', script, async (app, index) => {
        const query = '$(touch pwned); `id` "a b" | -c beta';
        await app.search(query, 'documents', 7);
        const args = (await readFile(join(index, 'args'), 'utf8')).trimEnd().split('\n');
        assert.deepEqual(args, ['search', query, '--json', '-n', '7', '-c', 'documents']);
        const env = await readFile(join(index, 'env'), 'utf8');
        assert.ok(!env.includes('leak') && env.includes(`HOME=${index}`));
        assert.ok(!(await readdir(index)).includes('pwned'));
      });
    } finally {
      delete process.env.ORGMEM_TEST_SECRET;
    }
  });

  it('reports failures without repeating the query', async () => {
    const secret = 'zebra-secret';
    const cases = {
      crash: 'echo "$2" >&2; exit 3',
      garbage: 'echo "not json $2"',
      foreign: `echo '[{"file":"qmd://browse/x.md","score":1}]'`,
      escape: `echo '[{"file":"qmd://documents/../../x.md","score":1}]'`,
      scheme: `echo '[{"file":"file:///etc/passwd","score":1}]'`,
      flood: 'head -c 6000000 /dev/zero | tr "\\0" x',
    };
    for (const [name, script] of Object.entries(cases)) {
      await withFake(`fake-${name}`, script, async (app) => {
        const { status, body } = await app.call('search', { query: secret });
        assert.equal(status, 502, name);
        assert.ok(!JSON.stringify(body).includes(secret), name);
      });
    }
  });

  it('refuses another QMD version or a runtime outside its folder', async () => {
    const index = await fakeQmd(space.root, 'fake-version', '');
    const bin = join(index, 'runtime/node_modules/.bin/qmd');
    await writeFile(bin, '#!/bin/sh\necho "qmd 3.0.0 (x)"\n');
    await assert.rejects(
      serve((await space.configure({ backend: 'qmd', index })).file),
      /needs QMD/,
    );
    await rm(bin);
    await symlink('/usr/bin/true', bin);
    await assert.rejects(
      serve((await space.configure({ backend: 'qmd', index })).file),
      /not installed/,
    );
  });
});

describe('OrgMem with real QMD', { skip: !qmdRuntime && 'Set ORGMEM_QMD_RUNTIME' }, () => {
  let space;
  let app;
  let index;
  before(async () => {
    space = await createWorkspace({ qmd: true });
    const { file, config } = await space.configure();
    index = config.index;
    app = await serve(file);
  });
  after(async () => {
    await app?.close();
    await space?.cleanup();
  });

  const cli = (query, scope, limit) =>
    JSON.parse(
      execFileSync(
        join(index, 'runtime/node_modules/.bin/qmd'),
        [
          'search',
          query,
          '--json',
          '-n',
          String(limit),
          ...(scope === 'everything' ? [] : ['-c', scope]),
        ],
        {
          cwd: index,
          encoding: 'utf8',
          env: {
            PATH: '/usr/bin',
            HOME: index,
            LANG: 'C.UTF-8',
            INDEX_PATH: join(index, 'index.sqlite'),
            QMD_CONFIG_DIR: join(index, 'config/qmd'),
            XDG_CACHE_HOME: join(index, 'cache'),
          },
        },
      ),
    );

  it('returns the same notes, order and scores as the CLI', async () => {
    const queries = [
      'ORCHARD-17',
      '"amber telescope"',
      'amber telescope',
      'weekly plan',
      'C++/CLI #42',
      '“smörgåsbord”',
      '日本語',
      "what's (this)?",
      '***',
      'nonexistentword',
      'orchard -valve',
      'wilting trees',
    ];
    let compared = 0;
    for (const query of queries) {
      for (const scope of ['everything', 'conversations', 'documents', 'artifacts', 'retrieval']) {
        const expected = cli(query, scope, 20).map((r) => [r.file.replace('qmd://', ''), r.score]);
        const actual = (await app.search(query, scope)).map((r) => [r.note, r.score]);
        assert.deepEqual(actual, expected, `${query} in ${scope}`);
        compared += expected.length;
      }
    }
    assert.ok(compared > 30);
  });

  it('finds the message where QMD reports only line 1', async () => {
    assert.equal(cli('"amber telescope"', 'everything', 5)[0].line, 1);
    assert.deepEqual(
      (await app.search('"amber telescope"')).map((h) => [h.attribution, h.seq]),
      [['message', 4]],
    );
  });

  it('does not guess a message for a stemmed match', async () => {
    const hits = await app.search('wilting', 'conversations');
    assert.ok(hits.length > 0);
    assert.ok(hits.every((h) => h.attribution === 'thread'));
  });

  it('detects an index that no longer matches the map', async () => {
    const map = await readJson(join(space.root, 'map-alpha.json'));
    const hit = only(await app.search('quince'));
    map.notes[hit.note].sha256 = 'f'.repeat(64);
    await writeFile(join(space.root, 'map-alpha.json'), JSON.stringify(map));
    const stale = only(await app.search('quince'));
    assert.equal(stale.attribution, 'note');
    assert.match(stale.reason, /different revisions/);
  });
});

describe('OrgMem continuations', () => {
  let space;
  before(async () => {
    space = await createWorkspace();
  });
  after(() => space.cleanup());

  const open = async (reply, overrides) => {
    const { file } = await space.configure(overrides);
    const config = await loadOrgMemConfig(file);
    const archive = createArchive(config, createSyntheticBackend(config));
    const found = await archive.search('"amber telescope"', 'conversations', 5);
    return {
      config,
      archive,
      note: found.results[0].note,
      store: createContinuations(config, archive, reply),
      files: async () => (await readdir(config.continuations)).sort(),
    };
  };
  const answer = async () => ({ text: 'Fictional reply.', model: 'test-model' });
  const request = (note, extra = {}) => ({
    note,
    seq: 4,
    prompt: 'And then?',
    requestId: randomUUID(),
    ...extra,
  });

  it('stores new turns only, with a stable parent and UTC times', async () => {
    const { store, note, config, archive, files } = await open(answer);
    const before = await readFile(join(config.source, (await archive.parent(note, 4)).path));
    const branch = await store.send(request(note));
    assert.match(branch.branch_id, /^cont-[0-9a-f]{32}$/);
    assert.equal(branch.parent.chat, 'demo-2');
    assert.equal(branch.parent.through_id, 'demo-2-m4');
    assert.match(branch.parent.digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(
      branch.turns.map((t) => t.role),
      ['user', 'assistant'],
    );
    assert.ok(branch.turns.every((t) => /Z$/.test(t.timestamp)));
    const raw = await readFile(join(config.continuations, (await files())[0]), 'utf8');
    assert.ok(!raw.includes('amber telescope'));
    assert.deepEqual(await readFile(join(config.source, branch.parent.path)), before);
  });

  it('is idempotent on retry and rejects a reused request ID', async () => {
    let calls = 0;
    const { store, note, files } = await open(async () => {
      calls += 1;
      return answer();
    });
    const input = request(note);
    const first = await store.send(input);
    assert.deepEqual(await store.send(input), first);
    assert.equal(calls, 1);
    assert.equal((await files()).length, 1);
    await assert.rejects(store.send({ ...input, prompt: 'Different' }), { code: 'conflict' });
  });

  it('keeps a failed turn distinguishable and completes it on retry', async () => {
    let fail = true;
    const { store, note } = await open(async () => {
      if (fail) throw new Error('connection refused');
      return answer();
    });
    const input = request(note);
    await assert.rejects(store.send(input), { code: 'model_failed' });
    const [saved] = (await store.list()).branches;
    assert.deepEqual([saved.turns.length, saved.unfinished.reason], [0, 'model_failed']);
    fail = false;
    const done = await store.send({ ...input, branch: saved.branch_id });
    assert.equal(done.unfinished, null);
    assert.equal(done.turns.length, 2);
  });

  it('survives a crash in the middle of writing a reply', async () => {
    const { store, note, config, files } = await open(answer);
    const input = request(note);
    const { branch_id } = await store.send(input);
    const path = join(config.continuations, (await files())[0]);
    const full = await readFile(path);
    await truncate(path, full.length - 40);
    const cut = await store.load(branch_id);
    assert.equal(cut.damaged_lines, 1);
    assert.equal(cut.unfinished.reason, 'interrupted');
    const retried = await store.send(input);
    assert.equal(retried.turns.length, 2);
    assert.ok(
      (await readFile(path))
        .subarray(0, full.length - 40)
        .equals(full.subarray(0, full.length - 40)),
    );
  });

  it('refuses a stale window, a concurrent send and preserves separate branches', async () => {
    let release;
    let hold = false;
    const { store, note, files } = await open(async () => {
      if (hold) await new Promise((resolve) => (release = resolve));
      return answer();
    });
    const first = await store.send(request(note));
    const next = (after) => ({
      branch: first.branch_id,
      after,
      prompt: 'More',
      requestId: randomUUID(),
    });
    assert.equal((await store.send(next(2))).turns.length, 4);
    await assert.rejects(store.send(next(2)), { code: 'conflict' });
    hold = true;
    const running = store.send(next(4));
    await assert.rejects(store.send(next(4)), { code: 'busy' });
    while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    await running;
    hold = false;
    await store.send(request(note));
    assert.equal((await files()).length, 2);
  });

  it('shows truncation and leaves out turns that are not dialogue', async () => {
    const { store, archive } = await open(answer, {
      continuation: { contextTokens: 1024, replyTokens: 256 },
    });
    const [long] = (await archive.search('"cobalt lantern"', 'conversations', 5)).results;
    const plan = await store.preview({ note: long.note, seq: 400, prompt: 'Next?' });
    const included = plan.turns.filter((t) => !t.omitted).map((t) => t.seq);
    assert.ok(included.length > 2 && included.length < 400);
    assert.deepEqual(
      included,
      Array.from({ length: included.length }, (_, i) => 401 - included.length + i),
    );
    assert.ok(plan.tokens.used <= plan.tokens.budget);
    assert.equal(plan.destination.off_device, false);
    await assert.rejects(store.send(request(long.note, { prompt: 'x'.repeat(20_000) })), {
      code: 'too_long',
    });
  });

  it('keeps branches when the parent changes or disappears', async () => {
    const { store, note, config } = await open(answer);
    const { branch_id, parent } = await store.send(request(note));
    const path = join(config.source, parent.path);
    const original = await readFile(path);
    try {
      await appendFile(path, '\n');
      assert.equal((await store.list()).branches[0].parent_state, 'replaced');
      const more = { branch: branch_id, after: 2, prompt: 'Still there?', requestId: randomUUID() };
      await assert.rejects(store.send(more), { code: 'parent_unavailable' });
      const kept = await store.load(branch_id);
      assert.equal(kept.turns.length, 2);
      assert.equal(kept.unfinished.reason, 'parent_unavailable');
    } finally {
      await writeFile(path, original);
    }
    assert.equal((await store.list()).branches[0].parent_state, 'current');
  });

  it('accepts only a loopback model server and safe branch IDs', async () => {
    for (const url of [
      'http://10.0.0.5:8081',
      'https://example.invalid',
      'http://127.0.0.1.evil.invalid',
      undefined,
    ]) {
      assert.throws(() => loopbackBaseUrl(url));
    }
    assert.equal(loopbackBaseUrl('http://127.0.0.1:8081/v1'), 'http://127.0.0.1:8081');
    const { store, config } = await open(answer);
    await assert.rejects(store.load('../../map-alpha'), { code: 'invalid' });
    await symlink('/etc/passwd', join(config.continuations, `cont-${'0'.repeat(32)}.jsonl`));
    await mkdir(join(config.continuations, 'other'));
    assert.deepEqual(await store.list(), { branches: [], unreadable: 1 });
  });
});
