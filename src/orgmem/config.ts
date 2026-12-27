import { lstat, open, readFile, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';

/**
 * Optional OrgMem mode. One process serves exactly one owner: the owner is fixed by the
 * server's configuration file and is never taken from a request.
 */
export const SCOPES = ['conversations', 'documents', 'artifacts', 'retrieval'] as const;
export type Scope = (typeof SCOPES)[number];

export interface OrgMemConfig {
  readonly owner: string;
  readonly label: string;
  /** `qmd` runs the pinned CLI. `synthetic` scans a fictional vault for development. */
  readonly backend: 'qmd' | 'synthetic';
  readonly vault: string;
  /** The owner's own AI-Memory folder, mounted read-only. */
  readonly source: string;
  /** QMD's isolated folder: index.sqlite, config/qmd and runtime/. */
  readonly index?: string;
  readonly map: string;
  /** Private folder for append-only continuations. */
  readonly continuations: string;
  readonly continuation: {
    readonly provider: 'stub' | 'llama-cpp';
    readonly model: string;
    readonly contextTokens: number;
    readonly replyTokens: number;
  };
  /** Required unless the vault carries the generator's fictional-content marker. */
  readonly accessTokenFile?: string;
  readonly synthetic: boolean;
}

/** Errors whose message is safe to show. Everything else is reported generically. */
export class OrgMemError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = 'orgmem_error',
  ) {
    super(message);
    this.name = 'OrgMemError';
  }
}

const SYNTHETIC_MARKER = '.orgmem-synthetic';

const requireThat = (ok: unknown, message: string): void => {
  if (!ok) throw new OrgMemError(500, message, 'configuration');
};

const isWithin = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

const canonicalFolder = async (value: unknown, name: string): Promise<string> => {
  requireThat(typeof value === 'string' && isAbsolute(value), `OrgMem ${name} must be absolute.`);
  const path = value as string;
  const real = await realpath(path).catch(() => '');
  requireThat(
    real === path && (await stat(path)).isDirectory(),
    `Check the OrgMem ${name} folder.`,
  );
  return path;
};

export const loadOrgMemConfig = async (file: string): Promise<OrgMemConfig> => {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  } catch {
    throw new OrgMemError(500, 'Cannot read the OrgMem configuration.', 'configuration');
  }
  requireThat(/^[a-z][a-z0-9_-]{0,31}$/.test(String(raw.owner)), 'Unsupported OrgMem owner.');
  const vault = await canonicalFolder(raw.vault, 'vault');
  const source = await canonicalFolder(raw.source, 'source');
  const continuations = await canonicalFolder(raw.continuations, 'continuations');
  requireThat(
    !isWithin(continuations, vault) && !isWithin(continuations, source),
    'Keep continuations outside the vault and the archive.',
  );
  const info = await stat(continuations);
  requireThat(
    (info.mode & 0o077) === 0 && (!process.getuid || info.uid === process.getuid()),
    'The continuations folder must be private (mode 0700).',
  );
  const backend = raw.backend ?? 'qmd';
  requireThat(backend === 'qmd' || backend === 'synthetic', 'Unknown OrgMem backend.');
  const synthetic = await lstat(join(vault, SYNTHETIC_MARKER)).then(
    (entry) => entry.isFile(),
    () => false,
  );
  requireThat(
    synthetic || backend === 'qmd',
    'The synthetic backend serves fictional vaults only.',
  );
  requireThat(
    synthetic || typeof raw.accessTokenFile === 'string',
    'A real vault needs accessTokenFile.',
  );
  requireThat(typeof raw.map === 'string' && isAbsolute(raw.map), 'OrgMem map must be absolute.');
  const continuation = (raw.continuation ?? {}) as Record<string, unknown>;
  const provider = continuation.provider ?? 'stub';
  requireThat(provider === 'stub' || provider === 'llama-cpp', 'Continuations are local only.');
  const contextTokens = Number(continuation.contextTokens ?? 8192);
  const replyTokens = Number(continuation.replyTokens ?? 1024);
  requireThat(
    Number.isInteger(contextTokens) &&
      Number.isInteger(replyTokens) &&
      replyTokens >= 64 &&
      contextTokens >= 2 * replyTokens &&
      contextTokens <= 262_144,
    'Check the OrgMem continuation token limits.',
  );
  return {
    owner: raw.owner as string,
    label: typeof raw.label === 'string' ? raw.label.slice(0, 60) : `OrgMem ${String(raw.owner)}`,
    backend: backend as OrgMemConfig['backend'],
    vault,
    source,
    index: backend === 'qmd' ? await canonicalFolder(raw.index, 'index') : undefined,
    map: raw.map as string,
    continuations,
    continuation: {
      provider: provider as 'stub' | 'llama-cpp',
      model: provider === 'stub' ? 'stub' : String(continuation.model ?? 'local-qwen-9b'),
      contextTokens,
      replyTokens,
    },
    accessTokenFile: raw.accessTokenFile as string | undefined,
    synthetic,
  };
};

/**
 * Read one regular file below `root` without following any symlink. Callers pass relative
 * paths from the map or from QMD, so both the shape and the resolved location are checked.
 */
export const readInside = async (root: string, rel: string, limit: number): Promise<Buffer> => {
  const segments = rel.split('/');
  if (
    rel.length > 1024 ||
    segments.some((part) => !part || part.startsWith('.') || /[\\:\p{Cc}]/u.test(part))
  ) {
    throw new OrgMemError(400, 'Invalid path.', 'invalid_path');
  }
  const path = join(root, ...segments);
  if ((await realpath(path).catch(() => '')) !== path) {
    throw new OrgMemError(404, 'Source not available.', 'unavailable');
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) {
      throw new OrgMemError(422, 'Source is not a readable file.', 'unavailable');
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
};
