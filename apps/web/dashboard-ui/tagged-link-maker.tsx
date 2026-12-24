'use client';

import { gamePath, isLinkTag, LINK_TAG_MAX, writeLinkTag } from '@sp/domain/links';
import { CopyField, SelectField, TextField } from '@sp/ui/components';
import { useState } from 'react';

import styles from './dashboard.module.css';

/**
 * The tagged-link maker (plan 9.3, design 7.2): a game and a tag give one video, panel or post a
 * link of its own. The link shows only while its tag is good, so nobody copies one from here that
 * has lost it.
 */
export function TaggedLinkMaker({
  origin,
  code,
  games,
}: {
  origin: string;
  code: string;
  games: readonly { slug: string; title: string }[];
}) {
  const [slug, setSlug] = useState(games[0]?.slug ?? '');
  const [tag, setTag] = useState('');
  const good = isLinkTag(tag);
  const title = games.find((game) => game.slug === slug)?.title ?? '';
  return (
    <div className={styles.maker} data-tagged-link-maker="">
      <SelectField
        label="Game"
        options={games.map((game) => ({ value: game.slug, label: game.title }))}
        value={slug}
        onChange={(event) => setSlug(event.target.value)}
      />
      <TextField
        label="Tag"
        help="Where the link goes, like panel or ep-12."
        {...(tag && !good ? { error: 'Letters, numbers, - and _ only.' } : {})}
        value={tag}
        maxLength={LINK_TAG_MAX}
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        data-tag-input=""
        onChange={(event) => setTag(writeLinkTag(event.target.value))}
      />
      <div className={styles.made}>
        {good ? (
          <CopyField
            label={`Link for ${title}, tagged ${tag}`}
            value={`${origin}${gamePath(slug, { code, tag })}`}
          />
        ) : (
          <p className={`t-body-sm ${styles.quiet}`}>Your link shows here once it has a tag.</p>
        )}
      </div>
    </div>
  );
}
