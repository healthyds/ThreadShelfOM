import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useRouter, useSearch } from '@tanstack/react-router';
import { Icons } from '../icons';
import { SidebarToggle } from '../components/SidebarToggle';
import { useUIStore } from '../store';
import { toast } from '../toast';
import { copyText, downloadFile, slugify } from '../utils';
import { orgmem, type ConversationView, type NoteView, type OrgMemMessage } from './api';
import { ContinuationPanel } from './ContinuationPanel';
import { Highlight, InertText, SignIn, isSignedOut, originalDate, provider } from './shared';

export interface OrgMemReadParams {
  note: string;
  q?: string;
  scope?: string;
  seq?: number;
}

const WINDOW = 40;
const KIND_LABELS: Readonly<Record<string, string>> = {
  command: 'command',
  commentary: 'progress',
  document: 'document',
  interruption: 'interrupted',
  placeholder: 'placeholder',
  continuation: 'automatic continuation',
};

const copy = (text: string, what: string) =>
  void copyText(text).then((ok) =>
    ok ? toast.success(`${what} copied.`) : toast.error('Clipboard unavailable.'),
  );

export function OrgMemReadPage() {
  const params = useSearch({ from: '/orgmem/read' });
  const router = useRouter();
  const navigate = useNavigate();
  const setSidebarOpen = useUIStore((s) => s.setSidebarOpen);
  const [view, setView] = useState<ConversationView | NoteView>();
  const [error, setError] = useState<unknown>();

  useEffect(() => {
    const abort = new AbortController();
    orgmem
      .read({ note: params.note, query: params.q, around: params.seq, size: WINDOW }, abort.signal)
      .then(
        (next) => {
          setError(undefined);
          setView(next);
        },
        (cause: unknown) => {
          if (!abort.signal.aborted) setError(cause);
        },
      );
    return () => abort.abort();
  }, [params.note, params.q, params.seq]);

  const back = useCallback(() => {
    if (router.history.canGoBack()) router.history.back();
    else {
      void navigate({
        to: '/orgmem',
        search: { q: params.q, scope: params.scope, sel: params.note },
      });
    }
  }, [router, navigate, params.q, params.scope, params.note]);

  const open = (note: string, seq?: number | null) =>
    void navigate({
      to: '/orgmem/read',
      search: { note, q: params.q, scope: params.scope, seq: seq ?? undefined },
    });

  const shown = view?.note === params.note ? view : undefined;
  return (
    <div className="thread om-thread">
      <div className="thread-bar">
        <SidebarToggle onMenu={() => setSidebarOpen(true)} />
        <button id="orgmemBack" className="thread-back" onClick={back}>
          {Icons.arrowLeft}
          <span>Results</span>
        </button>
        <span className="title-preview" title={shown?.title}>
          {shown?.title ?? (error ? '' : 'Loading…')}
        </span>
        <kbd>Esc</kbd>
      </div>
      {isSignedOut(error) ? (
        <SignIn />
      ) : error ? (
        <div className="banner err" role="alert">
          {error instanceof Error ? error.message : 'Cannot open this item.'}
        </div>
      ) : shown?.kind === 'conversation' ? (
        <Conversation
          key={`${shown.note}:${shown.focus}`}
          view={shown}
          query={params.q ?? ''}
          onBack={back}
          onOpen={open}
        />
      ) : shown ? (
        <Note view={shown} query={params.q ?? ''} onBack={back} onOpen={open} />
      ) : null}
    </div>
  );
}

const useEscape = (onBack: () => void) =>
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const { cmdkOpen, newCollOpen } = useUIStore.getState();
      if (event.key === 'Escape' && !event.defaultPrevented && !cmdkOpen && !newCollOpen) onBack();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onBack]);

interface ViewProps<T> {
  readonly view: T;
  readonly query: string;
  readonly onBack: () => void;
  readonly onOpen: (note: string, seq?: number | null) => void;
}

