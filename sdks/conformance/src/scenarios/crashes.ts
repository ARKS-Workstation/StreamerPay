import { gunzipSync } from 'node:zlib';

import type { CrashReportRequest } from '@sp/api-contract';
import { CRASH_LOG_MAX_BYTES } from '@sp/config';

import { check } from '../rules';
import { DAY, MINUTE, type Scene } from '../scene';
import { refusal } from '../wire';
import type { Scenario } from './index';

/** Reporting a crash (plan 8.6; Game Licence 9.3). */
export const crashes: Scenario[] = [
  {
    id: 'crash-log',
    title: 'It sends the log of a crash only when the player says yes',
    async run(scene) {
      await scene.begin();
      await scene.activate();
      await crashesWith(scene, DOOR);
      await scene.pass(5 * MINUTE);
      check(
        scene.sent('reportCrash').length === 0,
        'It reports a crash before the player has said yes.',
      );
      const first = await sends(scene, DOOR);
      const reports = scene.sent('reportCrash').length;
      await scene.launch();
      await scene.catchUp();
      check(!scene.screen.asks_for_crash_log, 'It asks again about a log that it has sent.');
      check(scene.sent('reportCrash').length === reports, 'It reports a crash that is done.');

      // The same crash on another computer. The server wants another licence token first, and then
      // the log does not get through for a while.
      await crashesWith(scene, SAME_DOOR);
      scene.wire.break(refusal('licence_revoked'), { on: 'reportCrash', times: 1 });
      scene.wire.break({ kind: 'unreachable' }, { on: 'uploadFile' });
      await scene.do('send_crash_log', { yes: true });
      await scene.pass(20 * MINUTE);
      scene.wire.mend();
      const second = await sends(scene, SAME_DOOR);
      check(
        (await scene.world.crashes()).length === 2,
        'It reports one crash twice, with two IDs. Keep the `crash_id` until the log is sent.',
      );
      check(
        first.signature_hash === second.signature_hash,
        'It gives one crash two signatures, because of an address, a number or a file path. Take ' +
          'them out before you hash.',
      );

      // Another crash, with a log that is longer than the server takes.
      const long = LADDER + 'x'.repeat(CRASH_LOG_MAX_BYTES) + LADDER;
      await crashesWith(scene, long);
      const third = await sends(scene, long);
      check(
        third.signature_hash !== first.signature_hash,
        'It gives two crashes the same signature.',
      );

      await crashesWith(scene, DOOR);
      const before = scene.sent('reportCrash').length;
      await scene.do('send_crash_log', { yes: false });
      await scene.launch();
      await scene.catchUp();
      check(
        scene.sent('reportCrash').length === before,
        'It reports a crash though the player has said no.',
      );
      check(!scene.screen.asks_for_crash_log, 'It asks again when the player has said no.');
    },
  },
  {
    id: 'crash-early',
    title: 'It notices a crash before the game is activated too',
    async run(scene) {
      await scene.begin();
      await scene.crash(START_UP);
      await scene.launch();
      check(
        scene.screen.asks_for_crash_log,
        'It does not notice that the game died before anybody played it. Save a mark when the ' +
          'game starts, and take it away when the player quits: this log is for "the game does ' +
          'not start".',
      );
      await sends(scene, START_UP);
      await scene.launch();
      await scene.launch();
      check(!scene.screen.asks_for_crash_log, 'It takes it for a crash when the player quits.');
    },
  },
  {
    id: 'crash-without-licence',
    title: 'The log of a crash gets through when the licence does not hold',
    async run(scene) {
      const ends: [why: string, end: () => unknown][] = [
        ['its device was removed', () => scene.world.removeDevice()],
        ['its licence has ended', () => scene.world.endLicence()],
        [
          'its licence is on hold',
          () => scene.wire.break(refusal('licence_suspended'), { on: 'reportCrash', times: 1 }),
        ],
      ];
      for (const [why, end] of ends) {
        await scene.begin();
        await scene.activate();
        await crashesWith(scene, DOOR);
        await end();
        await scene.do('send_crash_log', { yes: true });
        await scene.catchUp();
        const [log] = scene.sent('uploadFile');
        check(
          log?.answer?.status === 200,
          `It loses the log of a crash when ${why}. Send the report again without the licence ` +
            'token: the install ID is enough.',
        );
        check(!scene.screen.asks_for_crash_log, 'It asks again when the player has said yes.');
      }
    },
  },
  {
    id: 'crash-old',
    title: 'The log of a crash waits for 30 days, and no longer',
    async run(scene) {
      await scene.begin();
      await scene.activate();
      await crashesWith(scene, DOOR);
      await scene.away(28 * DAY);
      await scene.launch();
      check(scene.screen.asks_for_crash_log, 'It forgets a crash that is less than 30 days old.');
      await scene.away(3 * DAY);
      await scene.launch();
      check(
        !scene.screen.asks_for_crash_log,
        'It still asks about a crash that is more than 30 days old. Delete its log on the device ' +
          '(Privacy Policy 9.3).',
      );

      // This player has said yes, but the device never had a connection again.
      await scene.begin();
      await scene.activate();
      await crashesWith(scene, DOOR);
      await scene.disconnect();
      await scene.do('send_crash_log', { yes: true });
      await scene.away(31 * DAY);
      await scene.connect();
      const before = scene.sent('reportCrash').length;
      await scene.launch();
      await scene.catchUp();
      check(
        scene.sent('reportCrash').length === before,
        'It reports a crash that is more than 30 days old. Delete its log on the device ' +
          '(Privacy Policy 9.3).',
      );
    },
  },
];

