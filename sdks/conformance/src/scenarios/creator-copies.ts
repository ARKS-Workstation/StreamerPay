import type { BadgeSettings } from '@sp/api-contract';

import { check } from '../rules';
import { DAY, gaps, HOUR, MINUTE, type Scene } from '../scene';
import { refusal } from '../wire';
import type { Scenario } from './index';

/** What a creator copy does, and no other one (plan 8.2, 9.6, P15; Game Licence 9.3). */
export const creatorCopies: Scenario[] = [
  {
    id: 'chapters',
    title: 'A creator copy sends each chapter once, and no other copy sends any',
    async run(scene) {
      const reach = (chapter_id: string) => scene.do('chapter', { chapter_id });
      await scene.begin('creator');
      await scene.activate();
      await scene.play();
      await reach('ch1');
      await scene.catchUp();
      await heard(scene, ['ch1']);

      // It is told to come back in a moment. Then the server takes it in, and the game does not
      // hear of it.
      scene.wire.break(refusal('idempotency_in_progress', 2), { on: 'sendEvents', times: 1 });
      scene.wire.break({ kind: 'lost_answer' }, { on: 'sendEvents', times: 1 });
      await reach('ch2');
      await scene.catchUp();
      await heard(scene, ['ch1', 'ch2']);

      await scene.disconnect();
      await reach('ch3');
      const reached = scene.world.now.getTime();
      await scene.away(DAY);
      await scene.connect();
      await scene.launch();
      await scene.catchUp();
      await heard(scene, ['ch1', 'ch2', 'ch3']);
      const events = scene.sent('sendEvents').map(({ body }) => body.events);
      const last = events.at(-1)?.find(({ chapter_id }) => chapter_id === 'ch3');
      check(last, 'It sends a chapter again when it has the answer to it.');
      check(
        Math.abs(Date.parse(last.occurred_at) - reached) <= MINUTE * 1000,
        'It does not say when the player reached a chapter. That was a day before it was sent.',
      );

      for (const kind of ['purchase', 'playtest', 'review'] as const) {
        await scene.begin(kind);
        await scene.activate();
        await scene.play();
        await reach('ch1');
        await scene.catchUp();
        check(
          scene.sent('sendEvents').length === 0,
          `It sends chapters under a \`${kind}\` licence. Only a creator copy does.`,
        );
      }
    },
  },
  {
    id: 'chapters-old',
    title: 'A chapter waits for 30 days to be sent, and no longer',
    async run(scene) {
      const reach = (chapter_id: string) => scene.do('chapter', { chapter_id });
      await scene.begin('creator');
      await scene.activate();
      await scene.play();
      await scene.disconnect();
      await reach('ch1');
      await scene.away(2 * DAY);
      await scene.launch();
      await scene.play();
      await reach('ch2');

      // There is still no connection. `ch1` is 31 days old now, and `ch2` 29.
      await scene.away(29 * DAY);
      await scene.launch();
      // By a clock that is two days behind, `ch1` could wait for one day more. But it is gone.
      await scene.launch({ ahead: -2 * DAY });
      await scene.connect();
      await scene.catchUp();
      await heard(scene, ['ch2']);
      check(
        !(await scene.world.chapters()).includes('ch1'),
        'It still has a chapter that the player reached more than 30 days ago. Delete it on the ' +
          'device when it is that old, also without a connection (Privacy Policy 9.3).',
      );
    },
  },
  {
    id: 'badge',
    title: 'A creator copy shows the badge, and flashes when a sale comes in',
    async run(scene) {
      const { world } = scene;
      const polls = () => scene.sent('getCreatorBadgeEvents');
      await scene.begin('creator');
      await scene.activate();
      await scene.launch();
      await scene.play();
      shows(scene);
      await scene.do('show_badge', { visible: false });
      check(!scene.screen.badge, 'It shows the badge in a cutscene.');
      await scene.do('show_badge', { visible: true });
      shows(scene);
      await scene.pass(5 * MINUTE);
      check(polls().length === 0, 'It asks for sales, and `sale_flash` is off.');

      await world.setBadge({ enabled: true, saleFlash: true });
      await world.sell();
      await scene.launch();
      await scene.play();
      check(
        (await flashes(scene, 5 * MINUTE)) === 0,
        'It flashes for a sale from before the game was started.',
      );
      check(polls().length >= 8, 'It does not ask for sales every `interval` seconds.');
      check(
        gaps(polls()).every((gap) => gap >= 30),
        'It asks for sales more often than every `interval` seconds.',
      );
      const cursors = polls().map(({ query, answer }) => ({
        since: query.since,
        given: (answer?.body as { cursor?: string } | undefined)?.cursor,
      }));
      check(
        cursors.every(({ since }, i) => since === cursors[i - 1]?.given),
        'It does not send back the `cursor` of the last answer as `since`, and none at first.',
      );
      await world.sell();
      await world.sell();
      check(
        (await flashes(scene, 2 * MINUTE)) === 1,
        'It does not flash once for an answer that has sales in it, however many they are.',
      );
      await scene.do('reduce_flashing', { on: true });
      await world.sell();
      check(
        (await flashes(scene, 2 * MINUTE)) === 0,
        "It flashes though the game's own option for less flashing is on (Game Licence 11.3).",
      );
      await scene.do('show_badge', { visible: false });
      const asked = polls().length;
      await scene.pass(5 * MINUTE);
      check(polls().length === asked, 'It asks for sales while the badge is hidden.');

      await scene.quit();
      await scene.disconnect();
      await scene.launch();
      await scene.play();
      shows(scene);

      // Other words, and then the streamer switches it off while the game is left open.
      await scene.quit();
      await scene.connect();
      const others = { ...scene.given('getCreatorBadge'), ...OTHER_WORDS };
      scene.wire.break(
        { kind: 'answer', status: 200, body: others },
        { on: 'getCreatorBadge', times: 1 },
      );
      await scene.launch();
      await scene.play();
      shows(scene, OTHER_WORDS);
      await world.setBadge({ enabled: false, saleFlash: true });
      await scene.sleep(25 * HOUR);
      await scene.pass(2 * MINUTE);
      check(
        !scene.screen.badge,
        'It does not read the badge settings again when it has renewed its licence token. The ' +
          'streamer has switched the badge off.',
      );

      await scene.begin('purchase');
      await scene.activate();
      await scene.launch();
      await scene.play();
      await scene.pass(5 * MINUTE);
      check(!scene.screen.badge, 'It shows a badge in a copy that somebody bought.');
      check(
        scene.sent('getCreatorBadge').length + polls().length === 0,
        'It asks for the badge under a `purchase` licence.',
      );
    },
  },
];

