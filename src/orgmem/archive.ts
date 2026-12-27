import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { OrgMemError, readInside, type OrgMemConfig, type Scope } from './config.js';
import { parseNotePath, type BackendHit, type SearchBackend } from './backend.js';
import { createMapLoader, type MapChat, type MapNote, type OrgMemMap } from './map.js';
import { countMatches, excerpt, queryPatterns } from './query.js';

const MAX_TRANSCRIPT = 64 * 1024 * 1024;
const MAX_NOTE = 10 * 1024 * 1024;
const CACHE_BYTES = 96 * 1024 * 1024;
const MESSAGE_CHARS = 100_000;

export interface OrgMemMessage {
  readonly seq: number;
  readonly role: string;
  readonly kind: string;
  readonly timestamp: string | null;
  readonly id: string | null;
  readonly model: string | null;
  readonly text: string;
}

export interface Transcript {
  readonly title: string;
  readonly project: string | null;
  readonly startedAt: string | null;
  readonly messages: readonly OrgMemMessage[];
}

/** A stable reference to one verified revision of one conversation path. */
export interface ParentRef {
  readonly owner: string;
  readonly account: string | null;
  readonly device: string | null;
  readonly provider: string;
  readonly chat: string;
  readonly branch: string | null;
  readonly digest: string;
  readonly path: string;
  readonly through_seq: number;
  readonly through_id: string | null;
}

/**
 * How precisely a hit is attributed.
 * `message`: one verified message holds every term. `partial`: it holds some of them.
 * `thread`: the conversation is certain, the message is not. `note`: only the note is known.
 */
export type Attribution = 'message' | 'partial' | 'thread' | 'note';

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
const oneLine = (value: string): string => value.split(/\s+/).filter(Boolean).join(' ');
/** Undo the reader's inert escaping for display. The client still renders plain text only. */
const readable = (value: string): string =>
  value.replaceAll('&#91;[', '[[').replaceAll('&#33;[', '![').replaceAll('&lt;', '<');

/** Written by the reader itself. The same characters inside archived text are escaped. */
const EMBED = /!\[\[(images\/[0-9a-f]{64}\.[a-z]+)\]\]/g;

const parseTranscript = (raw: Buffer, owner: string): Transcript => {
  const rows = raw
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((row) => JSON.parse(row));
  const [meta, ...messages] = rows as [Record<string, unknown>, ...OrgMemMessage[]];
  if (meta.owner !== owner || meta.message_count !== messages.length) {
    throw new Error('Transcript identity mismatch');
  }
  const first = messages.find((m) => m.role === 'user')?.text ?? 'Conversation';
  return {
    title:
      oneLine(String(meta.title ?? '')).slice(0, 180) ||
      oneLine(first).slice(0, 110) ||
      'Conversation',
    project: meta.project ? oneLine(String(meta.project)) : null,
    startedAt: typeof meta.started_at === 'string' ? meta.started_at : null,
    messages: messages.map((m, i) => ({
      seq: i + 1,
      role: String(m.role),
      kind: String(m.kind ?? 'prompt'),
      timestamp: m.timestamp ?? null,
      id: m.id ?? null,
      model: m.model ?? null,
      text: String(m.text),
    })),
  };
};

const messageAtLine = (note: MapNote, line: number): number => {
  let seq = 0;
  for (const [start, message] of note.lines ?? []) {
    if (start > line) break;
    seq = message;
  }
  return seq;
};

