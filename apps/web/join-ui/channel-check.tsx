'use client';

import { Avatar, Button, ButtonLink, CodeChip, Icon, TextField } from '@sp/ui/components';
import { CircleAlert, CircleCheck, Info } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';

import type { ChannelAnswer, ChannelCheckView } from '../lib/channel-check';
import { tooManyTries } from '../lib/too-many';
import styles from './channel-check.module.css';

/** Where a creator edits their channel's description. */
const YOUTUBE_STUDIO = 'https://studio.youtube.com/';

type Step =
  | { at: 'link'; error?: string }
  | { at: 'code'; check: ChannelCheckView; note?: { tone: 'info' | 'error'; text: string } }
  | { at: 'verified'; next: string };

const UNREACHABLE = 'We can’t reach YouTube right now. Try again in a minute.';
/** The check was started again in another tab or on another device, and its code with it. */
const NEW_CODE = 'Your code has changed. Put this one in your description, then press Check now.';
const NETWORK = 'Can’t reach StreamerPay. Check your connection, then try again.';

type Reply = ChannelAnswer | { status: 'signed_out' } | { status: 'network' };

async function post(path: string, body: unknown = {}): Promise<Reply> {
  try {
    const response = await fetch(`/join/channel/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
    if (response.status === 401) return { status: 'signed_out' };
    if (!response.ok && response.status !== 429) return { status: 'network' };
    return (await response.json()) as ChannelAnswer;
  } catch {
    return { status: 'network' };
  }
}

/**
 * The two steps of the YouTube channel check (design 7.3): the channel's link, then the code to
 * put in its description. Every answer keeps what was typed, says what happened and what to do,
 * and is announced; a new step takes the focus to its heading. `foot` is under both steps, until
 * the channel is verified.
 */
export function ChannelCheck({
  initial,
  foot,
}: {
  initial: ChannelCheckView | null;
  foot: ReactNode;
}) {
  const [step, setStep] = useState<Step>(initial ? { at: 'code', check: initial } : { at: 'link' });
  const router = useRouter();
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const shown = useRef(step.at);

  useEffect(() => {
    if (shown.current === step.at) return;
    shown.current = step.at;
    heading.current?.focus();
  }, [step.at]);

  const apply = (reply: Reply, onStay: (text: string, tone: 'info' | 'error') => void) => {
    switch (reply.status) {
      case 'open':
        setStep({ at: 'code', check: reply.check });
        return;
      case 'verified':
        setStep({ at: 'verified', next: reply.next });
        return;
      case 'signed_out':
        router.push('/join');
        return;
      case 'gone':
        setStep({ at: 'link', error: 'That check has ended. Paste your link again.' });
        return;
      case 'taken':
        setStep({
          at: 'link',
          error:
            'That channel is already on another StreamerPay account. Sign in with the account that added it, or write to us.',
        });
        return;
      case 'not_found':
        onStay('We couldn’t find that channel. Paste the link from your channel page.', 'error');
        return;
      case 'no_code_yet':
        onStay('We don’t see it yet. YouTube can take a minute to update. Try again.', 'info');
        return;
      case 'rate_limited':
        onStay(tooManyTries(reply.retryAfterSeconds), 'error');
        return;
      case 'unavailable':
        onStay(UNREACHABLE, 'error');
        return;
      case 'network':
        onStay(NETWORK, 'error');
    }
  };

  const find = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (link.trim() === '') {
      setStep({ at: 'link', error: 'Paste the link from your channel page.' });
      input.current?.focus();
      return;
    }
    setBusy(true);
    const reply = await post('find', { link });
    setBusy(false);
    apply(reply, (text) => {
      setStep({ at: 'link', error: text });
      input.current?.focus();
    });
  };

  const check = async () => {
    if (step.at !== 'code' || busy) return;
    setStep({ at: 'code', check: step.check });
    setBusy(true);
    const reply = await post('check', { code: step.check.code });
    setBusy(false);
    if (reply.status === 'open') {
      setStep({ at: 'code', check: reply.check, note: { tone: 'info', text: NEW_CODE } });
      return;
    }
    apply(reply, (text, tone) => {
      setStep({ at: 'code', check: step.check, note: { tone, text } });
    });
  };

  const notMine = async () => {
    if (busy) return;
    setBusy(true);
    await post('reset');
    setBusy(false);
    setLink('');
    setStep({ at: 'link' });
  };

  if (step.at === 'verified') {
    return (
      <section className={styles.step} aria-labelledby="channel-title">
        <span className={styles.verified}>
          <Icon icon={CircleCheck} size={24} className="sp-check-in" />
        </span>
        <h1 id="channel-title" ref={heading} tabIndex={-1} className="t-h2">
          Channel verified
        </h1>
        <p className={`t-body-lg ${styles.quiet}`}>You can remove the code now.</p>
        <ButtonLink variant="primary" size="lg" href={step.next}>
          Continue
        </ButtonLink>
      </section>
    );
  }

  if (step.at === 'link') {
    return (
      <section className={styles.step} aria-labelledby="channel-title">
        <p className={`t-label ${styles.quiet}`}>Step 1 of 2</p>
        <h1 id="channel-title" ref={heading} tabIndex={-1} className="t-h2">
          Which YouTube channel is yours?
        </h1>
        <p className={`t-body ${styles.quiet}`}>
          Next, we give you a short code to put in its description. That shows it’s yours, and we
          never ask for access to your YouTube account.
        </p>
        <form className={styles.form} onSubmit={(event) => void find(event)} noValidate>
          <TextField
            label="Paste your channel link"
            help="For example youtube.com/@yourname"
            {...(step.error ? { error: step.error } : {})}
            ref={input}
            name="link"
            value={link}
            onChange={(event) => setLink(event.target.value)}
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={500}
          />
          <Button type="submit" variant="primary" size="lg" loading={busy}>
            Find my channel
          </Button>
        </form>
        <p className="sp-visually-hidden" role="status">
          {step.error ?? ''}
        </p>
        {foot}
      </section>
    );
  }

  const { check: open, note } = step;
  return (
    <section className={styles.step} aria-labelledby="channel-title">
      <p className={`t-label ${styles.quiet}`}>Step 2 of 2</p>
      <h1 id="channel-title" ref={heading} tabIndex={-1} className="t-h2">
        Add this code to your channel
      </h1>
      <div className={styles.channel}>
        <Avatar
          name={open.displayName}
          size={48}
          {...(open.picture ? { src: open.picture } : {})}
        />
        <div>
          <p className={`t-body ${styles.name}`}>{open.displayName}</p>
          {open.handle ? (
            <p className={`t-body-sm ${styles.name} ${styles.quiet}`}>{open.handle}</p>
          ) : null}
        </div>
        <div className={styles.back}>
          <Button variant="ghost" size="sm" onClick={() => void notMine()}>
            Not your channel?
          </Button>
        </div>
      </div>
      <div className={styles.code}>
        <CodeChip code={open.code} />
      </div>
      <p className="t-body">
        Add this code anywhere in your channel description, then press Check. You can remove it once
        you’re verified.
      </p>
      <div className={styles.actions}>
        <Button variant="primary" size="lg" loading={busy} onClick={() => void check()}>
          Check now
        </Button>
        <ButtonLink
          variant="secondary"
          size="lg"
          href={YOUTUBE_STUDIO}
          target="_blank"
          rel="noopener noreferrer"
        >
          Open YouTube Studio
        </ButtonLink>
      </div>
      <p className={`t-body ${styles.note}`} data-tone={note?.tone} role="status">
        {busy ? (
          'Checking your description…'
        ) : note ? (
          <>
            <Icon icon={note.tone === 'error' ? CircleAlert : Info} size={20} />
            <span>{note.text}</span>
          </>
        ) : null}
      </p>
      {foot}
    </section>
  );
}
