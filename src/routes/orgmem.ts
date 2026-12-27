import express, { Router, type ErrorRequestHandler, type Request, type Response } from 'express';
import { createArchive } from '../orgmem/archive.js';
import { createQmdBackend, createSyntheticBackend, type SearchBackend } from '../orgmem/backend.js';
import { OrgMemError, SCOPES, loadOrgMemConfig, type Scope } from '../orgmem/config.js';
import { createContinuations } from '../orgmem/continuation.js';
import { createGate } from '../orgmem/gate.js';
import { normalizeOrgMemQuery } from '../orgmem/query.js';
import { requireLocalOrigin } from './local-origin.js';
import { requireLoopback } from './loopback.js';

const integer = (value: unknown, fallback: number, min: number, max: number): number => {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new OrgMemError(400, `Use a whole number from ${min} to ${max}.`, 'invalid');
  }
  return number;
};

const optional = (value: unknown): number | undefined =>
  value === undefined ? undefined : integer(value, 1, 1, 10_000_000);

/** Optional OrgMem mode. Returns undefined, and changes nothing, unless ORGMEM_CONFIG is set. */
export const createOrgMem = async (
  file: string | undefined = process.env.ORGMEM_CONFIG,
  injected?: SearchBackend,
): Promise<Router | undefined> => {
  if (!file) return undefined;
  const config = await loadOrgMemConfig(file);
  const backend =
    injected ??
    (config.backend === 'qmd' ? await createQmdBackend(config) : createSyntheticBackend(config));
  const archive = createArchive(config, backend);
  const continuations = createContinuations(config, archive);
  const gate = await createGate(config);
  const router = Router();

  const handle =
    (work: (req: Request) => Promise<unknown>) =>
    async (req: Request, res: Response): Promise<void> => {
      try {
        res.json(await work(req));
      } catch (error) {
        const known = error instanceof OrgMemError ? error : undefined;
        // Log the kind of failure only. Messages can carry paths, titles or queries.
        if (!known) console.error('[orgmem]', (error as Error)?.name ?? 'Error');
        res
          .status(known?.status ?? 500)
          .json({ error: known?.message ?? 'OrgMem could not complete this.', code: known?.code });
      }
    };

  // Bodies are parsed here because the app-wide error handler logs rejected bodies.
  const rejectBody: ErrorRequestHandler = (error, _req, res, _next) => {
    const status = Number((error as { status?: unknown }).status);
    res
      .status(status >= 400 && status < 500 ? status : 500)
      .json({ error: 'Invalid request body.' });
  };
  router.use(gate.middleware);
  router.use(
    '/api/orgmem',
    requireLocalOrigin,
    requireLoopback,
    express.json({ limit: '512kb' }),
    rejectBody,
  );
  router.post('/api/orgmem/session', (req, res) => void gate.signIn(req, res));

  router.get(
    '/api/orgmem/status',
    handle(async () => {
      const map = await archive.loadMap();
      return {
        owner: config.owner,
        label: config.label,
        synthetic: config.synthetic,
        search: { kind: backend.kind, name: backend.name },
        snapshot: {
          vault_created_at: map.vault.created_at,
          map_built_at: map.built_at,
          counts: map.vault.counts,
          coverage: map.coverage,
          feeds: map.sources
            .filter((s) => s.kind === 'feed')
            .map((s) => ({ device: s.device, checked: s.checked })),
        },
        continuation: {
          provider: config.continuation.provider,
          model: config.continuation.model,
        },
      };
    }),
  );

  router.post(
    '/api/orgmem/search',
    handle(async (req) => {
      const scope = String(req.body?.scope ?? 'everything');
      if (scope !== 'everything' && !SCOPES.includes(scope as Scope)) {
        throw new OrgMemError(400, 'Unsupported scope.', 'invalid');
      }
      const query = normalizeOrgMemQuery(req.body?.query);
      return archive.search(
        query,
        scope as Scope | 'everything',
        integer(req.body?.limit, 20, 1, 50),
      );
    }),
  );

  router.post(
    '/api/orgmem/read',
    handle((req) =>
      archive.read(
        String(req.body?.note ?? ''),
        req.body?.query ? normalizeOrgMemQuery(req.body.query) : '',
        {
          around: optional(req.body?.around),
          from: optional(req.body?.from),
        },
        integer(req.body?.size, 40, 1, 200),
      ),
    ),
  );

  router.post(
    '/api/orgmem/export',
    handle(async (req) => {
      const { info, body } = await archive.full(String(req.body?.note ?? ''));
      return { ...info, messages: body.messages };
    }),
  );

  router.post(
    '/api/orgmem/continuations/preview',
    handle((req) => continuations.preview(req.body ?? {})),
  );
  router.post(
    '/api/orgmem/continuations',
    handle((req) => continuations.send(req.body ?? {})),
  );
  router.post(
    '/api/orgmem/continuations/list',
    handle((req) =>
      continuations.list(
        req.body?.chat
          ? { provider: String(req.body.provider), chat: String(req.body.chat) }
          : undefined,
      ),
    ),
  );

  router.use('/api/orgmem', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });
  return router;
};
