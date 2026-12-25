'use client';

import { Button, Icon, SelectField, TextField } from '@sp/ui/components';
import { CircleCheck } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useRef, useState, useTransition, type FormEvent } from 'react';

import type { AddedVideo, AddVideoAnswer } from '../lib/own-videos';
import { tooManyTries } from '../lib/too-many';
import styles from './content.module.css';

type Reply = AddVideoAnswer | { status: 'signed_out' } | { status: 'network' };

async function post(video: AddedVideo): Promise<Reply> {
  try {
    const response = await fetch('/dashboard/content/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(video),
      credentials: 'same-origin',
    });
    if (response.status === 401) return { status: 'signed_out' };
    if (!response.ok && response.status !== 429) return { status: 'network' };
    return (await response.json()) as AddVideoAnswer;
  } catch {
    return { status: 'network' };
  }
}

/** What happened, and what to do now. */
function problem(reply: Exclude<Reply, { status: 'added' | 'signed_out' }>): string {
  switch (reply.status) {
    case 'not_found':
      return 'We couldn’t find that video. Paste its link from YouTube, and check that it’s public.';
    case 'not_yours':
      return 'That video isn’t on the channel you connected. Paste one of your own.';
    case 'not_public':
      return 'That video is unlisted. Make it public on YouTube, then add it.';
    case 'rate_limited':
      return tooManyTries(reply.retryAfterSeconds);
    case 'unavailable':
      return 'We can’t reach YouTube right now. Try again in a minute.';
    case 'network':
      return 'Can’t reach StreamerPay. Check your connection, then try again.';
  }
}

/**
 * Adds a video that names none of our games, so we could not spot it (plan 10.2): its link, and
 * which game is in it. What was typed stays until the video is in the list.
 */
export function AddVideo({ games }: { games: readonly { slug: string; title: string }[] }) {
  const router = useRouter();
  const [link, setLink] = useState('');
  const [game, setGame] = useState(games[0]?.slug ?? '');
  const [error, setError] = useState('');
  const [added, setAdded] = useState(false);
  const [asking, setAsking] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const input = useRef<HTMLInputElement>(null);
  const refuse = (why: string) => {
    setError(why);
    input.current?.focus();
  };
  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (asking) return;
    setError('');
    setAdded(false);
    if (link.trim() === '') {
      refuse('Paste the video’s link.');
      return;
    }
    setAsking(true);
    const reply = await post({ link, game });
    setAsking(false);
    if (reply.status === 'signed_out') router.push('/join');
    else if (reply.status === 'added') {
      setAdded(true);
      setLink('');
      startRefresh(() => router.refresh());
    } else refuse(problem(reply));
  };
  return (
    <form className={styles.add} onSubmit={(event) => void add(event)} noValidate>
      <TextField
        label="Paste the video’s link"
        help="From your browser, or from Share on YouTube."
        {...(error ? { error } : {})}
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
      <SelectField
        label="Game"
        options={games.map(({ slug, title }) => ({ value: slug, label: title }))}
        value={game}
        onChange={(event) => setGame(event.target.value)}
      />
      <div className={styles.addFoot}>
        <Button type="submit" loading={asking || refreshing}>
          Add video
        </Button>
        <p role="status" className={`t-body-sm ${styles.answer}`} data-added={added || undefined}>
          {added ? (
            <>
              <Icon icon={CircleCheck} size={16} />
              Added. It’s in your list, by the day it came out.
            </>
          ) : null}
        </p>
      </div>
    </form>
  );
}
