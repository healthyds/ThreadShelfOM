import { execFile } from 'node:child_process';
import { readdir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { OrgMemError, SCOPES, readInside, type OrgMemConfig, type Scope } from './config.js';
import { countMatches, excerpt, queryPatterns } from './query.js';

export interface BackendHit {
  readonly path: string;
  readonly score: number;
  readonly title: string;
  readonly snippet: string;
  /** 1-based line in the note. QMD reports 1 when it cannot place a phrase. */
  readonly line: number;
  /** Leading hex digits of the indexed note's SHA-256, when the backend knows them. */
  readonly docid?: string;
}

export interface SearchBackend {
  readonly kind: 'lexical';
  readonly name: string;
  search(query: string, scope: Scope | 'everything', limit: number): Promise<BackendHit[]>;
}

export const QMD_VERSION = '2.9.0';
const TIMEOUT_MS = 25_000;
const MAX_OUTPUT = 4 * 1024 * 1024;
const MAX_RUNNING = 4;
const NOTE_PATH = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*\.md$/;

export const parseNotePath = (value: string): { scope: Scope; path: string } => {
  const scope = value.slice(0, value.indexOf('/')) as Scope;
  if (value.length > 1024 || !SCOPES.includes(scope) || !NOTE_PATH.test(value)) {
    throw new OrgMemError(400, 'Invalid note reference.', 'invalid_path');
  }
  return { scope, path: value };
};

const parseHits = (raw: string, scope: Scope | 'everything', limit: number): BackendHit[] => {
  const rows: unknown = JSON.parse(raw);
  if (!Array.isArray(rows) || rows.length > limit) throw new Error('Unexpected result list');
  return rows.map((row: Record<string, unknown>) => {
    const file = String(row.file);
    if (!file.startsWith('qmd://')) throw new Error('Unexpected result scheme');
    const note = parseNotePath(decodeURIComponent(file.slice('qmd://'.length)));
    if (scope !== 'everything' && note.scope !== scope) throw new Error('Result outside scope');
    const line = Number(row.line ?? 1);
    return {
      path: note.path,
      score: Number(row.score) || 0,
      title: String(row.title ?? '').slice(0, 300),
      snippet: String(row.snippet ?? '')
        .replace(/^@@ [^\n]*\n/, '')
        .slice(0, 1000),
      line: Number.isInteger(line) && line > 0 ? line : 1,
      docid: /^#[0-9a-f]{6,64}$/.test(String(row.docid)) ? String(row.docid).slice(1) : undefined,
    };
  });
};

/** The same environment as OrgMem's reader: no user configuration, hooks or model caches. */
const qmdEnvironment = (index: string): NodeJS.ProcessEnv => ({
  PATH: '/usr/bin',
  HOME: index,
  LANG: 'C.UTF-8',
  XDG_CONFIG_HOME: join(index, 'config'),
  XDG_CACHE_HOME: join(index, 'cache'),
  TMPDIR: join(index, 'tmp'),
  INDEX_PATH: join(index, 'index.sqlite'),
  QMD_CONFIG_DIR: join(index, 'config/qmd'),
  npm_config_cache: join(index, 'npm-cache'),
});

export const createQmdBackend = async (config: OrgMemConfig): Promise<SearchBackend> => {
  const index = config.index!;
  const runtime = join(index, 'runtime');
  const executable = await realpath(join(runtime, 'node_modules/.bin/qmd')).catch(() => '');
  if (!executable.startsWith(runtime + sep)) {
    throw new OrgMemError(503, 'The pinned QMD runtime is not installed.', 'backend_unavailable');
  }
  const run = (args: readonly string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(
        executable,
        [...args],
        {
          cwd: index,
          env: qmdEnvironment(index),
          timeout: TIMEOUT_MS,
          killSignal: 'SIGKILL',
          maxBuffer: MAX_OUTPUT,
          windowsHide: true,
        },
        // Never forward the message: it contains the command line, and so the query.
        (error, stdout) =>
          error
            ? reject(
                new OrgMemError(
                  error.killed ? 504 : 502,
                  error.killed ? 'QMD did not answer in time.' : 'QMD could not run this search.',
                  'backend_failed',
                ),
              )
            : resolve(stdout),
      );
    });
  if (!(await run(['--version'])).startsWith(`qmd ${QMD_VERSION} `)) {
    throw new OrgMemError(503, `This adapter needs QMD ${QMD_VERSION}.`, 'backend_unavailable');
  }
  let running = 0;
  return {
    kind: 'lexical',
    name: `QMD ${QMD_VERSION} keyword search`,
    async search(query, scope, limit) {
      if (running >= MAX_RUNNING) {
        throw new OrgMemError(429, 'Several searches are already running. Try again.', 'busy');
      }
      running += 1;
      try {
        const scoped = scope === 'everything' ? [] : ['-c', scope];
        const raw = await run(['search', query, '--json', '-n', String(limit), ...scoped]);
        try {
          return parseHits(raw, scope, limit);
        } catch {
          throw new OrgMemError(502, 'QMD returned an unexpected result.', 'backend_failed');
        }
      } finally {
        running -= 1;
      }
    },
  };
};

/** Development stand-in. It reads a fictional vault directly and needs no QMD install. */
export const createSyntheticBackend = (config: OrgMemConfig): SearchBackend => ({
  kind: 'lexical',
  name: 'Synthetic keyword scan',
  async search(query, scope, limit) {
    const patterns = queryPatterns(query);
    if (!patterns.length) return [];
    const hits: BackendHit[] = [];
    for (const folder of scope === 'everything' ? SCOPES : [scope]) {
      const entries = await readdir(join(config.vault, folder), {
        recursive: true,
        withFileTypes: true,
      });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const path = join(entry.parentPath, entry.name).slice(config.vault.length + 1);
        const text = (await readInside(config.vault, path, 8 * 1024 * 1024)).toString('utf8');
        if (countMatches(text, patterns) < patterns.length) continue;
        const line = text.split('\n').findIndex((row) => countMatches(row, patterns) > 0) + 1;
        hits.push({
          path,
          score: 0,
          title: /^# (.*)/.exec(text)?.[1] ?? '',
          snippet: excerpt(text, patterns),
          line: Math.max(1, line),
        });
      }
    }
    return hits.sort((a, b) => a.path.localeCompare(b.path)).slice(0, limit);
  },
});
