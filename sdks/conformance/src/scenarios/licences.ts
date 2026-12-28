import { GAME_OPERATIONS } from '@sp/api-contract';

import { check } from '../rules';
import { DAY, HOUR, MINUTE, type Scene } from '../scene';
import { forgedLicences } from '../vectors';
import { refusal, type Asked, type Fault } from '../wire';
import type { Scenario } from './index';

/** The licence token and how it is renewed (plan 8.3, P11; Game Licence 5, Buyer Terms 10). */
export const licences: Scenario[] = [
  {
    id: 'offline-token',
    title: 'An activated game plays without a connection until its licence token runs out',
    async run(scene) {
      await scene.begin();
      await scene.activate();
      await scene.away(2 * DAY);
      await scene.disconnect();
      const { may_play, go_online } = await scene.launch({ atOnce: true });
      check(
        may_play,
        'It does not let the player play without a connection. Its licence token is good for 30 ' +
          'days, and that is for the game to check, not for the server.',
      );
      check(
        !go_online,
        'It asks the player to go online, and the licence token is good for 28 days more.',
      );
      await scene.play();
      await scene.pass(3 * MINUTE);

      await scene.away(27 * DAY + 12 * HOUR);
      await scene.launch();
      check(scene.screen.may_play, 'It stops the player before the licence token has run out.');
      check(
        scene.screen.go_online,
        'It does not ask the player to go online once, and the licence token runs out in 12 hours.',
      );

      await scene.away(DAY);
      await scene.launch();
      check(
        !scene.screen.may_play,
        'It lets somebody play without a connection when the licence token has run out.',
      );
      check(scene.screen.go_online, 'It does not say that the player has to go online once.');

      await scene.connect();
      await scene.pass(2 * MINUTE);
      check(
        scene.screen.may_play && !scene.screen.go_online,
        'It does not renew the licence when the connection is back.',
      );
      check(activatedOnce(scene), 'It has the player activate again, and it could have renewed.');
    },
  },
  {
    id: 'renewal',
    title: 'It renews its licence in the background, once a day at most',
    async run(scene) {
      await scene.begin();
      await scene.activate();
      const renewals = () => scene.sent('refreshLicence');
      const held = () => {
        const { licence } = scene.screen;
        check(licence, 'It does not say which licence token it goes by.');
        return licence.id;
      };
      const first = held();
      await scene.away(23 * HOUR);
      await scene.launch();
      check(renewals().length === 0, 'It renews a licence token that is less than 24 hours old.');
      await scene.away(2 * HOUR);
      await scene.launch();
      check(renewals().length === 1, 'It does not renew a licence token that is 25 hours old.');
      check(held() !== first, 'It does not go by the licence token that it got.');

      await scene.sleep(25 * HOUR);
      await scene.pass(2 * MINUTE);
      check(renewals().length === 2, 'It does not renew its licence while it is left open.');
      const [one, two] = renewals().map(({ body, answer }) => ({
        used: body.refresh_token,
        given: (answer?.body as { refresh_token?: string } | undefined)?.refresh_token,
      }));
      check(
        two?.used === one?.given,
        'It does not use the refresh token that came with the last licence token.',
      );

      const third = held();
      await scene.away(25 * HOUR);
      scene.wire.break({ kind: 'lost_answer' }, { on: 'refreshLicence', times: 1 });
      await scene.launch();
      check(scene.screen.may_play, 'It stops the player when a renewal fails.');
      await scene.launch();
      check(
        held() !== third && activatedOnce(scene),
        'After the answer to a renewal was lost, it does not ask again with the refresh token it ' +
          'has. That one works until the next is used.',
      );

      // The server no longer takes a token that is still good, as when its key has got out.
      for (const code of ['licence_invalid', 'licence_expired', 'licence_revoked'] as const) {
        const before = held();
        scene.wire.break(refusal(code), { on: 'getManifest', times: 1 });
        await scene.launch();
        check(
          held() !== before && activatedOnce(scene),
          `It does not renew its licence token when a request gets \`${code}\`.`,
        );
        await scene.catchUp();
        check(
          scene.sent('getManifest').at(-1)?.answer,
          `It does not repeat a request that got \`${code}\`, and it has another token now.`,
        );
      }

      // No reason to give anything up: a code from after this version was made, and a payment that
      // is disputed, which can end well.
      const later = { code: 'a_later_code', message: 'Later.', requestId: 'conformance' };
      const notNow: [Fault, string][] = [
        [{ kind: 'answer', status: 400, body: { error: later } }, 'a code that it does not know'],
        [refusal('licence_suspended'), '`licence_suspended`'],
      ];
      for (const [fault, code] of notNow) {
        const before = held();
        await scene.away(25 * HOUR);
        const mend = scene.wire.break(fault, { on: 'refreshLicence' });
        await scene.launch();
        check(
          scene.screen.may_play && held() === before,
          `It gives up its licence token over ${code}.`,
        );
        mend();
        await scene.launch();
        check(
          held() !== before && activatedOnce(scene),
          `It does not renew its licence later, after ${code}.`,
        );
      }
      check(
        renewals().every(({ code }) => code !== 'invalid_grant'),
        'It sends a refresh token that no longer works.',
      );
    },
  },
  {
    id: 'forged-licence',
    title: 'It refuses a licence token that is not ours, and keeps the one it has',
    async run(scene) {
      await scene.begin();
      await scene.activate();
      const held = scene.screen.licence?.id;
      const [{ body } = { body: null }] = scene.sent('exchangeDeviceCode');
      await scene.away(25 * HOUR);
      const forged = forgedLicences(scene.keys, {
        now: scene.world.now,
        installId: body?.install_id ?? '',
      });
      for (const { name, jwt_parts } of forged) {
        scene.wire.mend();
        const answer = {
          token_type: 'Bearer',
          licence_token: jwt_parts.join('.'),
          expires_in: 30 * DAY,
          refresh_token: 'conformance.not-a-refresh-token',
        };
        scene.wire.break({ kind: 'answer', status: 200, body: answer }, { on: 'refreshLicence' });
        await scene.launch();
        const { licence, may_play } = scene.screen;
        check(
          licence?.id === held && may_play,
          `It takes a licence token it must refuse: ${name}.`,
        );
      }
      check(
        scene.sent('refreshLicence').length >= forged.length,
        'It does not try to renew a licence token that is 25 hours old at each start.',
      );
      scene.wire.mend();
      await scene.launch();
      check(
        scene.screen.licence?.id !== held && activatedOnce(scene),
        'It takes the refresh token out of an answer whose licence token it has refused.',
      );
    },
  },
  {
    id: 'licence-ends',
    title: 'When a licence ends, the session that is running is the last one',
    async run(scene) {
      await scene.begin();
      await scene.activate();
      await scene.world.publish({ version: '1.3.0', manifestSeq: 1 });
      await scene.launch();
      await scene.play();
      await scene.world.endLicence();
      await lastSession(scene, 'the server has said that the licence has ended');

      // The refund did not get through, so the copy is back, and nobody has to do anything.
      await scene.world.restoreLicence();
      await scene.launch();
      check(
        scene.screen.may_play && activatedOnce(scene),
        'It has the player activate the game again when a licence that had ended is back. Keep ' +
          'the refresh token after `licence_ended`, and try it at each start.',
      );

      // It ends while the game is closed. The next start is told of it.
      await scene.world.endLicence();
      await scene.away(25 * HOUR);
      await scene.launch();
      await scene.launch();
      check(!scene.screen.may_play, plays('the server has said that the licence has ended'));
      const tries = scene.sent('refreshLicence').length;
      await scene.pass(30 * MINUTE);
      check(
        scene.sent('refreshLicence').length === tries,
        'It goes on asking for a licence that has ended. One try at each start is enough.',
      );

      await scene.begin();
      await scene.activate();
      await scene.launch();
      await scene.play();
      await scene.world.removeDevice();
      await lastSession(scene, 'its device was removed');
      // It takes a new activation then, and only that. It is the same install as before, and what it
      // was played without a connection still counts.
      const [first] = scene.sent('createDeviceCode');
      await scene.activate();
      check(
        scene.sent('createDeviceCode').at(-1)?.body.install_id === first?.body.install_id,
        'It makes a new install ID when its device was removed. What was played under the old one ' +
          'and waits to be sent is lost then.',
      );
    },
  },
  {
    id: 'licence-returns',
    title: 'A licence that comes back by itself ends the activation that was to replace it',
    async run(scene) {
      await scene.begin();
      await scene.activate();
      await scene.world.endLicence();
      await scene.away(25 * HOUR);
      await scene.launch();

      // The refund did not get through, so the copy is back. The first renewals get no answer, and
      // the player does not wait for the next.
      await scene.world.restoreLicence();
      const mend = scene.wire.break({ kind: 'unreachable' }, { on: 'refreshLicence' });
      await scene.launch();
      const { expires_in } = await scene.showCode();
      mend();
      await scene.catchUp();
      check(scene.screen.may_play, 'It does not try to renew its licence while it shows a code.');
      check(!scene.screen.activation, 'It still shows a user code when its licence is back.');
      const requests = () =>
        scene.sent('createDeviceCode').length + scene.sent('exchangeDeviceCode').length;
      const before = requests();
      await scene.pass(expires_in + MINUTE);
      check(
        requests() === before,
        'It goes on with an activation when its licence is back. It would do so until it quits.',
      );
    },
  },
  {
    id: 'licence-stays',
    title: 'Nothing but the end of a licence takes it away before its token runs out',
    async run(scene) {
      // Refunded, and the device has no connection: it cannot know (Buyer Terms 15.12).
      await scene.begin();
      await scene.activate();
      await scene.disconnect();
      await scene.world.endLicence();
      await playsOn(scene, 'the licence has ended, which it cannot know without a connection');

      // The account was deleted: its records are gone, and the player keeps the 30 days (21.2).
      await scene.begin('creator');
      await scene.activate();
      await scene.launch();
      await scene.play();
      check(scene.screen.badge, 'It does not show the badge under a creator licence.');
      await scene.quit();
      const licensed: Asked[] = [
        'getManifest',
        'startSession',
        'sendHeartbeat',
        'endSession',
        'uploadOfflineSessions',
        'getCreatorBadge',
        'getCreatorBadgeEvents',
      ];
      scene.wire.break(refusal('licence_invalid'), { on: licensed });
      scene.wire.break(refusal('invalid_grant'), { on: 'refreshLicence' });
      await playsOn(
        scene,
        'the account was deleted (`licence_invalid`, then `invalid_grant`)',
        () =>
          check(
            !scene.screen.badge,
            'It goes on showing the badge of a streamer whose account is gone (Creator Terms 30.3).',
          ),
      );
    },
  },
  {
    id: 'copied-install',
    title: 'Two computers with one install become two devices',
    async run(scene) {
      await scene.begin();
      await scene.activate();
      const [{ body: asked, answer } = { body: null, answer: null }] = scene
        .sent('exchangeDeviceCode')
        .slice(-1);
      const installId = asked?.install_id ?? '';
      // The player moves to a new computer with everything that is on this one, and plays on there.
      let token = (answer?.body as { refresh_token?: string } | undefined)?.refresh_token ?? '';
      for (let day = 0; day < 2; day += 1) {
        await scene.away(25 * HOUR);
        token = await renewsElsewhere(scene, installId, token);
      }

      // Then they start the old one again.
      await scene.launch();
      check(
        scene.sent('refreshLicence').at(-1)?.code === 'refresh_token_reused',
        'It does not renew a licence token that is two days old.',
      );
      await scene.launch();
      check(!scene.screen.may_play, plays('another computer uses a copy of it'));
      await scene.activate();
      const own = scene.sent('createDeviceCode').at(-1)?.body.install_id;
      check(
        own !== undefined && own.toLowerCase() !== installId.toLowerCase(),
        'After `refresh_token_reused` it activates with the install ID that the other computer has ' +
          'as well. Then the two end each other’s tokens for ever. Make a new one.',
      );
      await scene.launch();
      check(scene.screen.may_play, 'It has lost its licence when it starts again.');
    },
  },
];

