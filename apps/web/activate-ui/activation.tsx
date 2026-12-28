'use client';

import { LIBRARY_PATH } from '@sp/domain/links';
import { Button, ButtonLink, CodeInput, ConfirmDialog, Icon, ProblemText } from '@sp/ui/components';
import { formatDate, type DateContext } from '@sp/ui/format';
import { CircleCheck } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';

import type { ActivateAnswer, ActivationView, DeviceView } from '../lib/activate';
import type { EmailSignInStart } from '../lib/email-sign-in';
import { tooManyTries } from '../lib/too-many';
import { EmailSignIn } from '../sign-in-ui/email-sign-in';
import styles from './activation.module.css';
import { SIGN_IN_FOR_GAME } from './words';

type Step =
  /** `field` numbers the empty fields there have been, `tries` the wrong codes in this one. */
  | { at: 'code'; field: number; tries: number; error?: string }
  | { at: 'decide'; activation: ActivationView; error?: string }
  | {
      at: 'devices';
      activation: ActivationView;
      limit: number;
      devices: DeviceView[];
      error?: string;
    }
  | { at: 'no_copy'; activation: ActivationView; finish: string | null; limited: boolean }
  | { at: 'other_account' }
  | { at: 'on_hold'; activation: ActivationView }
  | { at: 'approved' }
  | { at: 'denied' };

const NOT_FOUND = 'That code didn’t match. Check the code on your game screen and try again.';
const EXPIRED = 'That code expired. Your game will show a new one.';
const NETWORK = 'Can’t reach StreamerPay. Check your connection, then try again.';

type Reply = ActivateAnswer | { status: 'signed_out' } | { status: 'network' };

