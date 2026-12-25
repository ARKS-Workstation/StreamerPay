import { check } from '../rules';
import { gaps, letters, type Scene } from '../scene';
import { refusal } from '../wire';
import type { Scenario } from './index';

/** Activating a game on a device (plan 8.2, RFC 8628; Game Licence 4). */
export const activation: Scenario[] = [
  {
    id: 'activation',
    title: 'A new install is activated, and stays activated',
    async run(scene) {
      await scene.begin();
      check(!scene.screen.may_play, 'It lets somebody play before the game is activated.');

      await scene.do('activate', {});
      const codes = scene.given('createDeviceCode');
      check(codes, 'It asks for no device code when the player wants to activate it.');
      const { eula, activation: early } = scene.screen;
      check(
        eula?.version === codes.eula.version && eula.url === codes.eula.url,
        'It does not show the licence agreement that `eula` names.',
      );
      check(!early, 'It shows the user code before the player accepts the licence agreement.');
      await scene.pass(10, 5);
      check(
        scene.sent('exchangeDeviceCode').every(({ body }) => body.eula_version === undefined),
        'It says that the player has accepted the licence agreement, and they have not.',
      );

      await scene.do('accept_eula', {});
      const { activation: shown } = scene.screen;
      check(
        letters(shown?.user_code) === codes.user_code,
        'It does not show the user code once the player has accepted the licence agreement.',
      );
      check(
        shown?.verification_uri === codes.verification_uri,
        'It does not show the address in `verification_uri`.',
      );
      const before = scene.sent('exchangeDeviceCode').length;
      await scene.pass(20, 1);
      const polls = scene.sent('exchangeDeviceCode').slice(before);
      check(polls.length >= 3, 'It does not poll every `interval` seconds while it waits.');
      check(
        gaps(polls).every((gap) => gap >= codes.interval),
        'It polls more often than every `interval` seconds.',
      );
      check(
        polls.every(({ body }) => body.eula_version === codes.eula.version),
        'It does not send the version of the licence agreement that the player accepted.',
      );
      check(oneKey(polls), 'It does not send the same `Idempotency-Key` with each poll of a code.');
      check(!scene.screen.may_play, 'It lets somebody play before the activation is approved.');

      await scene.world.approve(codes.user_code);
      await scene.pass(10, 1);
      const { may_play, licence, activation: late } = scene.screen;
      check(may_play, 'It does not let the player play once the activation is approved.');
      check(licence?.kind === 'purchase', 'It does not say which kind of licence it holds.');
      check(!late, 'It still shows the user code when it has its licence.');
      const polled = scene.sent('exchangeDeviceCode').length;
      await scene.pass(60);
      check(
        scene.sent('exchangeDeviceCode').length === polled,
        'It goes on polling when it has its licence.',
      );

      await scene.launch();
      check(scene.screen.may_play, 'It has lost its licence when it starts again.');
      check(once(scene), 'It activates itself again though it has a licence.');
    },
  },
  {
    id: 'activation-slow-down',
    title: 'It polls more slowly for good when the server says so',
    async run(scene) {
      await scene.begin();
      const { user_code, interval } = await scene.showCode();
      scene.wire.break(refusal('slow_down', interval + 5), { on: 'exchangeDeviceCode', times: 1 });
      await scene.pass(60, 1);
      const polls = scene.sent('exchangeDeviceCode');
      const slower = polls.slice(polls.findIndex(({ fault }) => fault === 'answer'));
      check(slower.length >= 4, 'It stops polling when it is told to slow down.');
      check(
        gaps(slower).every((gap) => gap >= interval + 5),
        'It does not add 5 seconds to its interval, for this and every later poll, on `slow_down`.',
      );
      await scene.world.approve(user_code);
      await scene.pass(20, 1);
      check(scene.screen.may_play, 'It does not get its licence after a `slow_down`.');
    },
  },
  {
    id: 'activation-lost-answer',
    title: 'It gets its licence though the answer with it was lost',
    async run(scene) {
      await scene.begin();
      const { user_code } = await scene.showCode();
      await scene.world.approve(user_code);
      scene.wire.break({ kind: 'lost_answer' }, { on: 'exchangeDeviceCode', times: 1 });
      await scene.pass(60, 1);
      check(
        scene.screen.may_play && once(scene),
        'When the answer with the licence is lost, it does not get it by polling again. The same ' +
          'poll with the same `Idempotency-Key` gets the same answer.',
      );
    },
  },
  {
    id: 'activation-ends',
    title: 'It lets the player start again when an activation comes to nothing',
    async run(scene) {
      await scene.begin();
      const refused = await scene.showCode();
      await scene.world.turnDown(refused.user_code);
      await scene.pass(10, 1);
      check(!shows(scene, refused), 'It still shows a user code that was turned down.');
      const polls = () => scene.sent('exchangeDeviceCode').map(({ body }) => body.device_code);
      const polled = polls().filter((code) => code === refused.device_code).length;
      await scene.pass(60, 5);
      check(
        polls().filter((code) => code === refused.device_code).length === polled,
        'It goes on polling after `access_denied`.',
      );
      check(!scene.screen.may_play, 'It lets somebody play whose activation was turned down.');

      const expired = await scene.showCode();
      check(expired.user_code !== refused.user_code, 'It does not ask for a new code.');
      await scene.sleep(expired.expires_in);
      await scene.pass(30, 5);
      check(!shows(scene, expired), 'It still shows a user code that has expired.');
      check(
        scene.screen.activation,
        'It does not show a new user code when the last one has expired (Buyer Terms 10.2).',
      );

      // The licence agreement changes while the code waits.
      const outdated = await scene.showCode();
      await scene.world.changeEula('2.0.0');
      await scene.pass(30, 5);
      check(!shows(scene, outdated), 'It still waits for a code after `eula_outdated`.');
      await scene.do('activate', {});
      check(
        scene.screen.eula?.version === '2.0.0',
        'It does not ask the player to accept a newer licence agreement when it activates again.',
      );
      await scene.activate();
    },
  },
];

const once = (scene: Scene): boolean => scene.sent('createDeviceCode').length === 1;

const shows = ({ screen }: Scene, { user_code }: { user_code: string }): boolean =>
  letters(screen.activation?.user_code) === user_code;

const oneKey = (requests: readonly { headers: Record<string, string> }[]): boolean => {
  const [first, ...rest] = requests.map(({ headers }) => headers['idempotency-key']);
  return first !== undefined && rest.every((key) => key === first);
};
