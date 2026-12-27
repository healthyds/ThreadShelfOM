import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { Request, RequestHandler, Response } from 'express';
import { packagePath } from '../paths.js';
import { localOriginRejection } from '../routes/local-origin.js';
import { OrgMemError, type OrgMemConfig } from './config.js';

const SESSION_MS = 12 * 60 * 60 * 1000;
const FAILURE_DELAY_MS = 750;
const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

export interface Gate {
  readonly middleware: RequestHandler;
  readonly signIn: (req: Request, res: Response) => Promise<void>;
  readonly authenticated: (req: Request) => boolean;
  readonly required: boolean;
}

/**
 * One access token per owner and process. The gate covers every API of this server, not only
 * the OrgMem routes: ThreadShelf's folder import can read any path the process can read.
 */
export const createGate = async (config: OrgMemConfig): Promise<Gate> => {
  let expected: Buffer | undefined;
  if (config.accessTokenFile) {
    const info = await stat(config.accessTokenFile).catch(() => undefined);
    if (!info?.isFile() || info.mode & 0o077) {
      throw new OrgMemError(
        500,
        'The access token file must be private (mode 0600).',
        'configuration',
      );
    }
    const token = (await readFile(config.accessTokenFile, 'utf8')).trim();
    if (token.length < 32) {
      throw new OrgMemError(500, 'Use an access token of at least 32 characters.', 'configuration');
    }
    expected = digest(token);
  }
  const sessions = new Map<string, number>();
  let failing = Promise.resolve();
  const cookieName = `orgmem_${config.owner}`;

  const authenticated = (req: Request): boolean => {
    if (!expected) return true;
    const cookie = (req.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName}=`));
    const until = cookie && sessions.get(cookie.slice(cookieName.length + 1));
    return Boolean(until && until > Date.now());
  };

  const middleware: RequestHandler = (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', contentPolicy);
    const path = req.path.toLowerCase();
    const guarded = path.startsWith('/api') || path.startsWith('/v1');
    if (!guarded) return next();
    res.setHeader('Cache-Control', 'no-store');
    const open = path === '/api/health' || path === '/api/orgmem/session';
    if (open || authenticated(req)) return next();
    res.status(401).json({ error: 'Sign in to this OrgMem reader.', code: 'signed_out' });
  };

  const signIn = async (req: Request, res: Response): Promise<void> => {
    if (localOriginRejection(req)) {
      res.status(403).json({ error: 'Forbidden origin' });
      return;
    }
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (expected && !timingSafeEqual(digest(token), expected)) {
      // Failures queue behind each other, which bounds guessing without locking anyone out.
      failing = failing.then(() => new Promise((done) => setTimeout(done, FAILURE_DELAY_MS)));
      await failing;
      res.status(401).json({ error: 'That access token was not accepted.', code: 'signed_out' });
      return;
    }
    const now = Date.now();
    for (const [key, until] of sessions) if (until <= now) sessions.delete(key);
    const id = randomBytes(32).toString('base64url');
    sessions.set(id, now + SESSION_MS);
    res.setHeader(
      'Set-Cookie',
      `${cookieName}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`,
    );
    res.json({ ok: true });
  };

  return { middleware, signIn, authenticated, required: Boolean(expected) };
};

/** Blocks remote images, scripts, frames and connections in every page this server sends. */
const contentPolicy = (() => {
  let inline = '';
  try {
    const page = readFileSync(packagePath('public', 'index.html'), 'utf8');
    for (const [, body] of page.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      inline += ` 'sha256-${createHash('sha256').update(body!).digest('base64')}'`;
    }
  } catch {
    // The UI is not built. API-only use needs no script hash.
  }
  return [
    "default-src 'self'",
    `script-src 'self'${inline}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
})();
