export const SCOPES = [
  'everything',
  'conversations',
  'documents',
  'artifacts',
  'retrieval',
] as const;
export type OrgMemScope = (typeof SCOPES)[number];

export interface OrgMemStatus {
  readonly owner: string;
  readonly label: string;
  readonly synthetic: boolean;
  readonly search: { readonly kind: 'lexical'; readonly name: string };
  readonly snapshot: {
    readonly vault_created_at: number;
    readonly map_built_at: number;
    readonly counts: Readonly<Record<string, number>>;
    readonly coverage: {
      readonly mapped: number;
      readonly message_level: number;
      readonly thread_level: number;
      readonly index_verified: boolean;
    };
  };
  readonly continuation: { readonly provider: string; readonly model: string };
}

export interface ChatInfo {
  readonly provider: string;
  readonly account: string | null;
  readonly device: string | null;
  readonly chat: string;
  readonly branch: string | null;
  readonly revision: string;
  readonly state: 'current' | 'superseded' | 'absent';
  readonly title: string;
  readonly project: string | null;
  readonly date: string | null;
  readonly messages: number;
}

export interface OrgMemHit extends Partial<Omit<ChatInfo, 'title'>> {
  readonly note: string;
  readonly scope: string;
  readonly title: string;
  readonly score: number;
  readonly snippet: string;
  readonly obsidian: string;
  readonly attribution: 'message' | 'partial' | 'thread' | 'note';
  readonly reason?: string;
  readonly seq?: number;
  readonly role?: string;
  readonly model?: string | null;
  readonly timestamp?: string | null;
  readonly matches?: number;
  readonly part?: number;
  readonly parts?: number;
}

export interface OrgMemMessage {
  readonly seq: number;
  readonly role: string;
  readonly kind: string;
  readonly timestamp: string | null;
  readonly id: string | null;
  readonly model: string | null;
  readonly text: string;
  readonly clipped?: number;
}

export interface ConversationView extends ChatInfo {
  readonly kind: 'conversation';
  readonly note: string;
  readonly obsidian: string;
  readonly parts: number;
  readonly total: number;
  readonly focus: number;
  readonly matches: readonly number[];
  readonly siblings: readonly { readonly note: string; readonly branch: string | null }[];
  readonly related: readonly {
    readonly note: string;
    readonly title: string;
    readonly available: boolean;
    readonly message: string | null;
  }[];
  readonly window: readonly OrgMemMessage[];
}

export interface NoteView {
  readonly kind: 'note';
  readonly note: string;
  readonly scope: string;
  readonly title: string;
  readonly obsidian: string;
  readonly verified: boolean;
  readonly reason?: string;
  readonly original?: string;
  readonly linkedFrom: readonly {
    readonly note: string;
    readonly title: string;
    readonly branch: string | null;
    readonly seq: number | null;
  }[];
  readonly text: string;
  readonly clipped?: number;
}

export interface PlanTurn {
  readonly origin: 'archive' | 'continuation';
  readonly seq: number;
  readonly role: string;
  readonly tokens: number;
  readonly omitted?: 'kind' | 'context';
  readonly excerpt: string;
}

export interface ContinuationPlan {
  readonly turns: readonly PlanTurn[];
  readonly fits: boolean;
  readonly tokens: { readonly used: number; readonly budget: number; readonly context: number };
  readonly destination: { readonly provider: string; readonly model: string };
}

export interface BranchTurn {
  readonly turn_id: string;
  readonly role: 'user' | 'assistant';
  readonly timestamp: string;
  readonly provider: string;
  readonly model: string;
  readonly text: string;
}

export interface Branch {
  readonly branch_id: string;
  readonly created_at: string;
  readonly parent: { readonly through_seq: number; readonly digest: string };
  readonly turns: readonly BranchTurn[];
  readonly unfinished: { readonly prompt: BranchTurn; readonly reason: string } | null;
  readonly parent_state?: 'current' | 'superseded' | 'replaced' | 'missing';
}

export class OrgMemApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

const call = async <T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> => {
  const response = await fetch(`/api/orgmem/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const data = (await response.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!response.ok) {
    throw new OrgMemApiError(response.status, data.error ?? 'Request failed.', data.code);
  }
  return data as T;
};

export const orgmem = {
  status: () => call<OrgMemStatus>('status'),
  signIn: (token: string) => call<{ ok: boolean }>('session', { token }),
  search: (query: string, scope: string, limit: number, signal?: AbortSignal) =>
    call<{
      results: OrgMemHit[];
      timing: { search_ms: number; attribute_ms: number };
    }>('search', { query, scope, limit }, signal),
  read: (
    input: { note: string; query?: string; around?: number; from?: number; size?: number },
    signal?: AbortSignal,
  ) => call<ConversationView | NoteView>('read', input, signal),
  export: (note: string) => call<ChatInfo & { messages: OrgMemMessage[] }>('export', { note }),
  preview: (
    input: { note?: string; seq?: number; branch?: string; prompt?: string },
    signal?: AbortSignal,
  ) => call<ContinuationPlan>('continuations/preview', input, signal),
  send: (input: {
    note?: string;
    seq?: number;
    branch?: string;
    after?: number;
    prompt: string;
    requestId: string;
  }) => call<Branch>('continuations', input),
  branches: (provider: string, chat: string) =>
    call<{ branches: Branch[]; unreadable: number }>('continuations/list', { provider, chat }),
};
