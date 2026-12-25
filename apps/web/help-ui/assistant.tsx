'use client';

import { Button, ButtonLink, Dialog, Loader, TextArea } from '@sp/ui/components';
import { CircleAlert } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';

import type { AssistantAnswerView, AssistantView } from '../lib/assistant';
import { ASK_PARAM, ASK_PATH, ASK_SEND_PATH, CONTACT_PATH } from '../lib/paths';
import styles from './assistant.module.css';
import { forget, keep, kept } from './kept-text';

/**
 * The AI assistant over the help pages (plan 14.1, design 7.3): a side sheet with the conversation
 * and a field. Whatever goes wrong, what was typed stays, and the way on is the support form.
 */

type Reply =
  | { status: 'answered'; view: AssistantView }
  /** Nobody is signed in any more. */
  | { status: 'signed_out' }
  /** It can be sent again. */
  | { status: 'again'; words: string }
  /** The assistant is not there, or this conversation is over: a person answers. */
  | { status: 'closed' };

const LOST = 'We couldn’t reach StreamerPay. Try again.';
/** A little more than an answer may take. */
const PATIENCE_MS = 70_000;
/** A question whose answer was lost on the way is asked for again this often, this far apart. */
const AGAIN = { times: 20, ms: 3_000 };

/** Sends a question. The same key again is the same question. */
async function ask(body: { key: string; thread: string | null; question: string }): Promise<Reply> {
  for (let time = 0; time < AGAIN.times; time += 1) {
    let response: Response;
    try {
      response = await fetch(ASK_SEND_PATH, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'same-origin',
        signal: AbortSignal.timeout(PATIENCE_MS),
      });
      if (response.ok) {
        const view = (await response.json()) as AssistantView;
        const last = view.turns.at(-1);
        if (last && (last.answer || last.person)) return { status: 'answered', view };
        await new Promise((resolve) => setTimeout(resolve, AGAIN.ms));
        continue;
      }
    } catch {
      return { status: 'again', words: LOST };
    }
    if (response.status === 401) return { status: 'signed_out' };
    if (response.status === 422 || response.status === 429) {
      const said = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
      return { status: 'again', words: said.error?.message ?? LOST };
    }
    return { status: 'closed' };
  }
  return { status: 'closed' };
}

const Assistant = createContext<((question?: string) => void) | null>(null);

/**
 * Holds the conversation while somebody goes from one help page to the next, and shows it over
 * them. `answers` is false while there is no assistant: then nothing offers it.
 */
