'use client';

import { CopyBlock, Icon, Loader } from '@sp/ui/components';
import { CircleCheck } from 'lucide-react';
import { useCallback, useEffect, useId, useState } from 'react';

import type { FixLinkCard, FixLinkCards } from '../lib/fix-links';
import styles from './dashboard.module.css';

/** How long a card says that its link works before it goes (design 7.2). */
const FIXED_MS = 3000;

/** What we know, and where the text goes. Of a Twitch channel we cannot read what stands there. */
const WORDS = {
  youtube: {
    untitled: 'your video',
    what: 'Paste this at the top of its description:',
    checking: 'Checking your description…',
  },
  twitch: {
    untitled: 'your stream',
    what: 'Nobody has come through your link since that stream started. Paste this in your chat and your About section:',
    checking: 'Checking your link…',
  },
} as const;

/**
 * One card (design 7.2): what is missing, the text that puts it right, and that we look again by
 * ourselves. Once the link works it says so, and goes.
 */
function FixLink({
  card,
  fixed,
  onDone,
}: {
  card: FixLinkCard;
  fixed: boolean;
  onDone: (id: string) => void;
}) {
  const { id, platform, title, text, checking } = card;
  const heading = useId();
  const words = WORDS[platform];
  // Some titles are written from right to left, and the quotation marks stay ours.
  const name = title ? (
    <>
      “<bdi>{title}</bdi>”
    </>
  ) : (
    words.untitled
  );
  useEffect(() => {
    if (!fixed) return;
    const timer = setTimeout(() => onDone(id), FIXED_MS);
    return () => clearTimeout(timer);
  }, [fixed, id, onDone]);
  return (
    <section
      className={styles.fix}
      {...(fixed ? {} : { 'aria-labelledby': heading })}
      data-fix-link={id}
      data-state={fixed ? 'fixed' : checking ? 'checking' : 'open'}
    >
      {fixed ? null : (
        <>
          <div className={styles.heading}>
            <h2 id={heading} className={`t-h4 ${styles.fixName}`}>
              Your link is missing on {name}
            </h2>
            <p className={`t-body ${styles.quiet}`}>{words.what}</p>
          </div>
          <CopyBlock label={`Text for ${title ? `“${title}”` : words.untitled}`} value={text} />
        </>
      )}
      <p role="status" className={`t-body-sm ${styles.fixState}`}>
        {fixed ? (
          <>
            <Icon icon={CircleCheck} className={styles.good ?? ''} />
            <span>
              <span className={`t-label ${styles.fixed}`}>
                Fixed. You’re getting credit for this one.
              </span>{' '}
              <span className={styles.fixName}>{name}</span>
            </span>
          </>
        ) : checking ? (
          <>
            <Loader label="" />
            {words.checking}
          </>
        ) : (
          'We’ll re-check automatically.'
        )}
      </p>
    </section>
  );
}

interface Shown {
  card: FixLinkCard;
  fixed: boolean;
}

/** The cards there are now, and in their old places those whose link works since the last time. */
function showing(before: readonly Shown[], { cards, fixed }: FixLinkCards): Shown[] {
  const next: Shown[] = cards.map((card) => ({ card, fixed: false }));
  before.forEach((one, place) => {
    const { id } = one.card;
    if (cards.some((card) => card.id === id)) return;
    if (one.fixed || fixed.includes(id)) next.splice(place, 0, { ...one, fixed: true });
  });
  return next;
}

/**
 * The cards for missing links, at the top of Home (plan 10.4). An open page is asked for again
 * every minute (`KeepFresh`), so a link may turn out to be fixed while the streamer looks at its
 * card. One that was fixed before the page was opened says nothing any more.
 */
export function FixLinks({ cards, fixed }: FixLinkCards) {
  const [view, setView] = useState(() => ({ of: cards, shown: showing([], { cards, fixed }) }));
  if (view.of !== cards) setView({ of: cards, shown: showing(view.shown, { cards, fixed }) });
  const drop = useCallback((id: string) => {
    setView(({ of, shown }) => ({ of, shown: shown.filter(({ card }) => card.id !== id) }));
  }, []);
  if (view.shown.length === 0) return null;
  return (
    <div className={styles.fixes} data-fix="">
      {view.shown.map(({ card, fixed: done }) => (
        <FixLink key={card.id} card={card} fixed={done} onDone={drop} />
      ))}
    </div>
  );
}
