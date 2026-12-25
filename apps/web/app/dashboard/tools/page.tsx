import { terms } from '@sp/config';
import {
  badgeSettings,
  chatReply,
  creatorPerks,
  freeCopies,
  isPreLaunch,
  overlaySettings,
  overlayState,
  textKitFor,
} from '@sp/db';
import {
  BADGE_DISCLOSURE,
  BADGE_LABEL,
  chatReplies,
  LIBRARY_PATH,
  overlayUrl,
  textKit,
  type ChatCommand,
} from '@sp/domain';
import { Tabs } from '@sp/ui/components';
import Link from 'next/link';

import { SiteLink } from '../../../chrome/site-link';
import { BadgeCard } from '../../../dashboard-ui/badge-card';
import { ChatLines } from '../../../dashboard-ui/chat-lines';
import styles from '../../../dashboard-ui/dashboard.module.css';
import { OverlayCard } from '../../../dashboard-ui/overlay-card';
import { Perks } from '../../../dashboard-ui/perks';
import { TextKitParts } from '../../../dashboard-ui/text-kit';
import { dashboardCreator, dashboardGames } from '../../../lib/dashboard-viewer';
import { webSql, webSwitches } from '../../../lib/db';
import { webPublicOrigin } from '../../../lib/env';
import { kitPictureFile } from '../../../lib/kit-files';
import { LEGAL_PLACES } from '../../../lib/legal';
import { privatePageMetadata } from '../../../lib/metadata';
import { ALERTS_PAUSED } from '../../../lib/overlay';

export const metadata = privatePageMetadata('Tools');

/**
 * Dashboard Tools (plan 9.4, 9.6 to 9.9, 9.11): the texts and pictures to use with each game, code
 * and link included, the lines that have the creator's own chat bot answer with them, their stream
 * overlay, the badge in their games, the way to their free copies (design 7.3 Library), and the
 * perks of a proven seller.
 */
export default async function ToolsPage() {
  const { creatorId, code } = await dashboardCreator();
  const sql = webSql();
  const origin = webPublicOrigin();
  const replies = chatReplies(origin, terms);
  const answer = async (command: ChatCommand) =>
    (await chatReply(sql, replies, command, code)).text;
  const [games, free, perks, codeAnswer, gameAnswer, earnAnswer] = await Promise.all([
    dashboardGames(),
    freeCopies(sql, creatorId),
    creatorPerks(sql, creatorId),
    answer('code'),
    answer('game'),
    answer('earn'),
  ]);
  const [overlay, { counter }, paused, badge] = await Promise.all([
    overlaySettings(sql, creatorId),
    overlayState(sql, creatorId, new Date()),
    webSwitches().isPaused('overlay_alerts'),
    badgeSettings(sql, creatorId),
  ]);
  return (
    <div className={styles.page}>
      <h1 className="t-h2">Tools</h1>
      <section className={styles.section} aria-labelledby="text-kit">
        <div className={styles.heading}>
          <h2 id="text-kit" className="t-h4">
            Text and pictures
          </h2>
          <p className={`t-body ${styles.quiet}`}>
            Your code and links are already in them. Make the texts sound like you, and keep the
            line about your commission. The{' '}
            <Link href={LEGAL_PLACES.disclosure.path}>disclosure guidelines</Link> say where it
            goes.
          </p>
        </div>
        <Tabs
          label="Game"
          items={games.map((game) => ({
            value: game.slug,
            label: game.title,
            content: (
              <TextKitParts
                game={game.title}
                code={code}
                kit={textKit(textKitFor(game, { code, free, origin }))}
                pictures={{
                  panel: kitPictureFile('panel', game.slug, code),
                  card: kitPictureFile('card', game.slug, code),
                }}
              />
            ),
          }))}
        />
      </section>
      <section className={styles.section} aria-labelledby="chat-lines">
        <div className={styles.heading}>
          <h2 id="chat-lines" className="t-h4">
            Chat-bot lines
          </h2>
          <p className={`t-body ${styles.quiet}`}>
            Someone types a command in your chat, and your bot answers with your code and link.
            Paste each line in your own chat once.
          </p>
        </div>
        <ChatLines
          code={code}
          origin={origin}
          replies={{ code: codeAnswer, game: gameAnswer, earn: earnAnswer }}
        />
      </section>
      <section className={styles.section} aria-labelledby="overlay">
        <div className={styles.heading}>
          <h2 id="overlay" className="t-h4">
            Stream overlay
          </h2>
          <p className={`t-body ${styles.quiet}`}>
            An alert when someone buys with your code, and a counter. Your viewers never see a
            price, a buyer or what you earn. In OBS, add a Browser source, paste this URL, and make
            it 1920 wide and 1080 high. Keep the URL to yourself.
          </p>
        </div>
        <OverlayCard
          start={overlayUrl(origin, '')}
          code={code}
          game={games[0]?.title ?? ''}
          places={{ alertAt: overlay.alertAt, counterAt: overlay.counterAt }}
          counter={counter?.kind ?? 'off'}
          count={counter?.value ?? 0}
          calm={overlay.calm}
          launch={games.some(isPreLaunch)}
          paused={paused ? ALERTS_PAUSED : null}
        />
      </section>
      <section className={styles.section} aria-labelledby="badge">
        <div className={styles.heading}>
          <h2 id="badge" className="t-h4">
            In-game badge
          </h2>
          <p className={`t-body ${styles.quiet}`}>
            Play one of our games with your free copy, and your code stands in a corner of it, on
            stream and in every clip. In most games F8 hides it and brings it back.
          </p>
        </div>
        <BadgeCard
          code={code}
          words={{ label: BADGE_LABEL, site: new URL(origin).host, tag: BADGE_DISCLOSURE }}
          settings={badge}
        />
      </section>
      <section className={styles.section} aria-labelledby="copies">
        <div className={styles.heading}>
          <h2 id="copies" className="t-h4">
            Your copies
          </h2>
          <p className={`t-body ${styles.quiet}`}>
            Our games are free for you, to play and to stream. They’re all in{' '}
            <SiteLink href={LIBRARY_PATH}>your library</SiteLink>.
          </p>
        </div>
      </section>
      <Perks perks={perks} />
    </div>
  );
}
