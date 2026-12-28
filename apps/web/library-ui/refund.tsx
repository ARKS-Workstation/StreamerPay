'use client';

import {
  Button,
  Checkbox,
  Dialog,
  focusFirstInvalid,
  Loader,
  ProblemText,
  TextArea,
} from '@sp/ui/components';
import { useRouter } from 'next/navigation';
import {
  useEffect,
  useId,
  useRef,
  useState,
  useTransition,
  type FormEvent,
  type ReactNode,
} from 'react';

import { REFUND_MESSAGE_MAX, REFUND_PATHS, sentBackText } from '../lib/library-paths';
import type { RefundView } from '../lib/refunds';
import styles from './library.module.css';

/** The two ways to ask that are always open (Refund Policy 7). */
type Path = 'not_working' | 'legal_rights';

const PATHS: Record<Path, { name: string; when: string; label: string; help: string }> = {
  not_working: {
    name: 'The game doesn’t work',
    when: 'It won’t start, keeps crashing, or isn’t what its page says.',
    label: 'What goes wrong?',
    help: 'What you did, what happened instead, and what computer you use.',
  },
  legal_rights: {
    name: 'Legal rights',
    when: 'You believe the law gives you a refund, whatever the reason.',
    label: 'What happened?',
    help: 'You don’t have to name a law. Your own words are enough.',
  },
};

interface Problem {
  text: string;
  /** They can sign in beside this page, and nothing here is lost. */
  signedOut: boolean;
}

async function post(path: string, body: object): Promise<RefundView | Problem> {
  try {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
    const answer = (await response.json()) as
      RefundView | { error: { code: string; message: string } };
    if (!('error' in answer)) return answer;
    const { code, message } = answer.error;
    return { text: message, signedOut: code === 'signed_out' };
  } catch {
    return {
      text: 'We got no answer. Check your connection, then try again. Nothing is ever refunded twice.',
      signedOut: false,
    };
  }
}

/** "Office PC", "Office PC and Laptop", "Office PC, Laptop and MacBook". */
const listed = (names: readonly string[]): string =>
  names.length < 2
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;

const BANKS = 'banks take 5 to 10 days';

/** What our rules or a person said, in the words of design 9.3. */
function Said({ view, game, order }: { view: RefundView; game: string; order: string }): ReactNode {
  switch (view.answer) {
    case 'refund':
      return (
        <>
          <p className="t-body">
            {view.withdrawal ? 'You can withdraw from this order.' : 'This order qualifies.'} You
            get all of the {view.amount} back on the card you paid with.
          </p>
          <p className="t-body">
            {view.keepsGame
              ? 'You keep your free copy of the game.'
              : `${game} then leaves your library and stops working on your computers.`}
          </p>
          <p className={`t-body-sm ${styles.quiet}`}>
            Order{' '}
            <span className="t-mono-sm" data-order="">
              {order}
            </span>
          </p>
        </>
      );
    case 'sync':
      return (
        <>
          <p className="t-body">
            Open the game online once{view.devices.length > 0 ? ` on ${listed(view.devices)}` : ''}{' '}
            so we can see your playtime, then try again.
          </p>
          <p className={`t-body-sm ${styles.quiet}`}>
            What you play for this doesn’t count. If we still can’t see your playtime on{' '}
            <span data-when="">{view.until}</span>, a person takes over, and there’s nothing more
            for you to do.
          </p>
        </>
      );
    case 'decline':
      return (
        <p className="t-body">
          {view.why === 'part_refunded'
            ? 'Part of this order was refunded already.'
            : `This order is past the ${view.windowDays}-day window or over ${view.maxPlay} of play.`}{' '}
          If the game doesn’t work, or you have a legal right to a refund, tell us here.
        </p>
      );
    case 'in_review':
      return (
        <p className="t-body">
          {view.path === 'no_playtime'
            ? 'We still can’t see your playtime, so a person will look at this. We’ll email you when it’s decided.'
            : view.path === 'unclear_playtime'
              ? 'We couldn’t count all of your playtime, so a person will look at this. We’ll email you when it’s decided.'
              : `Request received. We’ll email you when it’s decided, usually within ${view.days} days. You can keep playing in the meantime.`}
        </p>
      );
    case 'approved':
      return (
        <p className="t-body">
          Refund approved. The money is on its way back to your card; {BANKS}.{' '}
          {view.keepsGame
            ? 'You keep your free copy of the game.'
            : 'The game is removed from your library.'}
        </p>
      );
    case 'refunded':
      return (
        <p className="t-body">
          This order is refunded. The money is on its way back to your card, or there already;{' '}
          {BANKS}.
        </p>
      );
    case 'sent_back':
      return <p className="t-body">{sentBackText(view.emailed)}</p>;
    case 'disputed':
      return (
        <p className="t-body">
          Your bank has the money while it looks at your dispute, so we can’t refund it as well.
          Your library shows what the bank decides.
        </p>
      );
    case 'no_order':
      return (
        <p className="t-body">
          We can’t find this order on your account. Reload the page, then try again.
        </p>
      );
  }
}

/** The two paths to a person, each with when it is the right one. */
function TellUs({ onPick }: { onPick: (path: Path) => void }) {
  return (
    <ul className={styles.paths}>
      {(Object.keys(PATHS) as Path[]).map((path) => (
        <li key={path}>
          <Button onClick={() => onPick(path)}>{PATHS[path].name}</Button>
          <p className={`t-body-sm ${styles.quiet}`}>{PATHS[path].when}</p>
        </li>
      ))}
    </ul>
  );
}

/**
 * Asking for a refund (plan 6.6, design 7.2 Refund flow): what it takes stands beside the button, and
 * the dialog asks our rules, says their answer in a sentence and does what follows. The press is the
 * moment that counts, so it asks at once.
 */