async function post(path: string, body: Record<string, string>): Promise<Reply> {
  try {
    const response = await fetch(`/activate/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
    if (response.status === 401) return { status: 'signed_out' };
    if (!response.ok && response.status !== 429) return { status: 'network' };
    return (await response.json()) as ActivateAnswer;
  } catch {
    return { status: 'network' };
  }
}

/**
 * Activating a game on a device (design 7.2, 7.3): the code from its screen, then who is asking and
 * "Approve this device". Every answer says what happened and what to do next, and is announced; a
 * new step takes the focus to its heading, and an empty field takes it back. A reload while a code
 * for another account is in the mail goes on with that (`signIn.sent`).
 */
export function Activation({
  signIn,
  otherWays,
  dates,
}: {
  signIn: EmailSignInStart;
  /** Other ways to sign in to another account. */
  otherWays: ReactNode;
  dates: DateContext;
}) {
  const [step, setStep] = useState<Step>(
    signIn.sent ? { at: 'other_account' } : { at: 'code', field: 0, tries: 0 },
  );
  const [busy, setBusy] = useState<string | null>(null);
  const router = useRouter();
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef(step.at);

  useEffect(() => {
    if (shown.current === step.at) return;
    shown.current = step.at;
    if (step.at !== 'code') heading.current?.focus();
  }, [step.at]);

  /** An empty field for the code a game shows next. */
  const startAgain = (error?: string) => {
    setStep((now) => ({
      at: 'code',
      field: now.at === 'code' ? now.field + 1 : 0,
      tries: 0,
      ...(error ? { error } : {}),
    }));
  };

  /** The answers that every question can get. `stay` keeps the step on the screen, and says why. */
  const settle = (reply: Reply, stay: (error: string) => void) => {
    switch (reply.status) {
      case 'approved':
      case 'denied':
        setStep({ at: reply.status });
        return;
      case 'expired':
      case 'not_found':
        startAgain(EXPIRED);
        return;
      case 'signed_out':
        // The page asks who they are again.
        router.refresh();
        return;
      default:
        stay(NETWORK);
    }
  };

  /** What approving or turning down `activation` leads to. */
  const follow = (reply: Reply, activation: ActivationView, stay: (error: string) => void) => {
    switch (reply.status) {
      case 'device_limit':
        setStep({ at: 'devices', activation, limit: reply.limit, devices: reply.devices });
        return;
      case 'no_copy':
        setStep({ at: 'no_copy', activation, finish: reply.finish, limited: reply.limited });
        return;
      case 'on_hold':
        setStep({ at: 'on_hold', activation });
        return;
      default:
        settle(reply, stay);
    }
  };

  /** Asks one thing at a time: a second press waits for the first one's answer. */
  const ask = async (name: string, question: () => Promise<void>) => {
    if (busy) return;
    setBusy(name);
    await question();
    setBusy(null);
  };

  const find = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (step.at !== 'code') return;
    const code = String(new FormData(event.currentTarget).get('code') ?? '');
    const { field, tries } = step;
    const stay = (error: string, wrong = 0) => {
      setStep({ at: 'code', field, tries: tries + wrong, error });
    };
    void ask('find', async () => {
      // The last error goes while we look, so that the same one is announced again.
      setStep({ at: 'code', field, tries });
      const reply = await post('find', { code });
      if (reply.status === 'waiting') setStep({ at: 'decide', activation: reply.activation });
      else if (reply.status === 'not_found') stay(NOT_FOUND, 1);
      else if (reply.status === 'rate_limited') stay(tooManyTries(reply.retryAfterSeconds));
      else settle(reply, stay);
    });
  };

  const decide = (answer: 'approve' | 'deny') => {
    if (step.at !== 'decide') return;
    const { activation } = step;
    void ask(answer, async () => {
      setStep({ at: 'decide', activation });
      follow(await post(answer, { activation: activation.id }), activation, (error) => {
        setStep({ at: 'decide', activation, error });
      });
    });
  };

  /** Removes a device and gives its place to the one that is waiting. */
  const replace = async (device: DeviceView) => {
    if (step.at !== 'devices') return;
    const { activation } = step;
    const stay = (error: string) => setStep({ ...step, error });
    const removed = await post('remove', { device: device.id });
    if (removed.status === 'removed') {
      follow(await post('approve', { activation: activation.id }), activation, stay);
    } else {
      settle(removed, stay);
    }
  };

  const title = (text: string) => (
    <h1 id="activate-title" ref={heading} tabIndex={-1} className="t-h2">
      {text}
    </h1>
  );
  const problem = (error: string | undefined) =>
    error ? <ProblemText role="alert">{error}</ProblemText> : null;

  switch (step.at) {
    case 'code':
      return (
        <section className={styles.step} aria-labelledby="activate-title">
          {title('Activate your game')}
          <form className={styles.form} method="post" onSubmit={find} noValidate>
            <CodeInput
              key={step.field}
              kind="activation"
              label="Code on your game’s screen"
              help="Eight letters, in two groups of four."
              {...(step.error ? { error: step.error } : {})}
              errorKey={step.tries}
              autoFocus
            />
            <Button type="submit" variant="primary" size="lg" loading={busy === 'find'}>
              Continue
            </Button>
          </form>
          <p className="sp-visually-hidden" role="alert">
            {step.error ?? ''}
          </p>
        </section>
      );

    case 'decide': {
      const { game, platform, device } = step.activation;
      return (
        <section className={styles.step} aria-labelledby="activate-title">
          {title('Is this you?')}
          <dl className={`t-body ${styles.facts}`}>
            {[
              ['Game', game],
              ['Platform', platform],
              ['Device', device],
            ].map(([name, value]) => (
              <div key={name} className={styles.fact}>
                <dt>{name}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <p className={`t-body ${styles.quiet}`}>
            Only approve a code from a screen in front of you.
          </p>
          <div className={styles.actions}>
            <Button
              variant="primary"
              size="lg"
              loading={busy === 'approve'}
              onClick={() => decide('approve')}
            >
              Approve this device
            </Button>
            <Button
              variant="secondary"
              size="lg"
              loading={busy === 'deny'}
              onClick={() => decide('deny')}
            >
              That’s not me
            </Button>
          </div>
          {problem(step.error)}
        </section>
      );
    }

    case 'devices': {
      const { activation, limit, devices } = step;
      return (
        <section className={styles.step} aria-labelledby="activate-title">
          {title(`You’re on ${limit} devices already`)}
          <p className={`t-body ${styles.quiet}`}>
            {activation.game} runs on up to {limit} at a time. Remove one, and {activation.device}{' '}
            takes its place.
          </p>
          <ul className={styles.devices}>
            {devices.map((device) => (
              <li key={device.id}>
                <div className={styles.device}>
                  <p className="t-body">{device.name}</p>
                  <p className={`t-body-sm ${styles.quiet}`}>
                    {device.platform} · last online{' '}
                    <span className={styles.when}>
                      {formatDate(new Date(device.lastSeen), dates)}
                    </span>
                  </p>
                </div>
                <ConfirmDialog
                  trigger={
                    <Button
                      variant="secondary"
                      className={styles.remove}
                      aria-label={`Remove ${device.name}`}
                    >
                      Remove
                    </Button>
                  }
                  title={`Remove ${device.name}?`}
                  description={`It will need to activate again. ${activation.device} takes its place.`}
                  confirmLabel="Remove"
                  destructive
                  onConfirm={() => replace(device)}
                />
              </li>
            ))}
          </ul>
          {problem(step.error)}
        </section>
      );
    }

    case 'no_copy': {
      const { activation, finish, limited } = step;
      const elsewhere = 'Sign in with the account that has it, then type the code again.';
      return (
        <section className={styles.step} aria-labelledby="activate-title">
          {title(`This account doesn’t have ${activation.game}`)}
          <p className={`t-body ${styles.quiet}`}>
            {finish
              ? 'Your sign-up isn’t finished. Free copies come after its last step, for channels on the full tier.'
              : limited
                ? `Free copies come with the full tier, and your channel isn’t there yet. ${elsewhere}`
                : elsewhere}
          </p>
          <div className={styles.actions}>
            {finish ? (
              <ButtonLink variant="primary" size="lg" href={finish}>
                Finish signing up
              </ButtonLink>
            ) : null}
            <Button
              variant={finish ? 'secondary' : 'primary'}
              size="lg"
              onClick={() => setStep({ at: 'other_account' })}
            >
              Use another account
            </Button>
          </div>
        </section>
      );
    }

    case 'other_account':
      return (
        <EmailSignIn start={signIn} title="Use another account" {...SIGN_IN_FOR_GAME} focusTitle>
          {otherWays}
        </EmailSignIn>
      );

    case 'on_hold':
      return (
        <section className={styles.step} aria-labelledby="activate-title">
          {title('Your copy is on hold')}
          <p className="t-body">
            You can’t activate {step.activation.game} right now. Your library says why, and what
            comes next.
          </p>
          <div className={styles.actions}>
            <ButtonLink variant="secondary" size="lg" href={LIBRARY_PATH}>
              Go to your library
            </ButtonLink>
          </div>
        </section>
      );

    case 'approved':
      return (
        <section className={styles.step} aria-labelledby="activate-title">
          <span className={styles.approved}>
            <Icon icon={CircleCheck} size={24} className="sp-check-in" />
          </span>
          {title('Approved')}
          <p className={`t-body-lg ${styles.quiet}`}>
            Head back to your game, it’ll pick this up in a few seconds.
          </p>
        </section>
      );

    case 'denied':
      return (
        <section className={styles.step} aria-labelledby="activate-title">
          {title('Turned down')}
          <p className={`t-body ${styles.quiet}`}>
            That device can’t play with your account. Only type a code that’s on a screen in front
            of you, never one that someone sends you.
          </p>
          <div className={styles.actions}>
            <Button variant="secondary" size="lg" onClick={() => startAgain()}>
              Type another code
            </Button>
          </div>
        </section>
      );
  }
}
