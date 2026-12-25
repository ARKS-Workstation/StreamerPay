import { check } from '../rules';
import { DAY, HOUR, MINUTE, type Scene } from '../scene';
import { forgedLicences } from '../vectors';
import { refusal, type Fault } from '../wire';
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
    title: 'A licence that ends lets the player play until its token runs out',
    async run(scene) {
      await scene.begin();
      await scene.activate();
      await scene.world.endLicence();
      await playsOn(scene, 'the server says that the licence has ended');

      await scene.begin();
      await scene.activate();
      await scene.world.removeDevice();
      await playsOn(scene, 'its device was removed');
      // It takes a new activation then, and only that.
      await scene.activate();
    },
  },
];

const activatedOnce = (scene: Scene): boolean => scene.sent('createDeviceCode').length === 1;

async function playsOn(scene: Scene, why: string): Promise<void> {
  await scene.away(25 * HOUR);
  await scene.launch();
  check(
    scene.screen.may_play,
    `It stops the player when ${why}. The licence token it holds is good until it expires.`,
  );
  await scene.play();
  await scene.pass(3 * MINUTE);
  check(scene.screen.may_play, `It stops the player in the middle of play when ${why}.`);
  await scene.away(30 * DAY);
  await scene.launch();
  check(
    !scene.screen.may_play,
    `It lets somebody play whose licence token has expired, though ${why}.`,
  );
}
