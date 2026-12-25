'use client';

import { Button, Icon, TextField } from '@sp/ui/components';
import { MailCheck } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';

import type { BotCheckWidget } from '../lib/bot-check';
import { formProblem, postForm, SEND_AGAIN } from './email-form';
import styles from './game-page.module.css';
import {
  NOTIFY_ACTION,
  NOTIFY_CONSENT_VERSION,
  NOTIFY_FIELD_ID,
  notifyConsent,
  type NotifyAnswer,
} from './notify-me';
import { useBotCheck } from './use-bot-check';

type Reply = NotifyAnswer | { status: 'offline' | 'unavailable' | 'no_bot_check' };

/** Every way a sign-up does not go through: what happened, and what to do (design 9.3). */
function problemOf(answer: Exclude<Reply, { status: 'sent' }>): string {
  switch (answer.status) {
    case 'rate_limited':
      return answer.retryAfterSeconds <= 90
        ? 'Too many tries. Wait a minute, then try again.'
        : 'Too many sign-ups from this network today. Try again tomorrow.';
    case 'stale':
      return 'This page is out of date. Reload it to see what’s new.';
    default:
      return formProblem(answer.status);
  }
}

/**
 * The notify-me form (plan 9.5, design 7.2), in the place of Buy until the game launches. The bot
 * check loads once somebody starts to fill it in, not with the page. What it says after a send is
 * the same whoever's address it was: whether that is on the list already, only its owner reads,
 * in the email.
 */
export function NotifyForm({
  slug,
  title,
  action,
  privacy,
  botCheck,
  again,
  linkHours,
}: {
  slug: string;
  title: string;
  /** Where it is posted, and where it says what happens to the address. */
  action: string;
  privacy: string;
  /** What the bot check needs; null while there are no keys for it. */
  botCheck: BotCheckWidget | null;
  /** The browser sent it by itself, before this script could, so it has to be sent again. */
  again: boolean;
  /** How long the emailed link works. */
  linkHours: number;
}) {
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [problem, setProblem] = useState(again ? SEND_AGAIN : undefined);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const message = useRef<HTMLParagraphElement>(null);
  const { container, ready } = useBotCheck(botCheck, NOTIFY_ACTION);
  const shown = useRef(sentTo);

  // Whichever has taken the other's place takes the focus, so the keyboard never loses its own.
  useEffect(() => {
    if (shown.current === sentTo) return;
    shown.current = sentTo;
    (sentTo === null ? field : message).current?.focus();
  }, [sentTo]);

  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = field.current;
    if (busy || !input) return;
    const refuse = (words: string) => {
      setProblem(words);
      input.focus();
      ready()?.start();
    };
    const email = input.value.trim();
    if (email === '' || !input.validity.valid) return refuse(formProblem('bad_email'));
    const form = new URLSearchParams({
      game: slug,
      email,
      consent: String(NOTIFY_CONSENT_VERSION),
    });
    setBusy(true);
    const token = await ready()?.token();
    if (token) form.set('token', token);
    const reply: Reply = token
      ? await postForm<NotifyAnswer>(action, form)
      : { status: 'no_bot_check' };
    setBusy(false);
    if (reply.status !== 'sent') return refuse(problemOf(reply));
    setProblem(undefined);
    setSentTo(email);
  };

  return (
    <div className={styles.notify} data-notify={sentTo === null ? 'form' : 'sent'}>
      {sentTo === null ? (
        <form
          method="post"
          action={action}
          aria-label="Notify me at launch"
          className={styles.notifyForm}
          onSubmit={(event) => void send(event)}
          noValidate
        >
          <input type="hidden" name="game" value={slug} />
          <input type="hidden" name="consent" value={NOTIFY_CONSENT_VERSION} />
          <TextField
            ref={field}
            id={NOTIFY_FIELD_ID}
            label="Email"
            type="email"
            name="email"
            autoComplete="email"
            maxLength={254}
            required
            error={problem}
            onFocus={() => ready()?.start()}
            onInput={() => ready()?.start()}
          />
          <Button
            type="submit"
            variant="primary"
            size="lg"
            loading={busy}
            disabledReason={botCheck ? undefined : 'Sign-ups aren’t open yet.'}
          >
            Notify me at launch
          </Button>
          <p className={`t-body-sm ${styles.consent}`}>
            {notifyConsent(title)} <a href={privacy}>Privacy policy</a>
          </p>
          <noscript>
            <p className="t-body-sm">
              Turn on JavaScript to sign up. The form needs it to tell you from a bot.
            </p>
          </noscript>
        </form>
      ) : (
        <div className={styles.notifySent}>
          <Icon icon={MailCheck} size={24} className={`sp-check-in ${styles.notifySentIcon}`} />
          <p id={NOTIFY_FIELD_ID} ref={message} tabIndex={-1} className="t-h4">
            Check your inbox to confirm.
          </p>
          <p className={`t-body-sm ${styles.notifySentTo}`}>
            We sent a link to <strong>{sentTo}</strong>. It works for {linkHours} hours.
          </p>
          <Button variant="ghost" size="sm" onClick={() => setSentTo(null)}>
            Use another address
          </Button>
        </div>
      )}
      <div ref={container} data-bot-check="" />
      <p className="sp-visually-hidden" role="status">
        {busy ? '' : problem}
      </p>
    </div>
  );
}
