import { parseArgs } from 'node:util';

import { readTestKeys } from './cli';
import { ControlDesk } from './control';
import { MockWorld } from './mock-world';
import { runScenarios, type Result } from './runner';
import { SCENARIOS } from './scenarios';
import { runMockCommand } from './script';
import { openWire } from './wire';

const PORT = 4010;

const USAGE = `Usage: pnpm conformance <command>

  run [--port ${PORT}] [--only <scenario>,<scenario>]
      Runs a sample project through the scenarios. Start it when this asks for it.
  mock [--port ${PORT}]
      Runs the mock server by itself, for the core tests of an SDK, until Ctrl+C.
  list
      Lists the scenarios.

docs/sdk-integration-checklist.md says how to run a game through them.`;

export interface CommandOptions {
  say: (line: string) => void;
  /** Ends what would run on. */
  stop?: AbortSignal;
}

/** Runs one command and gives the exit code: 0 done, 1 the game failed, 2 not understood. */
export async function conformance(
  args: readonly string[],
  { say, stop = new AbortController().signal }: CommandOptions,
): Promise<number> {
  const [name, ...rest] = args;
  let options: { port?: string; only?: string };
  try {
    options = parseArgs({
      args: rest,
      options: { port: { type: 'string' }, only: { type: 'string' } },
    }).values;
  } catch (error) {
    say(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  const port = Number(options.port ?? PORT);
  const only = options.only?.split(',');
  const unknown = only?.filter((id) => !SCENARIOS.some((scenario) => scenario.id === id)) ?? [];
  if (unknown.length > 0) {
    say(`There is no scenario named ${unknown.join(' or ')}.\n\n${USAGE}`);
    return 2;
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    say(`${options.port} is no port.\n\n${USAGE}`);
    return 2;
  }
  switch (name) {
    case 'list':
      for (const { id, title } of SCENARIOS) say(`${id}\n    ${title}`);
      return 0;
    case 'mock':
      await runMock(port, say, stop);
      return 0;
    case 'run':
      return runGame(port, only, say, stop);
    default:
      say(USAGE);
      return 2;
  }
}

async function runMock(port: number, say: (line: string) => void, stop: AbortSignal) {
  const world = new MockWorld(await readTestKeys());
  const { wire, url, close } = await openWire(world, {
    port,
    extra: { '/mock': (sent) => runMockCommand({ world, wire, files: url }, sent) },
  });
  await runMockCommand({ world, wire, files: url }, { do: 'reset' });
  say(`The mock server is at ${url}. Move the world around it with POST ${url}/mock.`);
  await aborted(stop);
  await close();
}

async function runGame(
  port: number,
  only: string[] | undefined,
  say: (line: string) => void,
  stop: AbortSignal,
): Promise<number> {
  const keys = await readTestKeys();
  const world = new MockWorld(keys);
  const desk = new ControlDesk();
  const { wire, url, close } = await openWire(world, { port, desk });
  try {
    say(`Start the sample project now, with ${url} as its runner.`);
    await Promise.race([desk.arrival, aborted(stop)]);
    if (stop.aborted) return 1;
    const results = await runScenarios({
      ...{ world, wire, url, desk, keys },
      scenarios: SCENARIOS.filter(({ id }) => !only || only.includes(id)),
      report: (result) => say(describe(result)),
    });
    desk.finish();
    const failed = results.filter(({ ok }) => !ok).length;
    say(
      failed === 0
        ? `\nIt passes all ${results.length} scenarios.`
        : `\nIt fails ${failed} of ${results.length} scenarios.`,
    );
    return failed === 0 ? 0 : 1;
  } finally {
    await close();
  }
}

function describe({ id, title, ok, broken, requests = [] }: Result): string {
  if (ok) return `ok      ${id}: ${title}`;
  const last = requests.map((line) => `          ${line}`);
  return [
    `FAILED  ${id}: ${title}`,
    `        ${broken}`,
    ...(last.length > 0 ? ['        Its last requests:', ...last] : []),
  ].join('\n');
}

const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