export function Refund({
  order,
  game,
  line,
  canAsk,
}: {
  /** The order's ID. */
  order: string;
  /** The game's name. */
  game: string;
  /** How a refund of it stands. */
  line: string;
  canAsk: boolean;
}) {
  const router = useRouter();
  const formId = useId();
  const place = useRef<HTMLDivElement>(null);
  const said = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<RefundView | null>(null);
  const [looked, setLooked] = useState(0);
  const [telling, setTelling] = useState<Path | null>(null);
  const [missing, setMissing] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [refreshing, refresh] = useTransition();
  /** An answer to a dialog that was closed since is nobody's. */
  const turn = useRef(0);

  /** The button may be gone with what changed: then the words in its place take the keyboard. */
  const refreshed = useRef(false);
  useEffect(() => {
    if (refreshing) refreshed.current = true;
    else if (refreshed.current) {
      refreshed.current = false;
      if (document.activeElement === document.body) place.current?.focus();
    }
  }, [refreshing]);
  useEffect(() => {
    if (view) said.current?.focus();
  }, [view]);
  useEffect(() => {
    if (missing && form.current) focusFirstInvalid(form.current);
  }, [missing]);

  const send = async (path: string, body: object) => {
    const mine = turn.current;
    setBusy(true);
    setProblem(null);
    const answer = await post(path, { order, ...body });
    if (mine !== turn.current) return;
    setBusy(false);
    if ('text' in answer) {
      setProblem(answer);
      return;
    }
    setTelling(null);
    setView(answer);
  };
  const ask = () => {
    setLooked((times) => times + 1);
    return send(REFUND_PATHS.ask, {});
  };
  const change = (next: boolean) => {
    turn.current += 1;
    setOpen(next);
    setBusy(false);
    setProblem(null);
    setTelling(null);
    setMissing(false);
    if (next) {
      setView(null);
      setLooked(0);
      void ask();
    } else refresh(() => router.refresh());
  };
  const tell = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !telling) return;
    const data = new FormData(event.currentTarget);
    const message = String(data.get('message') ?? '');
    const empty = message.trim() === '';
    setMissing(empty);
    if (empty) return;
    void send(REFUND_PATHS.tell, {
      ...{ path: telling, message, details: data.get('details') === 'on' },
    });
  };

  const close = (label: string) => <Button onClick={() => change(false)}>{label}</Button>;
  const footer = telling ? (
    <>
      <Button variant="ghost" onClick={() => setTelling(null)}>
        Back
      </Button>
      <Button variant="primary" type="submit" form={formId} loading={busy}>
        Request refund
      </Button>
    </>
  ) : view?.answer === 'refund' ? (
    <>
      {close('Keep the game')}
      <Button variant="primary" loading={busy} onClick={() => void send(REFUND_PATHS.confirm, {})}>
        Refund {view.amount}
      </Button>
    </>
  ) : view?.answer === 'sync' || (!view && problem) ? (
    <>
      {close('Close')}
      <Button variant="primary" loading={busy} onClick={() => void ask()}>
        Try again
      </Button>
    </>
  ) : view ? (
    close(view.answer === 'approved' || view.answer === 'in_review' ? 'Done' : 'Close')
  ) : null;

  return (
    <div ref={place} tabIndex={-1} className={styles.refund} data-refund={canAsk ? 'open' : ''}>
      {canAsk ? (
        <Dialog
          open={open}
          onOpenChange={change}
          trigger={
            <Button variant="ghost" className={styles.ask}>
              Request refund
            </Button>
          }
          title={telling ? PATHS[telling].name : `Refund for ${game}`}
          footer={footer}
          toRead
        >
          {telling ? (
            <form ref={form} id={formId} onSubmit={tell} className={styles.flow} noValidate>
              <TextArea
                label={PATHS[telling].label}
                help={PATHS[telling].help}
                name="message"
                rows={6}
                maxLength={REFUND_MESSAGE_MAX}
                autoFocus
                onChange={() => setMissing(false)}
                {...(missing ? { error: 'Tell us what happened first.' } : {})}
              />
              <Checkbox
                name="details"
                defaultChecked
                label="Attach crash logs and system details"
                note="The logs the game sent us after a crash, and the name, system and last visit of each computer it’s on."
              />
            </form>
          ) : (
            <div ref={said} tabIndex={-1} className={styles.flow} data-refund-answer={view?.answer}>
              {view ? (
                <>
                  <Said view={view} game={game} order={order} />
                  {view.answer === 'sync' && looked > 1 && !busy ? (
                    <p className="t-body-sm">We looked again, and there’s nothing new yet.</p>
                  ) : null}
                </>
              ) : problem ? null : (
                <p className="t-body" role="status">
                  <Loader label="" /> Checking your order…
                </p>
              )}
            </div>
          )}
          {!telling && view?.answer === 'decline' ? <TellUs onPick={setTelling} /> : null}
          {!telling && view?.answer === 'sync' ? (
            <details className={styles.howTo}>
              <summary className="t-body">The game won’t open?</summary>
              <TellUs onPick={setTelling} />
            </details>
          ) : null}
          {problem ? (
            <ProblemText role="alert">
              {problem.text}{' '}
              {problem.signedOut ? (
                <>
                  <a href="/library" target="_blank" rel="noopener">
                    Sign in in a new tab
                  </a>
                  , then come back and try again.
                </>
              ) : null}
            </ProblemText>
          ) : null}
        </Dialog>
      ) : null}
      <p className={`t-body-sm ${styles.quiet}`}>{line}</p>
    </div>
  );
}