const DOOR = String.raw`Loading chapter 3
IOException: Sharing violation on path C:\Users\maya\Horror\door.wav at 0x00007ff6a1b2c3d4
  at Door.Open () in C:\Users\maya\Horror\Door.cs:42
Crash!!!
`;
const SAME_DOOR = String.raw`Loading chapter 3
IOException: Sharing violation on path D:\Library\Horror\door.wav at 0x00007ff7e5d4c3b2
  at Door.Open () in D:\Library\Horror\Door.cs:57
Crash!!!
`;
const LADDER = String.raw`Loading the lighthouse
IndexOutOfRangeException: Index was outside the bounds of the array
  at Ladder.Climb () in C:\Users\maya\Horror\Ladder.cs:17
Aborted
`;

const START_UP = String.raw`Starting up
DllNotFoundException: Unable to load a file at C:\Users\maya\Horror\sound.dll
Crash!!!
`;

/** Somebody plays, the game crashes, and they start it again. */
async function crashesWith(scene: Scene, log: string): Promise<void> {
  await scene.play();
  await scene.pass(3 * MINUTE);
  await scene.crash(log);
  await scene.launch();
  check(scene.screen.asks_for_crash_log, 'It does not ask if it may send the log of a crash.');
}

/** The player says yes, and the log arrives. Gives the report that came with it. */
async function sends(scene: Scene, log: string): Promise<CrashReportRequest> {
  await scene.do('send_crash_log', { yes: true });
  await scene.catchUp();
  const report = scene.sent('reportCrash').at(-1);
  check(report, 'It does not report a crash when the player has said yes.');
  const upload = scene.sent('uploadFile').at(-1);
  check(upload, 'It does not send the log to the address in `upload`.');
  check(
    upload.answer?.status === 200,
    'The storage does not take its log. Send exactly the headers in `upload`, before the address ' +
      'runs out, and report the crash again with a new `Idempotency-Key` to get another address.',
  );
  const whole = Buffer.from(log);
  const sent =
    upload.headers['content-type'] === 'application/gzip' ? gunzip(upload.bytes) : upload.bytes;
  check(
    sent.length > 0 && whole.subarray(-sent.length).equals(sent),
    "It does not send the log of the run that crashed, or the log's end.",
  );
  check(!scene.screen.asks_for_crash_log, 'It asks again when the player has said yes.');
  return report.body;
}

function gunzip(bytes: Buffer): Buffer {
  try {
    return gunzipSync(bytes);
  } catch {
    return Buffer.alloc(0);
  }
}
