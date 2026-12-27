import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { Icons } from '../icons';
import { SidebarToggle } from '../components/SidebarToggle';
import { useUIStore } from '../store';
import { SCOPES, orgmem, type OrgMemHit, type OrgMemStatus } from './api';
import { Highlight, SignIn, isSignedOut, originalDate, provider, useOrgMemStatus } from './shared';

export interface OrgMemSearchParams {
  q?: string;
  scope?: string;
  /** The result to return to after reading. */
  sel?: string;
}

const LIMIT = 20;

const ATTRIBUTION: Readonly<Record<OrgMemHit['attribution'], string>> = {
  message: 'Exact message',
  partial: 'Closest message',
  thread: 'Whole conversation',
  note: 'Note',
};

function Snapshot({ status }: { readonly status: OrgMemStatus }) {
  const { snapshot } = status;
  const [now] = useState(() => Date.now());
  const days = Math.floor((now / 1000 - snapshot.vault_created_at) / 86_400);
  const total = Object.values(snapshot.counts).reduce((sum, n) => sum + n, 0);
  const age = days < 1 ? 'less than a day old' : days === 1 ? '1 day old' : `${days} days old`;
  return (
    <details className="om-snapshot">
      <summary>
        Static snapshot, {age} · {total.toLocaleString()} notes ·{' '}
        {Math.floor((snapshot.coverage.mapped / Math.max(total, 1)) * 100)}% mapped to sources
      </summary>
      <ul>
        {Object.entries(snapshot.counts).map(([scope, count]) => (
          <li key={scope}>
            {scope}: {count.toLocaleString()}
          </li>
        ))}
        <li>
          Vault created {originalDate(new Date(snapshot.vault_created_at * 1000).toISOString())}
        </li>
        <li>Map built {originalDate(new Date(snapshot.map_built_at * 1000).toISOString())}</li>
        <li>
          {snapshot.coverage.message_level.toLocaleString()} conversation notes open at a message,{' '}
          {snapshot.coverage.thread_level.toLocaleString()} at the conversation only
        </li>
        <li>
          {snapshot.coverage.index_verified
            ? 'The search index matched the vault when the map was built.'
            : 'The search index was not compared with the vault when the map was built.'}
        </li>
      </ul>
    </details>
  );
}

