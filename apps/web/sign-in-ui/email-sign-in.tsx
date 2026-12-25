'use client';

import { Button, CodeInput, TextField } from '@sp/ui/components';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';

import type { EmailSignInStart } from '../lib/email-sign-in';
import { tooManyTries } from '../lib/too-many';
import { formProblem, postForm, SEND_AGAIN, type FormFailure } from '../storefront/email-form';
import { useBotCheck } from '../storefront/use-bot-check';
import {
  ENTER_CODE_PATH,
  SEND_CODE_PATH,
  SENT_AGAIN,
  SENT_PARAM,
  SIGN_IN_ACTION,
  type EnterCodeAnswer,
  type SendCodeAnswer,
} from './email-code';
import styles from './sign-in.module.css';

const WRONG = 'That code didn’t match.';

/** The code this page asks for. */
interface SentCode {
  id: string;
  /** Where it went; unknown after a reload, which keeps the code but not the address. */
  to: string | null;
  /** It took the place of one before it. */
  another: boolean;
  /** It was used, or ran out of time or tries. */
  ended: boolean;
}

/** What is wrong with what the person typed or pressed, at the step where they did. */
interface Problem {
  at: 'email' | 'code';
  text: string;
  /** After a wrong code. */
  triesLeft?: number;
}

const words = (
  answer: { status: FormFailure } | { status: 'rate_limited'; retryAfterSeconds: number },
): string =>
  answer.status === 'rate_limited'
    ? tooManyTries(answer.retryAfterSeconds)
    : formProblem(answer.status);

/**
 * Signing in with an email address and the 6-digit code it is sent (plan 6.1 step 2, design 7.2):
 * one field at a time, in the place of each other. The code's ID is in the page's address, so that
 * a reload asks for the same code, and Back leads to the address again. Signed in, the page is
 * opened anew. Nothing here says whether an address has an account: only its owner reads the email.
 */
