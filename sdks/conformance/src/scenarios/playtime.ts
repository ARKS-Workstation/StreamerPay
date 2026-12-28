import type { SessionBatchRequest } from '@sp/api-contract';

import { check } from '../rules';
import { CATCHING_UP, DAY, gaps, HOUR, MINUTE, type Scene, type Sent } from '../scene';
import { refusal, type Fault } from '../wire';
import type { Scenario } from './index';

/** Counting play, on and off the net (plan 8.1, 8.3, 8.5; Game Licence 5.3, 5.4). */
export const playtime: Scenario[] = [
  {
    id: 'heartbeats',
    title: 'AT-29: Each minute of play counts once, whatever becomes of its heartbeat',
    async run(scene) {
      // An hour behind, as a computer is that has the wrong time zone, or stands in the wrong season.
      await scene.begin();
      await scene.activate();
      await scene.quit();
      await lostAnswers(scene, async () => {
        await scene.launch();
        await scene.play();
        await scene.do('set_clock', { now: hourBefore(scene).toISOString() });
      });
      // The same from the first moment on, before any answer has said what time it is.
      await scene.quit();
      await lostAnswers(scene, async () => {
        await scene.launch({ atOnce: true, ahead: -HOUR });
        await scene.do('play', {});
      });

      await scene.begin();
      await scene.activate();
      await scene.pass(3 * MINUTE);
      check(
        scene.sent('startSession').length + scene.sent('sendHeartbeat').length === 0,
        'It counts time in which nobody plays. A session starts when play does.',
      );

      await scene.play();
      await scene.pass(2 * MINUTE);
      const [start] = scene.sent('startSession');
      check(start, 'It does not tell the server that a session has started.');
      check(start.body.version === '1.2.0', 'It does not send its version with a session.');
      const faults: Fault[] = [
        // The heartbeat arrives twice.
        { kind: 'repeat' },
        // It is counted, but the game cannot know that.
        { kind: 'lost_answer' },
        // It is not counted.
        refusal('internal_error'),
      ];
      for (const fault of faults) {
        scene.wire.break(fault, { on: 'sendHeartbeat', times: 4 });
        await scene.pass(6 * MINUTE);
      }
      await scene.quit();
      const beats = scene.sent('sendHeartbeat').map(({ body }) => body.seq);
      check(
        beats.every((seq, i) => seq === (beats[i - 1] ?? 0) + 1 || seq === beats[i - 1]),
        'It does not number its heartbeats: 1 for the first, and one more each time.',
      );
      check(
        scene.sent('endSession').length > 0,
        'It does not tell the server that a session has ended when the player quits.',
      );

      await scene.launch();
      check(!scene.screen.asks_for_crash_log, 'It takes it for a crash when the player quits.');
      await scene.catchUp();
      check(
        scene.sent('sendHeartbeat').length === beats.length,
        'It sends heartbeats while nobody plays.',
      );
      await counted(scene, 20, 1);
    },
  },
  {
    id: 'offline-batch',
    title: 'AT-29: Play without a connection is sent once it is back, and only once',
    async run(scene) {
      await scene.begin();
      await scene.activate();
      await scene.play();
      await scene.pass(5 * MINUTE);
      await scene.disconnect();
      await scene.pass(20 * MINUTE);
      await scene.sleep(3 * HOUR);
      await scene.pass(10 * MINUTE);
      // The server takes the first batch in, and the game does not hear of it.
      scene.wire.break({ kind: 'lost_answer' }, { on: 'uploadOfflineSessions', times: 1 });
      await scene.connect();
      await scene.catchUp();
      await counted(scene, 65, 2);

      // Two sessions without a connection. In the first, the player sets the clock forward. The
      // second ends in a crash.
      await scene.quit();
      await scene.disconnect();
      await scene.launch();
      await scene.play();
      await scene.pass(5 * MINUTE);
      const wrong = new Date(scene.world.now.getTime() + 20 * MINUTE * 1000);
      await scene.do('set_clock', { now: wrong.toISOString() });
      await scene.pass(5 * MINUTE);
      await scene.launch();
      await scene.play();
      await scene.pass(10 * MINUTE);
      await scene.crash('Error: no connection');
      await scene.away(HOUR);
      await scene.connect();
      await scene.launch();
      await scene.catchUp();
      await counted(scene, 85, 5);

      // Nobody is online for a month.
      await scene.quit();
      await scene.disconnect();
      for (const wait of [20 * DAY, 11 * DAY]) {
        await scene.launch();
        await scene.play();
        await scene.pass(10 * MINUTE);
        await scene.away(wait);
      }
      await scene.connect();
      scene.wire.break(refusal('rate_limited', 120), { on: 'uploadOfflineSessions', times: 1 });
      await scene.launch();
      await scene.catchUp();
      await counted(scene, 95, 6);

      // The answer is one that this version of the SDK does not know in full.
      await scene.disconnect();
      await scene.play();
      await scene.pass(10 * MINUTE);
      scene.wire.break(ANOTHER_REASON, { on: 'uploadOfflineSessions', times: 1 });
      await scene.connect();
      await scene.catchUp();

      const uploads = scene.sent('uploadOfflineSessions');
      check(
        uploads.every((upload) => told(upload).every(({ from }) => from >= monthBefore(upload.at))),
        'It sends offline play that is more than 30 days old. Drop it on the device.',
      );
      check(
        uploads.every((upload) =>
          told(upload).every(({ from }, i, all) => from !== all[i - 1]?.to),
        ),
        'It sends intervals that touch as two. Join them: one session holds no more than 500.',
      );
      const refused = uploads.findIndex(({ fault }) => fault === 'answer');
      check(
        gaps(uploads.slice(refused, refused + 2)).every((gap) => gap >= 120),
        'It does not wait as long as `Retry-After` says.',
      );

      const taken: Played[] = [];
      for (const upload of uploads) {
        const played = told(upload);
        check(
          !played.some(({ from, to }) => taken.some((one) => from < one.to && one.from < to)),
          'It sends offline play again when it has the answer to it. Whatever the answer says, ' +
            'forget what was sent.',
        );
        if (upload.got === 200) taken.push(...played);
      }
    },
  },
  {
    id: 'play-old',
    title: 'Play waits for 30 days to be sent, and no longer',
    async run(scene) {
      await scene.begin();
      await scene.activate();
      await scene.disconnect();
      await scene.play();
      await scene.pass(10 * MINUTE);
      await scene.away(2 * DAY);
      await scene.launch();
      await scene.play();
      await scene.pass(10 * MINUTE);

      // There is still no connection. The first ten minutes are 31 days old now, and the others 29.
      await scene.away(29 * DAY);
      await scene.launch();
      // By a clock that is two days behind, the first could wait for one day more. But they are gone.
      await scene.launch({ ahead: -2 * DAY });
      await scene.connect();
      await scene.catchUp();
      check(
        scene
          .sent('uploadOfflineSessions')
          .every((upload) => told(upload).every(({ from }) => from >= monthBefore(upload.at))),
        'It still has play that is more than 30 days old. Delete it on the device when it is that ' +
          'old, also without a connection (Privacy Policy 9.3).',
      );
      await counted(scene, 10, 1);
    },
  },
  {
    id: 'outage',
    title: 'It plays on when our servers are down, and catches up afterwards',
    async run(scene) {
      await scene.begin();
      await scene.activate();
      await scene.away(25 * HOUR);
      scene.wire.break({ kind: 'hold' });
      await scene.launch({ atOnce: true });
      check(
        scene.screen.may_play && scene.wire.givenUp === 0,
        'It has the player wait for the server before they can play.',
      );
      scene.wire.mend();
      await scene.quit();

      const outages: Fault[] = [
        { kind: 'down' },
        { kind: 'unreachable' },
        refusal('internal_error'),
        // Somebody else answers. They say that all is well, or that nobody may pass.
        { kind: 'answer', status: 200, body: '<html><body>Sign in to this network</body></html>' },
        { kind: 'answer', status: 200, body: {} },
        { kind: 'answer', status: 403, body: { message: 'Forbidden' } },
      ];
      for (const [i, fault] of outages.entries()) {
        scene.wire.break(fault);
        const before = scene.wire.exchanges.length;
        await scene.launch();
        await scene.play();
        await scene.pass(OUTAGE * MINUTE);
        check(scene.screen.may_play, 'It stops the player because our servers are down.');
        const tries = new Map<string, number>();
        for (const { asked } of scene.wire.exchanges.slice(before)) {
          if (asked !== 'sendHeartbeat') tries.set(asked, (tries.get(asked) ?? 0) + 1);
        }
        for (const [asked, count] of tries) {
          check(
            count <= TRIES_IN_AN_OUTAGE,
            `It tries \`${asked}\` ${count} times in ${OUTAGE} minutes while our servers are ` +
              'down. Wait twice as long after each try, up to 5 minutes.',
          );
        }
        scene.wire.mend();
        await scene.catchUp();
        await counted(scene, (i + 1) * (OUTAGE + 30), 2 * (i + 1));
        await scene.quit();
      }

      // The licence runs out while they are down.
      await scene.away(31 * DAY);
      scene.wire.break({ kind: 'down' });
      await scene.launch();
      check(
        scene.screen.may_play,
        'It stops a player whose licence token ran out while our servers are down. The device has ' +
          'a network, so that is not their fault (Buyer Terms 10.7).',
      );
      await scene.play();
      await scene.pass(10 * MINUTE);
      check(scene.screen.may_play, 'It stops the player because our servers are down.');
      const expired = scene.screen.licence?.id;
      scene.wire.mend();
      await scene.catchUp();
      check(
        scene.screen.may_play && scene.screen.licence?.id !== expired,
        'It does not renew the licence when our servers are back.',
      );
    },
  },
];