export function OrgMemPage() {
  const params = useSearch({ from: '/orgmem' });
  const navigate = useNavigate();
  const setSidebarOpen = useUIStore((s) => s.setSidebarOpen);
  const status = useOrgMemStatus();
  const query = params.q?.trim() ?? '';
  const scope = (SCOPES as readonly string[]).includes(params.scope ?? '')
    ? params.scope!
    : 'everything';
  const [draft, setDraft] = useState(query);
  const list = useRef<HTMLDivElement>(null);

  const results = useQuery({
    queryKey: ['orgmem', 'search', query, scope],
    queryFn: ({ signal }) => orgmem.search(query, scope, LIMIT, signal),
    enabled: Boolean(query && status.data),
    retry: false,
    // Returning from a conversation shows the same list, not a new search.
    staleTime: Infinity,
  });

  const go = (next: OrgMemSearchParams) => void navigate({ to: '/orgmem', search: next });
  const hits = results.data?.results;

  useEffect(() => {
    if (!hits || !params.sel) return;
    list.current
      ?.querySelector<HTMLElement>(`[data-note="${CSS.escape(params.sel)}"]`)
      ?.focus({ preventScroll: false });
  }, [hits, params.sel]);

  const open = async (hit: OrgMemHit) => {
    await navigate({ to: '/orgmem', search: { q: query, scope, sel: hit.note }, replace: true });
    await navigate({
      to: '/orgmem/read',
      search: { note: hit.note, q: query, scope, seq: hit.seq },
    });
  };

  const moveFocus = (event: React.KeyboardEvent) => {
    const step = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[event.key];
    if (!step || event.ctrlKey || event.metaKey || event.altKey) return;
    const cards = [...(list.current?.querySelectorAll<HTMLElement>('.om-open') ?? [])];
    const at = cards.indexOf(document.activeElement as HTMLElement);
    const next = cards[at + step];
    if (at < 0 || !next) return;
    event.preventDefault();
    next.focus();
  };

  return (
    <>
      <div className="topbar">
        <SidebarToggle onMenu={() => setSidebarOpen(true)} />
        <div className="crumbs">
          <span>{status.data?.label ?? 'OrgMem'}</span>
          {status.data?.synthetic && <span className="om-chip">Fictional data</span>}
        </div>
      </div>
      <div className="om-page">
        {isSignedOut(status.error) ? (
          <SignIn />
        ) : status.error ? (
          <div className="banner err" role="alert">
            {status.error.message}
          </div>
        ) : (
          <>
            <form
              className="search-card"
              role="search"
              onSubmit={(event) => {
                event.preventDefault();
                go({ q: draft.trim() || undefined, scope });
              }}
            >
              <span className="search-ico">{Icons.search}</span>
              <input
                id="orgmemQuery"
                autoFocus={!params.sel}
                maxLength={256}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder="Search the full collection"
                aria-label="Search the full collection"
              />
              <button className="btn primary" disabled={!draft.trim()}>
                Search
              </button>
            </form>
            <div className="om-scopes" role="group" aria-label="Scope">
              {SCOPES.map((item) => (
                <button
                  key={item}
                  className="btn sm"
                  aria-pressed={scope === item}
                  onClick={() => go({ q: query || undefined, scope: item })}
                >
                  {item[0]!.toUpperCase() + item.slice(1)}
                </button>
              ))}
              <span className="om-mode" title={status.data?.search.name}>
                Keyword search, matches words rather than meaning
              </span>
            </div>
            {status.data && <Snapshot status={status.data} />}
            <div aria-live="polite" className="om-count">
              {results.isFetching
                ? 'Searching…'
                : hits
                  ? `${hits.length === LIMIT ? `Top ${LIMIT}` : hits.length} ${hits.length === 1 ? 'result' : 'results'}`
                  : ''}
            </div>
            {results.error && (
              <div className="banner err" role="alert">
                {results.error.message}
              </div>
            )}
            {hits?.length === 0 && (
              <div className="empty">
                <h3>No matches</h3>
                <p>
                  Every word must appear in the same note. Try fewer words, a different spelling or
                  the Everything scope.
                </p>
              </div>
            )}
            <div className="result-list" ref={list} onKeyDown={moveFocus}>
              {hits?.map((hit) => (
                <Result key={hit.note} hit={hit} query={query} onOpen={() => void open(hit)} />
              ))}
            </div>
          </>
        )}
      </div>
    </>
  );
}

function Result({
  hit,
  query,
  onOpen,
}: {
  readonly hit: OrgMemHit;
  readonly query: string;
  readonly onOpen: () => void;
}) {
  const from = provider(hit.provider);
  return (
    <article className="result om-result" data-attribution={hit.attribution}>
      <button className="om-open" data-note={hit.note} onClick={onOpen}>
        <span className="result-head">
          <span className="om-chip" data-kind={hit.attribution} title={hit.reason}>
            {ATTRIBUTION[hit.attribution]}
          </span>
          {hit.provider ? (
            <span className="r-provider">
              <span className="pdot" style={{ background: from.color }} />
              <span>{from.label}</span>
            </span>
          ) : (
            <span className="r-provider">{hit.scope}</span>
          )}
          {hit.branch && <span className="om-chip">Alternate branch</span>}
          {hit.state && hit.state !== 'current' && (
            <span className="om-chip" data-kind="warn">
              {hit.state === 'superseded' ? 'Newer revision exists' : 'No longer in the live feed'}
            </span>
          )}
          <span className="om-score" title="QMD relevance score">
            {hit.score.toFixed(2)}
          </span>
        </span>
        <span className="r-title">{hit.title}</span>
        <span className="r-snippet">
          <Highlight text={hit.snippet} query={query} />
        </span>
        <span className="om-meta">
          {[
            hit.role && `${hit.role === 'user' ? 'User' : 'Assistant'}, turn ${hit.seq}`,
            hit.model,
            hit.project,
            hit.provider && originalDate(hit.timestamp ?? hit.date),
            hit.account ?? hit.device,
            hit.matches && hit.matches > 1 && `${hit.matches} matching turns`,
            hit.parts && hit.parts > 1 && `part ${hit.part} of ${hit.parts}`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
        {hit.reason && <span className="om-meta">{hit.reason}</span>}
      </button>
      <a className="om-obsidian" href={hit.obsidian}>
        Open in Obsidian
      </a>
    </article>
  );
}
