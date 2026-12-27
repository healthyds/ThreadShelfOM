import { readFile, stat } from 'node:fs/promises';
import { OrgMemError, type OrgMemConfig, type Scope } from './config.js';

export const MAP_FORMAT = 'orgmem-threadshelf-map';
export const MAP_VERSION = 1;

export interface MapSource {
  readonly kind: 'history' | 'feed';
  readonly account?: string;
  readonly device?: string;
  readonly provider?: string;
  readonly verified: string;
  readonly checked?: number;
}

export interface MapChat {
  readonly source: number;
  readonly provider: string;
  readonly chat: string;
  readonly branch: string | null;
  readonly digest: string;
  readonly path: string;
  readonly messages: number;
  readonly notes: readonly string[];
  readonly state: 'current' | 'superseded' | 'absent';
  readonly latest?: { readonly digest: string; readonly path: string };
  readonly related?: readonly string[];
}

export interface MapNote {
  readonly sha256: string;
  readonly part: number;
  /** Conversation notes: which transcript this file renders, and where. */
  readonly chat?: number;
  readonly offset?: number;
  /** `[first line, message number]`. Message 0 is the related-material section. */
  readonly lines?: readonly (readonly [number, number])[];
  /** Other notes: conversations that link here, and the exact message when known. */
  readonly chats?: readonly number[];
  readonly message?: string;
  readonly asset?: { readonly source: number; readonly path: string; readonly digest: string };
}

export interface OrgMemMap {
  readonly format: string;
  readonly version: number;
  readonly owner: string;
  readonly built_at: number;
  readonly vault: {
    readonly name: string;
    readonly created_at: number;
    readonly counts: Readonly<Record<Scope, number>>;
  };
  readonly coverage: {
    readonly mapped: number;
    readonly message_level: number;
    readonly thread_level: number;
    readonly index_verified: boolean;
  };
  readonly sources: readonly MapSource[];
  readonly chats: readonly MapChat[];
  readonly notes: Readonly<Record<string, MapNote>>;
}

const HASH = /^[0-9a-f]{64}$/;

const validate = (map: OrgMemMap, config: OrgMemConfig): void => {
  if (map.format !== MAP_FORMAT || map.version !== MAP_VERSION) {
    throw new OrgMemError(503, 'Rebuild the OrgMem map for this version.', 'map_version');
  }
  if (map.owner !== config.owner) {
    throw new OrgMemError(503, 'The OrgMem map belongs to another owner.', 'map_owner');
  }
  const notes = Object.values(map.notes);
  const chatInRange = (n: number): boolean => Number.isInteger(n) && n >= 0 && n < map.chats.length;
  if (
    !map.chats.every(
      (chat) =>
        HASH.test(chat.digest) &&
        typeof chat.path === 'string' &&
        map.sources[chat.source] !== undefined,
    ) ||
    !notes.every(
      (note) =>
        HASH.test(note.sha256) &&
        (note.chat === undefined || chatInRange(note.chat)) &&
        (note.chats ?? []).every(chatInRange),
    )
  ) {
    throw new OrgMemError(503, 'The OrgMem map is damaged. Rebuild it.', 'map_damaged');
  }
};

/** Loads the map and picks up an atomically replaced file on the next request. */
export const createMapLoader = (config: OrgMemConfig): (() => Promise<OrgMemMap>) => {
  let cached: { readonly key: string; readonly map: OrgMemMap } | undefined;
  return async () => {
    try {
      const info = await stat(config.map);
      const key = `${info.ino}:${info.size}:${info.mtimeMs}`;
      if (cached?.key === key) return cached.map;
      const map = JSON.parse(await readFile(config.map, 'utf8')) as OrgMemMap;
      validate(map, config);
      // A plain object from JSON has inherited keys such as "constructor".
      const notes = Object.assign(Object.create(null) as Record<string, MapNote>, map.notes);
      cached = { key, map: { ...map, notes } };
      return cached.map;
    } catch (error) {
      if (error instanceof OrgMemError) throw error;
      throw new OrgMemError(503, 'Cannot read the OrgMem map.', 'map_unavailable');
    }
  };
};