export function EmailSignIn({
  start,
  title,
  lead,
  help,
  steps,
  notice,
  note,
  focusTitle = false,
  children,
}: {
  start: EmailSignInStart;
  /** The heading and the words over the email field. */
  title: string;
  lead: string;
  /** Which address to give, under the field. */
  help?: string;
  /** How many steps there are in all, where these are the first two. */
  steps?: number;
  /** What went wrong before the page opened. */
  notice?: ReactNode;
  /** A sentence under the button, before the link to what we do with an address. */
  note?: string;
  /** It takes the place of something else on the page, so the focus moves to its heading. */
  focusTitle?: boolean;
  /** Other ways to sign in, under the email field. */
  children?: ReactNode;
}) {
  const { page, botCheck } = start;
  const [sent, setSent] = useState<SentCode | null>(
    start.sent && { id: start.sent.id, to: null, another: false, ended: !start.sent.live },
  );
  const [found, setProblem] = useState<Problem | null>(() => {
    if (start.problem === 'again') return { at: 'email', text: SEND_AGAIN };
    return start.problem === 'wrong' ? { at: 'code', text: WRONG } : null;
  });
  const [busy, setBusy] = useState<'send' | 'enter' | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { container, ready } = useBotCheck(botCheck, SIGN_IN_ACTION);

  const inAddress = useSearchParams().get(SENT_PARAM);
  const code = inAddress !== null && inAddress !== SENT_AGAIN ? sent : null;
  const view = code === null ? 'email' : code.ended ? 'ended' : 'code';
  const problem = found?.at === (view === 'email' ? 'email' : 'code') ? found : null;
  const shown = useRef(focusTitle && view === 'email' ? null : view);

  // What takes the place of something else takes the focus with it; the code's field does so itself.
  useEffect(() => {
    const before = shown.current;
    if (before === view) return;
    shown.current = view;
    if (view === 'email' && before !== null) field.current?.focus();
    else if (view !== 'code') heading.current?.focus();
  }, [view]);

  /** Asks for a code: for the address in `form`, or for the one an earlier code went to. */
  const send = async (form: URLSearchParams, to: string | null, refused: () => void) => {
    setBusy('send');
    setProblem(null);
    const token = await ready()?.token();
    if (token) form.set('token', token);
    const reply = token
      ? await postForm<SendCodeAnswer>(SEND_CODE_PATH, form)
      : ({ status: 'no_bot_check' } as const);
    setBusy(null);
    if (reply.status === 'sent') {
      setSent({ id: reply.id, to, another: code !== null, ended: false });
      const address = `${page}?${new URLSearchParams({ [SENT_PARAM]: reply.id })}`;
      if (code === null) window.history.pushState(null, '', address);
      else window.history.replaceState(null, '', address);
      return;
    }
    if (reply.status === 'stale') {
      setProblem({ at: 'email', text: SEND_AGAIN });
      window.history.replaceState(null, '', page);
      return;
    }
    setProblem({ at: code === null ? 'email' : 'code', text: words(reply) });
    refused();
  };

  const giveAddress = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = field.current;
    if (busy || !input) return;
    const refused = () => {
      input.focus();
      ready()?.start();
    };
    const email = input.value.trim();
    if (email === '' || !input.validity.valid) {
      setProblem({ at: 'email', text: formProblem('bad_email') });
      refused();
      return;
    }
    void send(new URLSearchParams({ page, email }), email, refused);
  };

  const askAgain = () => {
    if (busy || !code) return;
    void send(new URLSearchParams({ page, sent: code.id }), code.to, () => undefined);
  };

  const otherAddress = () => {
    if (busy) return;
    setProblem(null);
    window.history.replaceState(null, '', page);
  };

  const enter = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = event.currentTarget.elements.namedItem('code') as HTMLInputElement;
    if (busy || !code) return;
    if (!input.value || !input.validity.valid) {
      setProblem({ at: 'code', text: 'Type all six digits.' });
      input.focus();
      return;
    }
    setBusy('enter');
    setProblem(null);
    const reply = await postForm<EnterCodeAnswer>(
      ENTER_CODE_PATH,
      new URLSearchParams({ page, sent: code.id, code: input.value }),
    );
    if (reply.status === 'signed_in') {
      // A new document, with the policy that its page has for somebody who is signed in.
      window.location.replace(page);
      return;
    }
    setBusy(null);
    if (reply.status === 'ended') setSent({ ...code, ended: true });
    else if (reply.status === 'wrong') {
      setProblem({ at: 'code', text: WRONG, triesLeft: reply.triesLeft });
    } else setProblem({ at: 'code', text: words(reply) });
  };

  const weSent = `We sent ${code?.another ? 'a new code' : 'a 6-digit code'} to `;
  const mailbox = code?.to ?? 'your email';
  const works = `. It works for ${start.minutes} minutes.`;
  const says = {
    email: { heading: title, text: lead },
    code: {
      heading: 'Check your email',
      text: (
        <>
          {weSent}
          <strong>{mailbox}</strong>
          {works}
        </>
      ),
    },
    ended: { heading: 'Get a new code', text: 'That code doesn’t work any more.' },
  }[view];

  return (
    <section className={styles.signIn} aria-labelledby="sign-in-title" data-sign-in={view}>
      {steps ? (
        <p className={`t-eyebrow ${styles.quiet}`}>
          Step {view === 'email' ? 1 : 2} of {steps}
        </p>
      ) : null}
      <h1 id="sign-in-title" ref={heading} tabIndex={-1} className="t-h2">
        {says.heading}
      </h1>
      <p className={`t-body ${styles.quiet}`}>{says.text}</p>
      {view === 'email' ? (
        <>
          {notice}
          <form
            method="post"
            action={SEND_CODE_PATH}
            className={styles.form}
            onSubmit={giveAddress}
            noValidate
          >
            <input type="hidden" name="page" value={page} />
            <TextField
              ref={field}
              label="Email"
              type="email"
              name="email"
              autoComplete="email"
              maxLength={254}
              required
              defaultValue={sent?.to ?? undefined}
              help={help}
              error={problem?.text}
              onFocus={() => ready()?.start()}
              onInput={() => ready()?.start()}
            />
            <Button
              type="submit"
              variant="primary"
              size="lg"
              loading={busy === 'send'}
              disabledReason={botCheck ? undefined : 'Signing in by email isn’t open yet.'}
            >
              Send me a code
            </Button>
            <noscript>
              <p className="t-body-sm">
                Turn on JavaScript to sign in. The form needs it to tell you from a bot.
              </p>
            </noscript>
          </form>
          <p className={`t-body-sm ${styles.quiet}`}>
            {note}{' '}
            <Link href="/privacy" className={note ? undefined : styles.alone}>
              How we use your email
            </Link>
          </p>
          {children}
        </>
      ) : null}
      {view === 'code' && code ? (
        <form
          method="post"
          action={ENTER_CODE_PATH}
          className={styles.form}
          onSubmit={(event) => void enter(event)}
          noValidate
        >
          <input type="hidden" name="page" value={page} />
          <input type="hidden" name="sent" value={code.id} />
          <CodeInput
            key={code.id}
            label="Code from your email"
            error={problem?.text}
            triesLeft={problem?.triesLeft}
            // The last answer is cleared with every try, so each wrong code shakes the field.
            errorKey={problem?.triesLeft === undefined ? 0 : 1}
            autoFocus
          />
          <Button type="submit" variant="primary" size="lg" loading={busy === 'enter'}>
            Continue
          </Button>
        </form>
      ) : null}
      {view === 'ended' ? (
        <>
          {problem ? <p className={`t-body ${styles.problem}`}>{problem.text}</p> : null}
          <Button variant="primary" size="lg" loading={busy === 'send'} onClick={askAgain}>
            Send a new code
          </Button>
        </>
      ) : null}
      {view === 'email' ? null : (
        <div className={styles.other}>
          {view === 'code' ? (
            <Button variant="ghost" size="sm" loading={busy === 'send'} onClick={askAgain}>
              Send a new code
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" onClick={otherAddress}>
            Use another email
          </Button>
        </div>
      )}
      {view === 'code' ? (
        <p className={`t-body-sm ${styles.quiet}`}>
          Nothing there? Look in your spam folder, or <Link href="/contact">contact us</Link>.
        </p>
      ) : null}
      <div ref={container} className={styles.botCheck} data-bot-check="" />
      <p className="sp-visually-hidden" role="status">
        {busy ? '' : (problem?.text ?? (view === 'code' ? `${weSent}${mailbox}${works}` : ''))}
      </p>
    </section>
  );
}
