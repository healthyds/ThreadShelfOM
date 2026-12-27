import { useCallback, useEffect, useRef, useState } from 'react';
import { orgmem, type Branch, type ContinuationPlan } from './api';
import { InertText, originalDate } from './shared';

interface Props {
  readonly note: string;
  readonly provider: string;
  readonly chat: string;
  readonly total: number;
  readonly from: number | undefined;
  readonly onStart: (seq: number) => void;
  readonly onClose: () => void;
}

const PARENT_STATE: Readonly<Record<string, string>> = {
  superseded: 'The original conversation has a newer revision. This branch keeps its own parent.',
  replaced: 'The original revision is gone and a newer one exists. Saved turns are kept.',
  missing: 'The original conversation is not available. Saved turns are kept.',
};

const message = (cause: unknown): string =>
  cause instanceof Error ? cause.message : 'The continuation failed.';

export function ContinuationPanel({ note, provider, chat, total, from, onStart, onClose }: Props) {
  const [branches, setBranches] = useState<readonly Branch[]>([]);
  const [branch, setBranch] = useState<Branch>();
  const [prompt, setPrompt] = useState('');
  const [plan, setPlan] = useState<ContinuationPlan>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // One ID per message, kept across retries so that a repeated send is not a second turn.
  const request = useRef<{ readonly prompt: string; readonly id: string }>(undefined);
  const input = useRef<HTMLTextAreaElement>(null);
  const open = branch !== undefined || from !== undefined;

  const refresh = useCallback(
    () =>
      orgmem.branches(provider, chat).then(
        (data) => setBranches(data.branches),
        (cause: unknown) => setError(message(cause)),
      ),
    [provider, chat],
  );
  useEffect(() => void refresh(), [refresh]);

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      orgmem
        .preview(
          branch ? { branch: branch.branch_id, prompt } : { note, seq: from, prompt },
          abort.signal,
        )
        .then(
          (next) => {
            setPlan(next);
            setError('');
          },
          (cause: unknown) => {
            if (abort.signal.aborted) return;
            setPlan(undefined);
            setError(message(cause));
          },
        );
    }, 300);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [open, branch, note, from, prompt]);

  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);

  const submit = async (text: string, id?: string, target = branch) => {
    if (id) request.current = { prompt: text, id };
    else if (request.current?.prompt !== text) {
      request.current = { prompt: text, id: crypto.randomUUID() };
    }
    setBusy(true);
    setError('');
    try {
      const next = await orgmem.send({
        ...(target
          ? { branch: target.branch_id, after: target.turns.length }
          : { note, seq: from }),
        prompt: text,
        requestId: request.current!.id,
      });
      request.current = undefined;
      setBranch(next);
      setPrompt('');
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
      await refresh();
    }
  };

  const sent = plan?.turns.filter((turn) => !turn.omitted) ?? [];
  const left = plan?.turns.filter((turn) => turn.omitted) ?? [];
  const saved = branches.filter((item) => item.branch_id !== branch?.branch_id);

  return (
    <section className="om-continue" aria-label="Local continuation">
      <h2>Continue locally</h2>
      <p className="om-meta">
        A continuation is saved as a separate branch. The archived conversation is never changed.
      </p>
      {saved.map((item) => (
        <SavedBranch
          key={item.branch_id}
          branch={item}
          busy={busy}
          onOpen={() => {
            setBranch(item);
            setPrompt('');
          }}
          onRetry={() => {
            setBranch(item);
            void submit(item.unfinished!.prompt.text, item.unfinished!.prompt.turn_id, item);
          }}
        />
      ))}
      {!open ? (
        <button className="btn" onClick={() => onStart(total)}>
          Continue from the last turn
        </button>
      ) : (
        <div className="om-composer">
          <h3>{branch ? 'Saved continuation' : `New continuation after turn ${from}`}</h3>
          {branch && <BranchTurns branch={branch} />}
          {plan && (
            <>
              <p id="omDestination">
                Goes to <strong>{plan.destination.model}</strong> (
                {plan.destination.provider === 'stub'
                  ? 'a stub, no model is called'
                  : `${plan.destination.provider} on this computer`}
                ). Nothing leaves this computer.
              </p>
              <details id="omContext">
                <summary>
                  {sent.length} of {plan.turns.length} turns included
                  {left.some((t) => t.omitted === 'context') && ', older turns do not fit'} · about{' '}
                  {plan.tokens.used.toLocaleString()} of {plan.tokens.budget.toLocaleString()}{' '}
                  tokens
                </summary>
                <ol>
                  {plan.turns.map((turn) => (
                    <li key={`${turn.origin}-${turn.seq}`} data-omitted={turn.omitted}>
                      {turn.origin === 'archive' ? `#${turn.seq}` : `new ${turn.seq}`} {turn.role}:{' '}
                      {turn.excerpt}
                      {turn.omitted === 'context' && ' (left out, does not fit)'}
                      {turn.omitted === 'kind' && ' (left out, not dialogue)'}
                    </li>
                  ))}
                </ol>
              </details>
              {!plan.fits && <p role="alert">This message is too long for the model context.</p>}
            </>
          )}
          <label htmlFor="omPrompt">Your message</label>
          <textarea
            id="omPrompt"
            ref={input}
            rows={4}
            maxLength={32_000}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') event.preventDefault();
            }}
          />
          <div className="om-actions">
            <button
              className="btn primary"
              disabled={busy || !prompt.trim() || !plan?.fits}
              onClick={() => void submit(prompt.trim())}
            >
              {busy ? 'Waiting for the reply…' : 'Send'}
            </button>
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                setBranch(undefined);
                setPlan(undefined);
                setError('');
                onClose();
              }}
            >
              Close
            </button>
          </div>
        </div>
      )}
      {error && (
        <div className="banner err" role="alert">
          {error}
        </div>
      )}
    </section>
  );
}

function BranchTurns({ branch }: { readonly branch: Branch }) {
  return (
    <>
      {branch.turns.map((turn) => (
        <div key={`${turn.turn_id}-${turn.role}`} className="om-new-turn" data-role={turn.role}>
          <p className="om-meta">
            {turn.role === 'user' ? 'User' : `Assistant · ${turn.model}`} ·{' '}
            {originalDate(turn.timestamp)}
          </p>
          <InertText text={turn.text} query="" />
        </div>
      ))}
      {branch.unfinished && (
        <div className="om-new-turn" data-role="user" data-unfinished="true">
          <p className="om-meta">Unfinished, no reply was saved</p>
          <InertText text={branch.unfinished.prompt.text} query="" />
        </div>
      )}
    </>
  );
}

function SavedBranch({
  branch,
  busy,
  onOpen,
  onRetry,
}: {
  readonly branch: Branch;
  readonly busy: boolean;
  readonly onOpen: () => void;
  readonly onRetry: () => void;
}) {
  const problem = PARENT_STATE[branch.parent_state ?? ''];
  return (
    <details className="om-branch">
      <summary>
        After turn {branch.parent.through_seq}, saved {originalDate(branch.created_at)},{' '}
        {branch.turns.length} new turns
        {branch.unfinished && ', unfinished'}
      </summary>
      {problem && <p className="om-meta">{problem}</p>}
      <BranchTurns branch={branch} />
      <div className="om-actions">
        <button className="btn sm" disabled={busy} onClick={onOpen}>
          Continue this branch
        </button>
        {branch.unfinished && (
          <button className="btn sm" disabled={busy} onClick={onRetry}>
            Retry unfinished turn
          </button>
        )}
      </div>
    </details>
  );
}