export const createArchive = (config: OrgMemConfig, backend: SearchBackend) => {
  const loadMap = createMapLoader(config);
  const cache = new Map<
    string,
    { readonly size: number; readonly key: string; readonly value: Transcript }
  >();
  let cachedBytes = 0;

  /** Every read is checked against the digest that identifies the revision. */
  const transcript = async (path: string, digest: string): Promise<Transcript> => {
    // A removed or replaced source must stop being served, even while it is cached.
    const key = await stat(join(config.source, path)).then(
      (info) => `${info.ino}:${info.size}:${info.mtimeMs}`,
      () => '',
    );
    const known = cache.get(digest);
    if (known) {
      cache.delete(digest);
      cachedBytes -= known.size;
    }
    if (known && key && known.key === key) {
      cachedBytes += known.size;
      cache.set(digest, known);
      return known.value;
    }
    const raw = await readInside(config.source, path, MAX_TRANSCRIPT);
    if (sha256(raw) !== digest) {
      throw new OrgMemError(409, 'The source transcript changed. Rebuild the map.', 'stale');
    }
    const value = parseTranscript(raw, config.owner);
    cache.set(digest, { size: raw.length, key, value });
    cachedBytes += raw.length;
    for (const [oldest, entry] of cache) {
      if (cachedBytes <= CACHE_BYTES || cache.size === 1) break;
      cache.delete(oldest);
      cachedBytes -= entry.size;
    }
    return value;
  };

  const obsidian = (map: OrgMemMap, path: string): string =>
    `obsidian://open?vault=${encodeURIComponent(map.vault.name)}&file=${encodeURIComponent(path)}`;

  const chatInfo = (map: OrgMemMap, chat: MapChat, body: Transcript) => {
    const source = map.sources[chat.source]!;
    return {
      provider: chat.provider,
      account: source.account ?? null,
      device: source.device ?? null,
      chat: chat.chat,
      branch: chat.branch,
      revision: chat.digest,
      state: chat.state,
      title: body.title,
      project: body.project,
      date: body.startedAt,
      messages: chat.messages,
      note: chat.notes[0]!,
    };
  };

  /** Rank messages of one note part by matched terms, preferring the line QMD reported. */
  const locate = (body: Transcript, note: MapNote, patterns: readonly RegExp[], line: number) => {
    const present = new Set((note.lines ?? []).map(([, seq]) => seq).filter(Boolean));
    const reported = messageAtLine(note, line);
    let best = { seq: 0, terms: 0 };
    const matches: number[] = [];
    for (const message of body.messages) {
      if (!present.has(message.seq)) continue;
      const terms = countMatches(message.text, patterns);
      if (terms) matches.push(message.seq);
      if (terms > best.terms || (terms && terms === best.terms && message.seq === reported)) {
        best = { seq: message.seq, terms };
      }
    }
    return { ...best, matches };
  };

  const describe = async (map: OrgMemMap, hit: BackendHit, patterns: readonly RegExp[]) => {
    const { scope } = parseNotePath(hit.path);
    const note = map.notes[hit.path];
    const base = {
      note: hit.path,
      scope,
      score: hit.score,
      snippet: readable(hit.snippet).trim(),
      line: hit.line,
      obsidian: obsidian(map, hit.path),
      title: readable(hit.title) || 'Untitled note',
      attribution: 'note' as Attribution,
      reason: undefined as string | undefined,
    };
    if (!note) return { ...base, reason: 'This note is not in the map yet.' };
    if (hit.docid && !note.sha256.startsWith(hit.docid)) {
      return { ...base, reason: 'The index and the map describe different revisions.' };
    }
    if (note.chat === undefined) {
      return { ...base, part: note.part, linkedFrom: note.chats?.length ?? 0 };
    }
    const chat = map.chats[note.chat]!;
    let body: Transcript;
    try {
      body = await transcript(chat.path, chat.digest);
    } catch {
      return { ...base, reason: 'The source transcript is missing or has changed.' };
    }
    const info = {
      ...base,
      ...chatInfo(map, chat, body),
      note: hit.path,
      part: note.part,
      parts: chat.notes.length,
    };
    if (!note.lines) return { ...info, attribution: 'thread' as Attribution };
    const found = locate(body, note, patterns, hit.line);
    if (!found.terms) return { ...info, attribution: 'thread' as Attribution };
    const message = body.messages[found.seq - 1]!;
    return {
      ...info,
      attribution: (found.terms === patterns.length ? 'message' : 'partial') as Attribution,
      seq: found.seq,
      messageId: message.id,
      role: message.role,
      model: message.model,
      timestamp: message.timestamp,
      snippet: excerpt(message.text, patterns),
      matches: found.matches.length,
    };
  };

  return {
    config,
    backend,
    loadMap,
    transcript,

    async search(query: string, scope: Scope | 'everything', limit: number) {
      const map = await loadMap();
      const empty = scope !== 'everything' && !map.vault.counts[scope];
      const started = performance.now();
      const hits = empty ? [] : await backend.search(query, scope, limit);
      const searched = performance.now();
      const patterns = queryPatterns(query);
      const results = [];
      for (const hit of hits) results.push(await describe(map, hit, patterns));
      return {
        results,
        search: { kind: backend.kind, name: backend.name },
        timing: {
          search_ms: Math.round(searched - started),
          attribute_ms: Math.round(performance.now() - searched),
        },
      };
    },

    /** A bounded window of one conversation, or the inert text of any other note. */
    async read(
      path: string,
      query: string,
      at: { readonly around?: number; readonly from?: number },
      size: number,
    ) {
      parseNotePath(path);
      const map = await loadMap();
      const note = map.notes[path];
      const patterns = query ? queryPatterns(query) : [];
      if (note?.chat !== undefined) {
        const chat = map.chats[note.chat]!;
        const body = await transcript(chat.path, chat.digest).catch(() => undefined);
        if (body) {
          const total = body.messages.length;
          const matches = patterns.length
            ? body.messages.filter((m) => countMatches(m.text, patterns)).map((m) => m.seq)
            : [];
          const centre = Math.min(Math.max(at.around ?? matches[0] ?? 1, 1), Math.max(total, 1));
          const from =
            at.from ?? Math.max(1, Math.min(centre - Math.floor(size / 3), total - size + 1));
          const siblings = map.chats
            .filter((c) => c !== chat && c.source === chat.source && c.chat === chat.chat)
            .map((c) => ({ note: c.notes[0]!, branch: c.branch }));
          return {
            kind: 'conversation' as const,
            ...chatInfo(map, chat, body),
            note: path,
            obsidian: obsidian(map, path),
            parts: chat.notes.length,
            total,
            focus: centre,
            matches,
            siblings,
            related: await Promise.all((chat.related ?? []).map((p) => noteTitle(map, p))),
            window: body.messages.slice(from - 1, from - 1 + size).map((m) => ({
              ...m,
              text: m.text.slice(0, MESSAGE_CHARS),
              clipped: m.text.length > MESSAGE_CHARS ? m.text.length : undefined,
            })),
          };
        }
      }
      const raw = await readInside(config.vault, path, MAX_NOTE);
      const text = raw.toString('utf8');
      const linked = [];
      for (const index of note?.chats ?? []) {
        const chat = map.chats[index]!;
        const body = await transcript(chat.path, chat.digest).catch(() => undefined);
        // A retrieval note names its message. Skip branches that do not contain it.
        const seq = note?.message && body?.messages.find((m) => m.id === note.message)?.seq;
        if (body && (!note?.message || seq)) {
          linked.push({
            note: chat.notes[0]!,
            title: body.title,
            branch: chat.branch,
            seq: seq || null,
          });
        }
      }
      const verified = Boolean(note && note.sha256 === sha256(raw));
      const start = text.indexOf('\n\n', text.indexOf('\n\n') + 2) + 2;
      return {
        kind: 'note' as const,
        note: path,
        scope: parseNotePath(path).scope,
        title: readable(/^# (.*)/.exec(text)?.[1] ?? 'Untitled note'),
        obsidian: obsidian(map, path),
        verified,
        reason: verified
          ? undefined
          : 'Shown from the reader note. Its source could not be verified against the map.',
        original: note?.asset ? note.asset.path.split('/').pop() : undefined,
        linkedFrom: linked,
        text: readable(
          text
            .slice(start)
            .replace(EMBED, 'Image kept in the vault as $1. Open the note in Obsidian to see it.'),
        ).slice(0, MESSAGE_CHARS * 5),
        clipped: text.length - start > MESSAGE_CHARS * 5 ? text.length - start : undefined,
      };
    },

    /** The full conversation, for export. */
    async full(path: string) {
      parseNotePath(path);
      const map = await loadMap();
      const index = map.notes[path]?.chat;
      if (index === undefined) throw new OrgMemError(404, 'Not a conversation.', 'unavailable');
      const chat = map.chats[index]!;
      const body = await transcript(chat.path, chat.digest);
      return { info: chatInfo(map, chat, body), body };
    },

    async parent(path: string, seq: number): Promise<ParentRef> {
      const { info, body } = await this.full(path);
      const message = body.messages[seq - 1];
      if (!message) throw new OrgMemError(400, 'Choose a message in this conversation.', 'invalid');
      const map = await loadMap();
      const chat = map.chats[map.notes[path]!.chat!]!;
      return {
        owner: config.owner,
        account: info.account,
        device: info.device,
        provider: info.provider,
        chat: info.chat,
        branch: info.branch,
        digest: chat.digest,
        path: chat.path,
        through_seq: seq,
        through_id: message.id,
      };
    },

    /** Compare a saved parent with the archive as it is now. */
    async parentState(ref: ParentRef) {
      const map = await loadMap();
      const same = map.chats.filter(
        (c) =>
          c.chat === ref.chat &&
          c.branch === ref.branch &&
          c.provider === ref.provider &&
          (map.sources[c.source]!.account ?? null) === ref.account &&
          (map.sources[c.source]!.device ?? null) === ref.device,
      );
      const body = await transcript(ref.path, ref.digest).catch(() => undefined);
      const exact = same.find((c) => c.digest === ref.digest);
      const note = (exact ?? same[0])?.notes[0] ?? null;
      const state = body
        ? exact?.state === 'current'
          ? 'current'
          : 'superseded'
        : same.length
          ? 'replaced'
          : 'missing';
      return { state: state as 'current' | 'superseded' | 'replaced' | 'missing', note, body };
    },
  };

  async function noteTitle(map: OrgMemMap, path: string) {
    try {
      parseNotePath(path);
      const text = (await readInside(config.vault, path, MAX_NOTE)).toString('utf8');
      return {
        note: path,
        title: readable(/^# (.*)/.exec(text)?.[1] ?? path),
        available: true,
        message: map.notes[path]?.message ?? null,
      };
    } catch {
      return { note: path, title: 'Unavailable attachment', available: false, message: null };
    }
  }
};

export type Archive = ReturnType<typeof createArchive>;