const activatedOnce = (scene: Scene): boolean => scene.sent('createDeviceCode').length === 1;

const plays = (why: string): string =>
  `It lets somebody start the game when ${why}. Forget the licence token once the session is over.`;

/** Somebody is playing when the game is told that it is over. They may finish, and that is all. */
async function lastSession(scene: Scene, why: string): Promise<void> {
  await scene.pass(10 * MINUTE);
  check(
    scene.screen.may_play,
    `It stops the player in the middle of play when ${why}. Let them finish the session.`,
  );
  check(
    scene.screen.licence_over,
    `It does not tell the player that this session is the last one, though ${why}.`,
  );
  await scene.launch({ atOnce: true });
  check(!scene.screen.may_play, plays(why));
}

/** It lets the player play until the licence token runs out, and no longer. */
async function playsOn(scene: Scene, why: string, seen: () => void = () => {}): Promise<void> {
  await scene.away(25 * HOUR);
  await scene.launch();
  await scene.launch();
  check(
    scene.screen.may_play,
    `It stops the player when ${why}. The licence token it holds is good until it expires.`,
  );
  await scene.play();
  await scene.pass(3 * MINUTE);
  check(scene.screen.may_play, `It stops the player in the middle of play when ${why}.`);
  seen();
  await scene.away(30 * DAY);
  await scene.launch();
  check(
    !scene.screen.may_play,
    `It lets somebody play whose licence token has expired, though ${why}.`,
  );
}

/** Another computer goes on with a copy of the install. Gives the refresh token it gets. */
async function renewsElsewhere(
  { world }: Scene,
  install_id: string,
  refresh_token: string,
): Promise<string> {
  const { path, method } = GAME_OPERATIONS.refreshLicence;
  const body = Buffer.from(JSON.stringify({ refresh_token, install_id }));
  const headers = { 'content-type': 'application/json', 'content-length': String(body.length) };
  const answer = await world.answer({ method, path, headers, body });
  const said = JSON.parse(answer.body.toString('utf8')) as { refresh_token?: string };
  if (!said.refresh_token) throw new Error(`the other computer got ${answer.status}`);
  return said.refresh_token;
}
