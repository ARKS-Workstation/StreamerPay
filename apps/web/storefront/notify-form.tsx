'use client';

import { Button, Icon, TextField } from '@sp/ui/components';
import { MailCheck } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';

import type { BotCheckWidget } from '../lib/bot-check';
import styles from './game-page.module.css';
import {
  NOTIFY_ACTION,
  NOTIFY_CONSENT_VERSION,
  NOTIFY_FIELD_ID,
  notifyConsent,
  type NotifyAnswer,
} from './notify-me';
import { createBotCheck, type BotCheck } from './turnstile';

const NOT_AN_ADDRESS = 'That doesn’t look like an email address. Check it and try again.';
const AGAIN = 'That didn’t go through. Enter your email again.';
const OUR_SIDE = 'Something broke on our side. Try again in a minute.';

/** Every way a sign-up does not go through: what happened, and what to do (design 9.3). */
function problemOf(answer: Exclude<Reply, { status: 'sent' }>): string {
  switch (answer.status) {
    case 'bad_email':
      return NOT_AN_ADDRESS;
    case 'rate_limited':
      return answer.retryAfterSeconds <= 90
        ? 'Too many tries. Wait a minute, then try again.'
        : 'Too many sign-ups from this network today. Try again tomorrow.';
    case 'bot_check':
      return 'Our bot check didn’t pass. Try again.';
    case 'no_bot_check':
      return 'We couldn’t run our bot check. If you block scripts, allow challenges.cloudflare.com, then try again.';
    case 'stale':
      return 'This page is out of date. Reload it to see what’s new.';
    case 'offline':
      return 'That didn’t go through. Check your connection, then try again.';
    case 'unavailable':
      return OUR_SIDE;
  }
}

type Reply = NotifyAnswer | { status: 'offline' } | { status: 'no_bot_check' };

async function post(action: string, body: URLSearchParams): Promise<Reply> {
  let response: Response;
  try {
    response = await fetch(action, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body,
      credentials: 'same-origin',
    });
  } catch {
    return { status: 'offline' };
  }
  if (!response.ok && response.status !== 429) return { status: 'unavailable' };
  return response.json().catch(() => ({ status: 'unavailable' }) as const) as Promise<Reply>;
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
  const [problem, setProblem] = useState(again ? AGAIN : undefined);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const message = useRef<HTMLParagraphElement>(null);
  const widget = useRef<HTMLDivElement>(null);
  const check = useRef<BotCheck | null>(null);
  const shown = useRef(sentTo);

  useEffect(
    () => () => {
      check.current?.stop();
      check.current = null;
    },
    [],
  );
  // Whichever has taken the other's place takes the focus, so the keyboard never loses its own.
  useEffect(() => {
    if (shown.current === sentTo) return;
    shown.current = sentTo;
    (sentTo === null ? field : message).current?.focus();
  }, [sentTo]);

  const ready = () => {
    if (botCheck && widget.current) {
      check.current ??= createBotCheck(botCheck, NOTIFY_ACTION, widget.current);
    }
    return check.current;
  };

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
    if (email === '' || !input.validity.valid) return refuse(NOT_AN_ADDRESS);
    const form = new URLSearchParams({
      game: slug,
      email,
      consent: String(NOTIFY_CONSENT_VERSION),
    });
    setBusy(true);
    const token = await ready()?.token();
    if (token) form.set('token', token);
    const reply = token ? await post(action, form) : ({ status: 'no_bot_check' } as const);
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
      <div ref={widget} data-bot-check="" />
      <p className="sp-visually-hidden" role="status">
        {busy ? '' : problem}
      </p>
    </div>
  );
}