/** The server has heard of these chapters, and of each of them once. */
async function heard(scene: Scene, reached: readonly string[]): Promise<void> {
  const chapters = await scene.world.chapters();
  for (const chapter of reached) {
    const times = chapters.filter((one) => one === chapter).length;
    check(times > 0, `The server does not hear of \`${chapter}\`, which the player has reached.`);
    check(
      times === 1,
      `It sends \`${chapter}\` twice, as two events. The \`event_id\` stays the same until an ` +
        'answer arrives.',
    );
  }
}

type Words = Pick<BadgeSettings, 'text' | 'label' | 'code' | 'site' | 'tag'>;

const OTHER_WORDS: Words = {
  text: 'Creator code NOOR_7 - games.example',
  label: 'Creator code',
  code: 'NOOR_7',
  site: 'games.example',
  tag: 'PAID LINK',
};

/** The badge is on the screen, with these words, or else those that the server gave last. */
function shows(scene: Scene, words: Words | undefined = scene.given('getCreatorBadge')): void {
  const { badge } = scene.screen;
  check(words && badge, 'It does not show the badge under a creator licence.');
  check(
    [words.label, words.code ?? '', words.site].every((part) => badge.text.includes(part)),
    `It does not show the words of the answer in the badge: \`${words.text}\`.`,
  );
  check(badge.tag === words.tag, `It does not show the tag \`${words.tag}\` with the badge.`);
}

/** How many times the badge flashes in this time. */
async function flashes(scene: Scene, seconds: number): Promise<number> {
  let count = 0;
  for (let passed = 0; passed < seconds; passed += 5) {
    await scene.pass(5);
    if (scene.screen.badge?.flashed) count += 1;
  }
  return count;
}
