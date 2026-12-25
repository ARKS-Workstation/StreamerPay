import type { AccountNews } from '@sp/db';
import Link from 'next/link';

import { heardWords, newsDay, policyWords } from '../chrome/news-copy';
import type { PolicyStand } from '../lib/account-news';
import lists from './answers.module.css';
import styles from './console.module.css';
import { LongText } from './long-text';
import { NewsForm, SmallFix, type NewsField } from './news-form';
import notices from './person-history.module.css';
import { StandLine } from './terms-form';

/** What was announced to people with an account, the newest first, word for word. */
function Announced({ news, when }: { news: readonly AccountNews[]; when: (at: Date) => string }) {
  if (news.length === 0) return null;
  return (
    <section className={styles.section} aria-labelledby="announced">
      <h2 className="t-h3" id="announced">
        Announced
      </h2>
      <ul className={lists.list} aria-labelledby="announced">
        {news.map((one) => {
          const name = one.game ?? `Version ${one.version ?? ''}`;
          return (
            <li key={one.id} className={lists.entry} data-news={one.id}>
              <div className={lists.head}>
                <h3 className="t-label">
                  {name}, from {newsDay(one.startsOn)}
                </h3>
              </div>
              <p className="t-body-sm">
                {one.smallFix ? 'A small fix, so nobody was told.' : heardWords(one)}
              </p>
              <p className={`t-body-sm ${styles.muted}`} data-when="">
                {one.smallFix ? 'Written down' : 'Announced'} {when(one.announcedAt)} by{' '}
                {one.announcedBy ?? 'a former founder'}
              </p>
              {one.subject && one.body ? (
                <details className={lists.more}>
                  <summary>
                    <span className="t-label">What they were told</span>
                  </summary>
                  <LongText
                    label={`What they were told about ${name}`}
                    className={notices.text}
                    role="group"
                  >
                    {`${one.subject}\n\n${one.body}`}
                  </LongText>
                </details>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** A new version of the Privacy Policy (25.2): where it stands, and the form that announces it. */
export function PolicyView({
  stand,
  max,
  news,
  when,
}: {
  stand: PolicyStand;
  /** The longest that each of the founder's texts gets. */
  max: number;
  news: readonly AccountNews[];
  when: (at: Date) => string;
}) {
  const fields: NewsField[] = [
    {
      ...{ name: 'whatIsNew', label: 'What’s new', as: 'words', max },
      help: 'In plain words, for streamers and players alike: which data, for what, and who gets it.',
      missing: 'Say what is new.',
    },
    { ...{ name: 'why', label: 'Why', as: 'words', max }, missing: 'Say why.' },
  ];
  return (
    <>
      <div className={styles.section}>
        <h1 className="t-h2">New Privacy Policy</h1>
        <StandLine state={stand.state}>{policyWords(stand)}</StandLine>
        <p className={`t-body ${styles.muted}`}>
          Everybody with an account, players too, hears about a change that matters to them at least
          30 days before it starts. <Link href="/privacy">Read the text on the site</Link>
        </p>
      </div>
      {stand.state === 'ready' ? (
        <section className={styles.section} aria-labelledby="announce">
          <h2 className="t-h3" id="announce">
            Announce version {stand.version}
          </h2>
          <NewsForm
            path="/console/api/terms/privacy"
            fields={fields}
            title="Announce the new Privacy Policy?"
          />
        </section>
      ) : null}
      {stand.state === 'ready' || stand.state === 'late' ? (
        <SmallFix version={stand.version} />
      ) : null}
      <Announced news={news} when={when} />
    </>
  );
}

/** A game that moves to another company (Buyer Terms 24.4, Game Licence 15.6). */
export function TransferView({
  games,
  max,
  news,
  when,
}: {
  games: readonly { slug: string; title: string }[];
  max: number;
  news: readonly AccountNews[];
  when: (at: Date) => string;
}) {
  const fields: NewsField[] = [
    {
      ...{ name: 'game', label: 'Game', as: 'choice', missing: 'Pick a game.' },
      options: games.map(({ slug, title }) => ({ value: slug, label: title })),
    },
    {
      ...{ name: 'company', label: 'The company that takes it over', as: 'text', max: 200 },
      help: 'Its full name, as its owners registered it.',
      missing: 'Say which company.',
    },
    {
      ...{ name: 'startsOn', label: 'From this day', as: 'day', missing: 'Pick a day.' },
      help: 'More than 30 days from now. It begins at midnight, UTC.',
    },
    {
      ...{ name: 'words', label: 'What else they should know', as: 'words', max, missing: null },
      help: 'Leave it empty if there is nothing. The email says that their game, its licence and their rights stay the same.',
    },
  ];
  return (
    <>
      <div className={styles.section}>
        <h1 className="t-h2">A game moves to another company</h1>
        <p className={`t-body ${styles.muted}`}>
          Everybody who has the game hears about it at least 30 days before. Only a company that
          takes on everything we owe them can take it over (Buyer Terms 24.4).
        </p>
      </div>
      <section className={styles.section} aria-labelledby="announce">
        <h2 className="t-h3" id="announce">
          Tell everybody who has it
        </h2>
        <NewsForm
          path="/console/api/terms/transfer"
          fields={fields}
          title="Tell everybody who has this game?"
        />
      </section>
      <Announced news={news} when={when} />
    </>
  );
}