export function AssistantProvider({
  answers,
  questionMax,
  children,
}: {
  answers: boolean;
  questionMax: number;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const show = useCallback((question?: string) => {
    const words = question ?? kept();
    if (words) setText(words);
    setOpen(true);
  }, []);
  // Back from signing in: the question is still there, and the address no longer asks for it.
  const asked = useSearchParams().has(ASK_PARAM);
  const router = useRouter();
  useEffect(() => {
    if (!asked || !answers) return;
    const frame = requestAnimationFrame(() => {
      show();
      router.replace(window.location.pathname, { scroll: false });
    });
    return () => cancelAnimationFrame(frame);
  }, [asked, answers, router, show]);
  return (
    <Assistant.Provider value={answers ? show : null}>
      {children}
      {answers ? (
        <Sheet
          open={open}
          onOpenChange={setOpen}
          text={text}
          onType={setText}
          questionMax={questionMax}
        />
      ) : null}
    </Assistant.Provider>
  );
}

/** The offer to ask it, with its button; nothing while there is no assistant. */
export function AssistantOffer({ words, question }: { words: string; question?: string }) {
  if (!useContext(Assistant)) return null;
  return (
    <div className={styles.offer}>
      <p className="t-body">{words}</p>
      <AskAssistant {...(question ? { question } : {})}>Ask the assistant</AskAssistant>
    </div>
  );
}

/** Opens the assistant. Before its script has loaded it opens the support form, as without one. */
function AskAssistant({ question, children }: { question?: string; children: ReactNode }) {
  const show = useContext(Assistant);
  if (!show) return null;
  return (
    <form
      action={CONTACT_PATH}
      onSubmit={(event) => {
        event.preventDefault();
        show(question);
      }}
    >
      <Button type="submit">{children}</Button>
    </form>
  );
}

function Sheet({
  open,
  onOpenChange,
  text,
  onType,
  questionMax,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  text: string;
  onType: (text: string) => void;
  questionMax: number;
}) {
  const [view, setView] = useState<AssistantView | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [problem, setProblem] = useState<Exclude<Reply['status'], 'answered'> | null>(null);
  const [words, setWords] = useState('');
  /** Of the question in the field: pressed again after an error, it is still the same one. */
  const key = useRef<{ of: string; id: string }>(null);
  const field = useRef<HTMLFormElement>(null);
  const turns = view?.turns ?? [];

  const send = async (question: string) => {
    if (key.current?.of !== question) key.current = { of: question, id: crypto.randomUUID() };
    setAsking(question);
    setProblem(null);
    onType('');
    const reply = await ask({
      ...{ key: key.current.id, thread: view?.thread ?? null, question },
    });
    setAsking(null);
    if (reply.status === 'answered') {
      key.current = null;
      forget();
      setView(reply.view);
      return;
    }
    // It goes back where it was typed, and along to where the page sends them.
    onType(question);
    keep(question);
    setProblem(reply.status);
    setWords(reply.status === 'again' ? reply.words : '');
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const question = text.trim();
    if (asking !== null) return;
    if (question) void send(question);
    else field.current?.querySelector('textarea')?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    field.current?.requestSubmit();
  };

  // The newest question at the top, with its answer under it.
  const log = useRef<HTMLDivElement>(null);
  const many = turns.length + (asking === null ? 0 : 1);
  useEffect(() => {
    const box = log.current;
    const last = box?.lastElementChild;
    if (box && last instanceof HTMLElement) box.scrollTop = last.offsetTop - box.offsetTop;
  }, [many, open, asking]);

  const close = () => onOpenChange(false);
  return (
    <Dialog
      side
      open={open}
      onOpenChange={onOpenChange}
      title="Ask the assistant"
      description={
        <>
          An AI answers, from our help pages and your orders. It can be wrong, and it can’t change
          anything. <a href={view?.form ?? CONTACT_PATH}>Write to a person</a>
        </>
      }
    >
      <div className={styles.chat} data-assistant="">
        <div ref={log} role="log" aria-label="Conversation" tabIndex={0} className={styles.log}>
          {turns.map((turn, at) => (
            <Turn key={at} question={turn.question}>
              {turn.answer ? <Answer answer={turn.answer} onLeave={close} /> : null}
              {turn.person ? (
                <Person words={turn.person} form={view?.form ?? CONTACT_PATH} />
              ) : null}
            </Turn>
          ))}
          {asking === null ? null : (
            <Turn question={asking}>
              <Loader label="The assistant is looking for an answer" />
            </Turn>
          )}
          {turns.length === 0 && asking === null ? (
            <p className={`t-body-sm ${styles.start}`}>
              For example: “How do I get a refund?” or “My code doesn’t work.” Leave out names,
              addresses and card numbers.
            </p>
          ) : null}
        </div>
        <form ref={field} onSubmit={submit} className={styles.ask} noValidate>
          {problem === 'signed_out' ? (
            <div className={styles.note} role="alert">
              <p className="t-body-sm">
                Sign in first. The assistant can then look up your orders. Your question stays here.
              </p>
              <ButtonLink href={ASK_PATH} size="sm">
                Sign in
              </ButtonLink>
            </div>
          ) : null}
          {problem === 'closed' ? (
            <div className={styles.note} role="alert">
              <p className="t-body-sm">The assistant can’t answer right now. A person can.</p>
              <ButtonLink href={view?.form ?? CONTACT_PATH} size="sm">
                Write to a person
              </ButtonLink>
            </div>
          ) : null}
          <TextArea
            label="Your question"
            name="question"
            rows={2}
            autoFocus
            autoComplete="off"
            enterKeyHint="send"
            maxLength={questionMax}
            value={text}
            onChange={(event) => onType(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className={styles.send}>
            <Button type="submit" variant="primary" loading={asking !== null}>
              Send
            </Button>
            {problem === 'again' ? (
              <p className={`t-body-sm ${styles.problem}`} role="alert">
                <CircleAlert size={16} aria-hidden="true" />
                <span>{words}</span>
              </p>
            ) : null}
          </div>
        </form>
      </div>
    </Dialog>
  );
}

function Turn({ question, children }: { question: string; children: ReactNode }) {
  return (
    <div className={styles.turn} data-turn="">
      <p className={`t-body ${styles.asked}`}>
        <span className="sp-visually-hidden">You asked: </span>
        {question}
      </p>
      <div className={styles.answered}>{children}</div>
    </div>
  );
}

/** An answer, where on the help pages it is from, and where to do it. */
function Answer({ answer, onLeave }: { answer: AssistantAnswerView; onLeave: () => void }) {
  const { text, sources, flow } = answer;
  return (
    <>
      <p className={`t-body ${styles.text}`}>
        <span className="sp-visually-hidden">The assistant: </span>
        {text}
      </p>
      {flow ? (
        <ButtonLink href={flow.href} size="sm">
          {flow.label}
        </ButtonLink>
      ) : null}
      {sources.length > 0 ? (
        <div className={`t-body-sm ${styles.sources}`}>
          <p>From our help pages</p>
          <ul>
            {sources.map(({ page, title, href }) => (
              <li key={href}>
                <Link href={href} className="sp-tap" onClick={onLeave}>
                  {page}: {title}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

/** Where the assistant stops: the form has the conversation in it. */
function Person({ words, form }: { words: string; form: string }) {
  return (
    <>
      <p className={`t-body ${styles.text}`}>{words}</p>
      <ButtonLink href={form} size="sm">
        Write to a person
      </ButtonLink>
    </>
  );
}
