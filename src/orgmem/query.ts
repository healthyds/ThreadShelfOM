import { OrgMemError } from './config.js';

export const MAX_QUERY = 256;

/** The accepted query contract, matching the existing OrgMem QMD tools. */
export const normalizeOrgMemQuery = (value: unknown): string => {
  const query = typeof value === 'string' ? value.trim() : '';
  if (
    !query ||
    [...query].length > MAX_QUERY ||
    query.startsWith('-') ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(query.replace(/\u200d/g, ''))
  ) {
    throw new OrgMemError(
      400,
      `Use 1 to ${MAX_QUERY} printable characters that do not start with a hyphen.`,
      'invalid_query',
    );
  }
  return query;
};

/** Case and accent folding close to SQLite's `unicode61` tokenizer. */
const fold = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * QMD finds the note; these patterns find the message inside it. They follow QMD's lexical
 * syntax: quoted phrases, `-negation`, hyphenated terms as phrases, plain words as prefixes.
 * QMD also stems English words, which is not repeated here: a stem-only hit stays a
 * whole-conversation result instead of pointing at a guessed message.
 */
export const queryPatterns = (query: string): readonly RegExp[] => {
  const patterns: RegExp[] = [];
  for (const [, minus, phrase, word] of query.matchAll(/(-?)(?:"([^"]*)"?|([^\s"]+))/g)) {
    if (minus) continue;
    const text = fold(phrase ?? word ?? '');
    const parts = text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    if (!parts.length) continue;
    if (CJK.test(text)) {
      patterns.push(new RegExp(parts.map(escape).join('[^\\p{L}\\p{N}]+'), 'u'));
      continue;
    }
    const exact = phrase !== undefined || parts.length > 1;
    patterns.push(
      new RegExp(
        `(?<![\\p{L}\\p{N}])${parts.map(escape).join('[^\\p{L}\\p{N}]+')}${exact ? '(?![\\p{L}\\p{N}])' : ''}`,
        'u',
      ),
    );
  }
  return patterns;
};

export const countMatches = (text: string, patterns: readonly RegExp[]): number => {
  const folded = fold(text);
  return patterns.reduce((count, pattern) => count + (pattern.test(folded) ? 1 : 0), 0);
};

/** A one-paragraph excerpt around the first matching term. */
export const excerpt = (text: string, patterns: readonly RegExp[], size = 320): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  const folded = fold(flat);
  const at = patterns.reduce((best, pattern) => {
    const index = folded.search(pattern);
    return index >= 0 && index < best ? index : best;
  }, Number.MAX_SAFE_INTEGER);
  // Folding can shift offsets slightly. The window is wide enough to absorb that.
  const start = at === Number.MAX_SAFE_INTEGER ? 0 : Math.max(0, at - Math.floor(size / 3));
  const slice = [...flat.slice(start, start + size * 2)].slice(0, size).join('');
  return `${start > 0 ? '…' : ''}${slice.replace(/^[\udc00-\udfff]/, '')}${start + size < flat.length ? '…' : ''}`;
};
