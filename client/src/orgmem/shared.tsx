import { Fragment, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { Icons } from '../icons';
import { getProvider } from '../constants';
import { parseMarkdown, type Block, type Inline } from '../markdown';
import { queryHighlightRegex, splitHighlightedText } from '../utils';
import { useUIStore } from '../store';
import { OrgMemApiError, orgmem } from './api';

/** Status doubles as the feature check: a server without OrgMem mode answers 404. */
export const useOrgMemStatus = () =>
  useQuery({
    queryKey: ['orgmem', 'status'],
    queryFn: orgmem.status,
    retry: false,
    staleTime: 60_000,
  });

export const isSignedOut = (error: unknown): boolean =>
  error instanceof OrgMemApiError && error.status === 401;

export function OrgMemNav({ active }: { readonly active: boolean }) {
  const navigate = useNavigate();
  const setSidebarOpen = useUIStore((s) => s.setSidebarOpen);
  const { data, error } = useOrgMemStatus();
  if (!data && !isSignedOut(error)) return null;
  return (
    <button
      id="orgmemNavBtn"
      className="sb-item"
      data-active={active}
      onClick={() => {
        void navigate({ to: '/orgmem', search: {} });
        setSidebarOpen(false);
      }}
    >
      <span className="ico">{Icons.database}</span>
      <span className="label">{data?.label ?? 'OrgMem'}</span>
    </button>
  );
}

const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  chatgpt: 'openai',
  'capture-chatgpt': 'openai',
  'claude-chat': 'claude',
  'claude-desktop-chat': 'claude',
  'capture-claude': 'claude',
  claude: 'claude-code',
  'capture-grok': 'grok',
  'capture-openrouter': 'openrouter',
};

export const provider = (key: string | undefined) => {
  const known = getProvider(PROVIDER_ALIASES[key ?? ''] ?? key);
  return known.label === 'Unknown' && key ? { ...known, label: key, short: key } : known;
};

/** Original dates are shown in UTC, because the archive stores UTC. */
export const originalDate = (value: string | null | undefined): string => {
  const date = value ? new Date(value) : undefined;
  if (!date || Number.isNaN(date.getTime())) return 'undated';
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
};

const highlightQuery = (query: string): string =>
  query.replace(/(^|\s)-(?:"[^"]*"?|\S+)/g, ' ').replace(/"/g, ' ');

export function Highlight({ text, query }: { readonly text: string; readonly query: string }) {
  const words = highlightQuery(query);
  const regex = words.trim() ? queryHighlightRegex(words) : null;
  if (!regex) return <>{text}</>;
  return (
    <>
      {splitHighlightedText(text, words).map((part, i) =>
        regex.test(part) ? <mark key={i}>{part}</mark> : <Fragment key={i}>{part}</Fragment>,
      )}
    </>
  );
}

const MARKDOWN_LIMIT = 30_000;

/**
 * Archived text with structure but no behaviour: links show their address and cannot be
 * followed, images are named instead of fetched, and HTML stays visible as text.
 */
export function InertText({ text, query }: { readonly text: string; readonly query: string }) {
  if (text.length > MARKDOWN_LIMIT) {
    return (
      <div className="om-plain">
        <Highlight text={text} query={query} />
      </div>
    );
  }
  const inline = (nodes: readonly Inline[]): ReactNode =>
    nodes.map((node, i) => {
      switch (node.type) {
        case 'text': {
          const image = nodes[i + 1]?.type === 'link' && node.value.endsWith('!');
          return (
            <Highlight key={i} text={image ? node.value.slice(0, -1) : node.value} query={query} />
          );
        }
        case 'strong':
          return <strong key={i}>{inline(node.children)}</strong>;
        case 'em':
          return <em key={i}>{inline(node.children)}</em>;
        case 'code':
          return (
            <code key={i}>
              <Highlight text={node.value} query={query} />
            </code>
          );
        case 'link': {
          const before = nodes[i - 1];
          const image = before?.type === 'text' && before.value.endsWith('!');
          return (
            <span key={i} className="om-link">
              {image && 'Image not loaded: '}
              {inline(node.children)} <span className="om-url">({node.href})</span>
            </span>
          );
        }
      }
    });
  const block = (item: Block, i: number): ReactNode => {
    switch (item.type) {
      case 'heading':
        return (
          <p key={i} className="om-heading">
            {inline(item.children)}
          </p>
        );
      case 'paragraph':
        return <p key={i}>{inline(item.children)}</p>;
      case 'quote':
        return <blockquote key={i}>{inline(item.children)}</blockquote>;
      case 'code':
        return (
          <pre key={i} tabIndex={0} aria-label="Code">
            <code>
              <Highlight text={item.value} query={query} />
            </code>
          </pre>
        );
      case 'list': {
        const items = item.items.map((entry, j) => <li key={j}>{inline(entry)}</li>);
        return item.ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>;
      }
    }
  };
  return <div className="md-body">{parseMarkdown(text).map(block)}</div>;
}

export function SignIn() {
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="empty om-signin"
      onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        orgmem.signIn(token).then(
          // Reload so that every part of the app asks again with the new session.
          () => window.location.reload(),
          (cause: unknown) => {
            setBusy(false);
            setError(cause instanceof Error ? cause.message : 'Sign-in failed.');
          },
        );
      }}
    >
      <h3>Sign in to this reader</h3>
      <label htmlFor="omToken">Access token</label>
      <input
        id="omToken"
        type="password"
        autoComplete="current-password"
        value={token}
        onChange={(event) => setToken(event.target.value)}
      />
      {error && <p role="alert">{error}</p>}
      <button className="btn primary" disabled={busy || !token.trim()}>
        Sign in
      </button>
    </form>
  );
}
