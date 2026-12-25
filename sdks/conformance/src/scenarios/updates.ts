import type { SignedManifest } from '@sp/api-contract';

import { check } from '../rules';
import { MINUTE, type Scene } from '../scene';
import { buildVectors, testManifest } from '../vectors';
import type { Scenario } from './index';

/** Checking for a new version (plan 8.4, T59, P12; Game Licence 6). */
export const updates: Scenario[] = [
  {
    id: 'update',
    title: 'It offers a new version, and the player decides',
    async run(scene) {
      const { world } = scene;
      const offered = async (build: { version?: string } = {}) =>
        (await scene.launch(build)).update;
      await scene.begin();
      await scene.activate();
      check(!(await offered()), 'It offers an update, and nothing is published.');

      await world.publish({ version: '1.3.0', manifestSeq: 1, notes: 'Chapter 3 is here.' });
      const first = await offered();
      check(first?.version === '1.3.0', 'It does not offer the version that was published.');
      check(first.notes === 'Chapter 3 is here.', 'It does not show the notes of the release.');
      check(
        !first.required && scene.screen.may_play,
        'It stops the player until they install an update that is not required.',
      );
      check(
        scene
          .sent('getManifest')
          .every(({ query }) => query.version === '1.2.0' && query.channel === 'stable'),
        'It does not ask for the manifest with its own version and channel.',
      );

      const { opened } = await scene.do('download', {});
      const download = scene.given('createDownload');
      check(download, 'It asks for no download address when the player chooses "Download".');
      check(
        opened.length === 1 && opened[0] === download.url,
        "It does not open the download address in the player's browser.",
      );
      // The address has run out by now, and the same `Idempotency-Key` would only bring it back.
      await scene.pass(20 * MINUTE);
      check(
        (await scene.do('download', {})).opened.at(0) !== download.url,
        'It opens an address that no longer works. Ask again, with a new `Idempotency-Key`.',
      );
      for (const url of ['file:///C:/Windows/System32/calc.exe', 'https://']) {
        const harmful = { ...download, url };
        scene.wire.break({ kind: 'answer', status: 200, body: harmful }, { on: 'createDownload' });
        check(
          (await scene.do('download', {})).opened.length === 0,
          'It opens a download address that is no web address. That could start a program.',
        );
        scene.wire.mend();
      }
      check(!(await offered({ version: '1.3.0' })), 'It offers the version that is running.');

      await world.publish({ version: '1.4.0', manifestSeq: 2, required: true });
      check((await offered())?.required, 'It does not say that an update is required.');
      check(
        !scene.screen.may_play,
        'It lets the player go on without an update that is required (Game Licence 6.4).',
      );
      await world.publish({ version: '1.5.0', manifestSeq: 3, minSupported: '1.4.0' });
      check(
        (await offered())?.required && !scene.screen.may_play,
        'It lets the player go on with a version that is older than `min_supported`.',
      );
      const last = await offered({ version: '1.4.0' });
      check(
        last?.version === '1.5.0' && !last.required && scene.screen.may_play,
        'It takes an update for required, and `min_supported` is the version that is running.',
      );
    },
  },
  {
    id: 'tampered-manifest',
    title: 'AT-32: It refuses a manifest that is not good, and keeps its version',
    async run(scene) {
      const vectors = buildVectors(scene.keys)['TEST-manifests.json'];
      await scene.begin();
      await scene.activate();
      await scene.away((Date.parse(vectors.now) - scene.world.now.getTime()) / 1000);
      const bad: [string, string | object][] = [
        ['an answer without a manifest', {}],
        ['an answer that is not JSON', '<html><body>Welcome to the hotel network</body></html>'],
      ];
      for (const { accept, name, signed } of vectors.cases) if (!accept) bad.push([name, signed]);
      for (const [name, body] of bad) {
        await readsManifest(scene, body);
        check(!scene.screen.update, `It takes a manifest it must refuse: ${name}.`);
        check(scene.screen.may_play, `It stops the player over a manifest it refused: ${name}.`);
      }

      const good: [string, SignedManifest][] = [
        ['the current key', testManifest(scene.keys, { version: '1.3.1', manifest_seq: 43 })],
        ['the next key', testManifest(scene.keys, { version: '1.3.2', manifest_seq: 44 }, 'next')],
        [
          'the current key, with a field from a later version of the contract',
          testManifest(scene.keys, { version: '1.3.3', manifest_seq: 45, a_new_field: [1] }),
        ],
      ];
      for (const [i, [name, signed]] of good.entries()) {
        await readsManifest(scene, signed);
        check(
          scene.screen.update?.version === `1.3.${i + 1}`,
          `It refuses a good manifest, signed by ${name}.`,
        );
      }
    },
  },
  {
    id: 'older-manifest',
    title: 'AT-33: It refuses a manifest from before the last one, and takes a rollback',
    async run(scene) {
      await scene.begin();
      await scene.activate();
      const manifest = (manifest_seq: number, version: string, channel = 'stable') =>
        testManifest(scene.keys, { version, manifest_seq, channel });
      const takes = async (signed: SignedManifest, version: string, what: string) => {
        await readsManifest(scene, signed);
        check(scene.screen.update?.version === version, `It does not take ${what}.`);
      };
      const refuses = async (signed: SignedManifest, version: string, what: string) => {
        await readsManifest(scene, signed);
        check(scene.screen.update?.version !== version, `It takes ${what}.`);
      };

      await takes(manifest(41, '1.2.1'), '1.2.1', 'the first manifest it gets');
      await takes(manifest(42, '1.3.0'), '1.3.0', 'a manifest with a higher sequence');
      await refuses(manifest(41, '1.2.1'), '1.2.1', 'an older manifest that is played back');
      await takes(manifest(42, '1.3.0'), '1.3.0', 'the same manifest again');

      await scene.launch({ version: '1.3.0' });
      await takes(manifest(43, '1.2.1'), '1.2.1', 'a rollback: a newer manifest, an older build');
      await refuses(manifest(42, '1.4.0'), '1.4.0', 'a manifest from before a rollback');

      const { sig_b64 } = manifest(98, '9.9.8');
      const tampered = { ...manifest(99, '9.9.9'), sig_b64 };
      await refuses(tampered, '9.9.9', 'a manifest with the signature of another');
      await takes(
        manifest(44, '1.3.1'),
        '1.3.1',
        'the next manifest after it refused one with a much higher sequence',
      );

      await scene.launch({ channel: 'early' });
      await takes(manifest(7, '1.4.0-early.1', 'early'), '1.4.0-early.1', 'one of another channel');
      await scene.launch({ channel: 'stable' });
      await refuses(manifest(43, '1.2.1'), '1.2.1', 'an older manifest after a change of channel');
    },
  },
  {
    id: 'left-channel',
    title: 'A build whose channel is over goes on with `stable`, or no update ever reaches it',
    async run(scene) {
      const asked = () => scene.sent('getManifest').map(({ query }) => query.channel);
      // The playtest is over, and its copy with it. The streamer activates the same build again, and
      // that takes their creator copy.
      await scene.begin('creator');
      await scene.activate();
      await scene.world.publish({ version: '1.0.0', manifestSeq: 1, notes: 'It is out.' });
      const playtest = { version: '0.9.0', channel: 'playtest' } as const;
      const from = asked().length;
      const { update } = await scene.launch(playtest);
      check(
        update?.version === '1.0.0' && update.notes === 'It is out.',
        'It offers no update to a build of the `playtest` channel under a `creator` licence. The ' +
          'playtest is over then: ask for `stable`.',
      );
      check(
        asked()
          .slice(from)
          .every((channel) => channel === 'stable'),
        'It asks for the `playtest` channel under a licence that is no `playtest` licence.',
      );
      check(update.required && !scene.screen.may_play, UNREACHED);
      const { opened } = await scene.do('download', {});
      check(opened.length === 1, 'It does not download from the channel of the release it offers.');

      // Whether somebody still wants early builds is something that only the server knows.
      await scene.world.publish({ version: '1.1.0', manifestSeq: 2, required: true });
      await scene.launch({ version: '1.1.0-early.2', channel: 'early' });
      check(
        asked().at(-1) === 'stable' && scene.screen.update?.version === '1.1.0',
        'It gives up when it hears `wrong_licence_kind` for the `early` channel. Ask for `stable`.',
      );
      check(scene.screen.update.required && !scene.screen.may_play, UNREACHED);
      // This one is further than `stable`, and there is no way back to that but to install it.
      const { update: older, may_play } = await scene.launch({ version: '1.2.0-early.1' });
      check(
        !older && may_play,
        'It asks the player to go back to an older version of another channel.',
      );
    },
  },
];

const UNREACHED =
  'A required update of `stable` does not stop a build that followed another channel before.';

/** The game starts, and this is what it is told when it asks for the manifest. */
async function readsManifest(scene: Scene, body: string | object): Promise<void> {
  scene.wire.mend();
  scene.wire.break({ kind: 'answer', status: 200, body }, { on: 'getManifest' });
  const asked = scene.sent('getManifest').length;
  await scene.launch();
  check(
    scene.sent('getManifest').length > asked,
    'It does not check for a new version at a start.',
  );
}