function Conversation({ view, query, onBack, onOpen }: ViewProps<ConversationView>) {
  const [messages, setMessages] = useState<readonly OrgMemMessage[]>(view.window);
  const [target, setTarget] = useState(view.focus);
  const [continueFrom, setContinueFrom] = useState<number>();
  const body = useRef<HTMLDivElement>(null);
  const first = messages[0]?.seq ?? 1;
  const last = messages[messages.length - 1]?.seq ?? 0;
  const matchAt = view.matches.indexOf(target);
  const from = provider(view.provider);
  useEscape(onBack);

  useEffect(() => {
    const turn = body.current?.querySelector<HTMLElement>(`[data-seq="${target}"]`);
    turn?.scrollIntoView({ block: 'start' });
    turn?.focus({ preventScroll: true });
  }, [target]);

  const load = async (start: number, size: number, place: 'before' | 'after' | 'replace') => {
    try {
      const next = await orgmem.read({ note: view.note, from: start, size });
      if (next.kind !== 'conversation') return;
      setMessages((now) =>
        place === 'before'
          ? [...next.window, ...now]
          : place === 'after'
            ? [...now, ...next.window]
            : next.window,
      );
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : 'Cannot load more turns.');
    }
  };

  const goTo = useCallback(
    async (seq: number) => {
      if (seq < 1 || seq > view.total) return;
      if (seq < first || seq > last) {
        await load(Math.max(1, seq - Math.floor(WINDOW / 3)), WINDOW, 'replace');
      }
      setTarget(seq);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `load` only uses stable values
    [first, last, view.total],
  );

  // The match before or after the current turn, so stepping works from anywhere.
  const step = useCallback(
    (direction: 1 | -1) => {
      const next =
        direction > 0
          ? view.matches.find((seq) => seq > target)
          : view.matches.filter((seq) => seq < target).pop();
      if (next) void goTo(next);
    },
    [view.matches, target, goTo],
  );

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const element = event.target as HTMLElement;
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        element.closest('input, textarea, select')
      )
        return;
      const action: (() => void) | undefined = {
        n: () => step(1),
        p: () => step(-1),
        j: () => void goTo(target + 1),
        k: () => void goTo(target - 1),
        c: () => {
          const message = messages.find((m) => m.seq === target);
          if (message) copy(message.text, 'Turn');
        },
      }[event.key];
      if (!action) return;
      event.preventDefault();
      action();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [step, goTo, target, messages]);

  const exportAs = async (format: 'md' | 'json') => {
    try {
      const data = await orgmem.export(view.note);
      const name = `${slugify(data.title)}-${data.revision.slice(0, 8)}.${format}`;
      if (format === 'json') {
        downloadFile(name, JSON.stringify(data, null, 2), 'application/json;charset=utf-8');
      } else {
        const facts = [
          from.label,
          view.account ?? view.device,
          view.project,
          originalDate(view.date),
        ];
        downloadFile(
          name,
          [
            `# ${data.title}`,
            facts.filter(Boolean).join(' · '),
            `Source ${data.chat}${data.branch ? `, branch ${data.branch}` : ''}, revision ${data.revision}`,
            ...data.messages.map(
              (m) =>
                `## ${m.role === 'user' ? 'User' : 'Assistant'}${m.model ? ` · ${m.model}` : ''} · ${originalDate(m.timestamp)}\n\n${m.text}`,
            ),
          ].join('\n\n') + '\n',
        );
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : 'Export failed.');
    }
  };

  return (
    <div className="thread-inner" ref={body}>
      <header className="om-head">
        <h1>{view.title}</h1>
        <p className="om-meta">
          <span className="pdot" style={{ background: from.color }} />{' '}
          {[
            from.label,
            view.account ?? view.device,
            view.project,
            originalDate(view.date),
            `${view.total} turns`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
        {view.state !== 'current' && (
          <div className="banner warn">
            {view.state === 'superseded'
              ? 'This is the snapshot revision. The conversation has a newer revision in the archive.'
              : 'This conversation is no longer in the live feed. The snapshot revision is shown.'}
          </div>
        )}
        {(view.branch || view.siblings.length > 0) && (
          <p className="om-meta">
            {view.branch ? 'Alternate branch.' : 'This conversation has other branches.'}{' '}
            {view.siblings.map((s) => (
              <button key={s.note} className="btn sm" onClick={() => onOpen(s.note)}>
                {s.branch ? 'Open alternate branch' : 'Open main branch'}
              </button>
            ))}
          </p>
        )}
        {view.related.length > 0 && (
          <div className="om-related" aria-label="Related material">
            {view.related.map((item) => (
              <button
                key={item.note}
                className="btn sm"
                disabled={!item.available}
                onClick={() => onOpen(item.note)}
              >
                {item.title}
                {item.available ? '' : ' (unavailable)'}
              </button>
            ))}
          </div>
        )}
      </header>
      <div className="om-nav" role="toolbar" aria-label="Conversation">
        <div className="om-actions">
          <button
            className="btn sm"
            disabled={!view.matches.some((seq) => seq < target)}
            onClick={() => step(-1)}
          >
            Previous match <kbd>p</kbd>
          </button>
          <button
            className="btn sm"
            disabled={!view.matches.some((seq) => seq > target)}
            onClick={() => step(1)}
          >
            Next match <kbd>n</kbd>
          </button>
          <button className="btn sm" disabled={target <= 1} onClick={() => void goTo(target - 1)}>
            Previous turn <kbd>k</kbd>
          </button>
          <button
            className="btn sm"
            disabled={target >= view.total}
            onClick={() => void goTo(target + 1)}
          >
            Next turn <kbd>j</kbd>
          </button>
          <span className="om-meta" aria-live="polite">
            Turn {target} of {view.total}
            {view.matches.length > 0 &&
              ` · ${matchAt >= 0 ? `match ${matchAt + 1} of ` : ''}${view.matches.length} matching`}
          </span>
          <a className="btn sm" href={view.obsidian}>
            Open in Obsidian
          </a>
          <button className="btn sm" onClick={() => void exportAs('md')}>
            Export .md
          </button>
          <button className="btn sm" onClick={() => void exportAs('json')}>
            Export .json
          </button>
        </div>
      </div>

      <div className="thread-body">
        {first > 1 && (
          <button
            className="btn"
            onClick={() => {
              const start = Math.max(1, first - WINDOW);
              void load(start, first - start, 'before');
            }}
          >
            Load earlier turns
          </button>
        )}
        {messages.map((message) => (
          <Turn
            key={message.seq}
            message={message}
            query={query}
            matched={view.matches.includes(message.seq)}
            current={message.seq === target}
            onContinue={() => setContinueFrom(message.seq)}
          />
        ))}
        {last < view.total && (
          <button className="btn" onClick={() => void load(last + 1, WINDOW, 'after')}>
            Load later turns
          </button>
        )}
      </div>
      <ContinuationPanel
        note={view.note}
        provider={view.provider}
        chat={view.chat}
        total={view.total}
        from={continueFrom}
        onClose={() => setContinueFrom(undefined)}
        onStart={setContinueFrom}
      />
    </div>
  );
}

function Turn({
  message,
  query,
  matched,
  current,
  onContinue,
}: {
  readonly message: OrgMemMessage;
  readonly query: string;
  readonly matched: boolean;
  readonly current: boolean;
  readonly onContinue: () => void;
}) {
  const user = message.role === 'user';
  const label = user ? 'User' : message.role === 'assistant' ? 'Assistant' : 'System';
  return (
    <section
      className="turn"
      tabIndex={-1}
      data-seq={message.seq}
      data-role={user ? 'user' : 'ai'}
      data-matched={matched}
      data-current={current}
      aria-label={`${label}, turn ${message.seq}`}
    >
      <div className="turn-avatar" aria-hidden="true">
        {label[0]}
      </div>
      <div className="turn-content">
        <div className="turn-head">
          <span className="role-tag">{label}</span>
          <span className="turn-idx">#{message.seq}</span>
          {KIND_LABELS[message.kind] && (
            <span className="om-chip">{KIND_LABELS[message.kind]}</span>
          )}
          {message.model && <span className="turn-model">{message.model}</span>}
          <time className="turn-date" dateTime={message.timestamp ?? undefined}>
            {originalDate(message.timestamp)}
          </time>
          {matched && <span className="match-pill">match</span>}
          <button className="copy-turn" onClick={() => copy(message.text, 'Turn')}>
            copy
          </button>
          <button className="copy-turn" onClick={onContinue}>
            continue from here
          </button>
        </div>
        <div className="turn-body">
          <InertText text={message.text} query={query} />
        </div>
        {message.clipped && (
          <p className="om-meta">
            Showing the first {message.text.length.toLocaleString()} of{' '}
            {message.clipped.toLocaleString()} characters. Export the conversation for the rest.
          </p>
        )}
      </div>
    </section>
  );
}

function Note({ view, query, onBack, onOpen }: ViewProps<NoteView>) {
  useEscape(onBack);
  const mark = useRef<HTMLDivElement>(null);
  useEffect(() => {
    mark.current?.querySelector('mark')?.scrollIntoView({ block: 'center' });
  }, [view]);
  return (
    <div className="thread-inner">
      <header className="om-head">
        <h1>{view.title}</h1>
        <p className="om-meta">
          {view.scope}
          {view.original ? ` · stored as ${view.original}` : ''}
        </p>
        {view.reason && <div className="banner warn">{view.reason}</div>}
        <div className="om-actions">
          <a className="btn sm" href={view.obsidian}>
            Open in Obsidian
          </a>
          <button className="btn sm" onClick={() => copy(view.text, 'Text')}>
            Copy text
          </button>
          {view.linkedFrom.map((item) => (
            <button key={item.note} className="btn sm" onClick={() => onOpen(item.note, item.seq)}>
              {item.seq ? `Used in turn ${item.seq} of ` : 'Linked from '}
              {item.title}
            </button>
          ))}
        </div>
      </header>
      <div className="om-note" ref={mark}>
        <Highlight text={view.text} query={query} />
        {view.clipped && (
          <p className="om-meta">
            Showing the first {view.text.length.toLocaleString()} of {view.clipped.toLocaleString()}{' '}
            characters. Open it in Obsidian for the rest.
          </p>
        )}
      </div>
    </div>
  );
}
