'use client';

import type { SupportTopic } from '@sp/domain';
import {
  Banner,
  Button,
  Checkbox,
  focusFirstInvalid,
  SelectField,
  TextArea,
} from '@sp/ui/components';
import { CircleAlert, CircleCheck } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';

import layout from '../legal-ui/legal.module.css';
import { CONTACT_PATH, CONTACT_SEND_PATH } from '../lib/paths';
import type { ContactView } from '../lib/support';
import { AssistantOffer } from './assistant';
import styles from './help.module.css';
import { forget, kept } from './kept-text';

/** What to write, by what it is about. */
const ASKS: Readonly<Record<SupportTopic, { label: string; help: string }>> = {
  not_working: {
    label: 'What goes wrong?',
    help: 'What you did, what happened instead, and what computer you use.',
  },
  refunds: { label: 'Your message', help: 'Which order it’s about, and what happened.' },
  activation: {
    label: 'What goes wrong?',
    help: 'Which computer it’s about, and the exact words you see on the screen.',
  },
  other: { label: 'Your message', help: 'The more we know, the sooner we can help.' },
};

type Answer = { reference: string } | { code: string; message: string };

/** Posts the message. Asking twice sends it once, since the form has a key of its own. */
async function send(body: object): Promise<Answer> {
  try {
    const response = await fetch(CONTACT_SEND_PATH, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
    const answer = (await response.json()) as {
      reference?: string;
      error?: { code?: string; message?: string };
    };
    if (response.ok && answer.reference) return { reference: answer.reference };
    return {
      code: answer.error?.code ?? 'failed',
      message: answer.error?.message ?? 'Something broke on our side. Try again in a minute.',
    };
  } catch {
    return { code: 'offline', message: 'We couldn’t reach StreamerPay. Try again.' };
  }
}

function Problem({ children }: { children: ReactNode }) {
  return (
    <p className={`t-body-sm ${styles.problem}`} role="alert">
      <CircleAlert size={16} aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

/** What stands in the form's place once it was sent, and then takes the focus from it. */
function Sent({ reference, view }: { reference: string; view: ContactView }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const inPlace = view.sent !== reference;
  useEffect(() => {
    if (inPlace) heading.current?.focus();
  }, [inPlace]);
  return (
    <section className={styles.sent} aria-labelledby="sent-title" data-contact="sent">
      <CircleCheck size={24} aria-hidden="true" />
      <h1 id="sent-title" ref={heading} tabIndex={-1} className="t-h2">
        Sent. We’ll reply by email.
      </h1>
      <p className="t-body">
        We aim to answer within {view.answerDays} days, to {view.answerTo}. The subject has your
        reference, <span className="t-mono-sm">#{reference}</span>.
      </p>
      <p className="t-body">
        <Link href="/help" className="sp-tap">
          Back to the help pages
        </Link>
      </p>
    </section>
  );
}

/**
 * The support form (design 7.3 Contact support): what it is about, which game, the message, and
 * whether crash logs and system details go along. Nothing that was typed is ever lost to an error.
 */
export function ContactForm({ view }: { view: ContactView }) {
  // The page may be read again while somebody writes: what they send stays the same message.
  const [key] = useState(view.key);
  const [topic, setTopic] = useState<SupportTopic | ''>(view.topic ?? '');
  const [about, setAbout] = useState(view.about ?? '');
  const [text, setText] = useState(view.chat?.text ?? '');
  /** Null until they press the box themselves: it then follows the topic. */
  const [ticked, setTicked] = useState<boolean | null>(null);
  const [missing, setMissing] = useState<{ topic?: string; text?: string }>({});
  const [problem, setProblem] = useState<{ code: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(view.sent);
  const form = useRef<HTMLFormElement>(null);
  // What they typed for the assistant, if it could not take it.
  useEffect(() => {
    const frame = requestAnimationFrame(() => setText((now) => kept() || now));
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    if (Object.keys(missing).length > 0 && form.current) focusFirstInvalid(form.current);
  }, [missing]);

  if (sent) {
    return (
      <div className={layout.page}>
        <Sent reference={sent} view={view} />
      </div>
    );
  }

  const ask = ASKS[topic || 'other'];
  const game = view.games.find(({ value }) => value === about);
  const details = ticked ?? topic === 'not_working';
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const wrong = {
      ...(topic ? {} : { topic: 'Pick what it’s about.' }),
      ...(text.trim() ? {} : { text: 'Write your message first.' }),
    };
    setMissing(wrong);
    setProblem(null);
    if (Object.keys(wrong).length > 0) return;
    setBusy(true);
    const answer = await send({
      ...{ key, topic, about: about || null, text },
      ...{ details: details && game !== undefined, chat: view.chat?.id ?? null },
    });
    setBusy(false);
    if ('reference' in answer) {
      forget();
      setSent(answer.reference);
    } else setProblem(answer);
  };

  return (
    <div className={layout.page} data-contact="form">
      <header className={styles.contactHead}>
        <p className="t-body-sm">
          <Link href="/help" className="sp-tap">
            All help pages
          </Link>
        </p>
        <h1 className="t-h1">Contact support</h1>
        <p className="t-body-lg">
          A person reads what you write and answers by email. We aim to do so within{' '}
          {view.answerDays} days.
        </p>
        {view.chat ? null : (
          <AssistantOffer words="Our AI assistant can often answer right away." />
        )}
      </header>
      {view.again ? (
        <Banner
          level="warning"
          dismissible={false}
          message="That didn’t go through. Please write your message again."
        />
      ) : null}
      <form
        ref={form}
        method="post"
        action={CONTACT_SEND_PATH}
        className={styles.contactForm}
        onSubmit={(event) => void submit(event)}
        noValidate
      >
        <input type="hidden" name="key" value={key} />
        {view.chat ? <input type="hidden" name="chat" value={view.chat.id} /> : null}
        <SelectField
          label="What is it about?"
          name="topic"
          value={topic}
          options={[
            ...(topic ? [] : [{ value: '', label: 'Pick a topic' }]),
            ...view.topics.map(({ value, label }) => ({ value, label })),
          ]}
          onChange={(event) => {
            setTopic(event.target.value as SupportTopic);
            setMissing(({ topic: _, ...rest }) => rest);
          }}
          {...(missing.topic ? { error: missing.topic } : {})}
          {...(topic === 'refunds'
            ? {
                help: (
                  <>
                    To get your money back, you don’t have to write.{' '}
                    <Link href="/help/refunds#how-to-ask">Here’s how to ask for it</Link>.
                  </>
                ),
              }
            : {})}
        />
        {view.games.length > 0 ? (
          <SelectField
            label="Which game?"
            name="about"
            value={about}
            options={[
              { value: '', label: 'It’s not about one of these' },
              ...view.games.map(({ value, label }) => ({ value, label })),
            ]}
            onChange={(event) => setAbout(event.target.value)}
          />
        ) : null}
        <TextArea
          label={ask.label}
          name="text"
          value={text}
          rows={8}
          maxLength={view.maxLength}
          help={view.chat ? `${ask.help} Your chat with the assistant goes along.` : ask.help}
          onChange={(event) => {
            setText(event.target.value);
            setMissing(({ text: _, ...rest }) => rest);
          }}
          {...(missing.text ? { error: missing.text } : {})}
        />
        {game ? (
          <Checkbox
            label="Attach crash logs and system details"
            name="details"
            checked={details}
            onChange={(event) => setTicked(event.target.checked)}
            note={game.attached}
          />
        ) : null}
        <div className={styles.contactSend}>
          <Button type="submit" variant="primary" size="lg" loading={busy}>
            Send
          </Button>
          {problem ? (
            <Problem>
              {problem.message}{' '}
              {problem.code === 'signed_out' ? (
                <>
                  Your message is still here:{' '}
                  <Link href={CONTACT_PATH} target="_blank">
                    sign in in a new tab
                  </Link>
                  , then come back and press Send.
                </>
              ) : null}
            </Problem>
          ) : null}
        </div>
        <p className={`t-body-sm ${styles.where}`}>
          We answer to {view.answerTo}.{' '}
          <Link href="/privacy#s8">What we keep, and for how long</Link>
        </p>
      </form>
    </div>
  );
}