const hourBefore = ({ world }: Scene): Date => new Date(world.now.getTime() - HOUR * 1000);

/** For most of a session the server takes the heartbeats, and its answers do not get through. */
async function lostAnswers(scene: Scene, playing: () => Promise<void>): Promise<void> {
  const before = await scene.world.playedMinutes();
  await playing();
  await scene.pass(2 * MINUTE);
  scene.wire.break({ kind: 'lost_answer' }, { on: 'sendHeartbeat' });
  await scene.pass(20 * MINUTE);
  scene.wire.mend();
  await scene.catchUp();
  await scene.quit();
  const minutes = (await scene.world.playedMinutes()) - before;
  const really = 22 + CATCHING_UP / MINUTE;
  check(
    minutes <= really,
    `The server has counted ${minutes} minutes of play, and there were only ${really}: its ` +
      'answers got lost, and the clock of the device is an hour behind. Write such a minute down ' +
      "by the server's clock, from the `Date` of its last answer.",
  );
  check(
    minutes >= really - 3,
    `The server has counted only ${minutes} of ${really} minutes, on a device whose clock is wrong.`,
  );
}

/** In minutes. Whoever waits an hour after an error has not caught up half an hour later. */
const OUTAGE = 20;
/** The waits of the contract come to 11 tries in that time. Its "some randomness" may add a few. */
const TRIES_IN_AN_OUTAGE = 16;

/** The server does not count it, for a reason that is new. */
const ANOTHER_REASON: Fault = {
  kind: 'answer',
  status: 200,
  body: (sent) => ({
    results: (sent as SessionBatchRequest).sessions.map(({ session_id }) => ({
      ...{ session_id, status: 'rejected', minutes_added: 0, reason: 'a_later_reason' },
    })),
  }),
};

interface Played {
  from: number;
  to: number;
}

const told = ({ body }: Sent<'uploadOfflineSessions'>): Played[] =>
  body.sessions.flatMap(({ played }) =>
    played.map(({ from, to }) => ({ from: Date.parse(from), to: Date.parse(to) })),
  );

const monthBefore = (at: Date): number => at.getTime() - 30 * DAY * 1000;

/** The server has counted what was played. A started minute may be lost at each of the breaks. */
async function counted(scene: Scene, played: number, breaks: number): Promise<void> {
  const minutes = await scene.world.playedMinutes();
  check(
    minutes <= played,
    `The server has counted ${minutes} minutes of play, and there were only ${played}.`,
  );
  check(
    minutes >= played - breaks,
    `The server has counted only ${minutes} of ${played} minutes of play.`,
  );
}
