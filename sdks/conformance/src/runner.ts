import { ControlDesk, GameFailed } from './control';
import { RuleBroken } from './rules';
import { Scene, type SceneOptions } from './scene';
import { SCENARIOS, type Scenario } from './scenarios';
import { openWire, type Exchange } from './wire';

/** How a game did in one scenario. */
export interface Result {
  id: string;
  title: string;
  ok: boolean;
  /** What it did wrong, for whoever writes the SDK. */
  broken?: string;
  /** The last requests before that, the newest at the end. */
  requests?: string[];
}

export interface RunOptions extends SceneOptions {
  scenarios?: readonly Scenario[];
  /** Hears of each result as it comes. */
  report?: (result: Result) => void;
}

/**
 * Runs a game through the scenarios (plan 8.6): the one that picks up its commands at the desk. It
 * gets a new install for each, so a scenario that goes wrong does not spoil the next.
 */
export async function runScenarios({
  scenarios = SCENARIOS,
  report = () => undefined,
  ...options
}: RunOptions): Promise<Result[]> {
  const scene = new Scene(options);
  const results: Result[] = [];
  for (const scenario of scenarios) {
    const { id, title } = scenario;
    const failure = options.desk.silent ? { broken: GONE } : await play(scenario, scene);
    const result = { id, title, ok: failure === null, ...failure };
    results.push(result);
    report(result);
  }
  return results;
}

/**
 * The same for a game that lives in this process, as in the tests. `play` is its sample project: it
 * gets the runner's address, and settles when it is told that the run is over.
 */
export async function runInProcess(
  play: (runner: string) => Promise<void>,
  {
    world,
    patienceMs,
    ...options
  }: Pick<RunOptions, 'world' | 'keys' | 'scenarios'> & { patienceMs?: number },
): Promise<Result[]> {
  const desk = new ControlDesk({ patienceMs });
  const { wire, url, close } = await openWire(world, { desk });
  const game = play(url);
  try {
    return await runScenarios({ world, wire, url, desk, ...options });
  } finally {
    desk.finish();
    await game;
    await close();
  }
}

const GONE = 'It does not pick up its commands any more.';
const LAST_REQUESTS = 12;

/** What went wrong in it, or null. */
async function play(
  { id, run }: Scenario,
  scene: Scene,
): Promise<Pick<Result, 'broken' | 'requests'> | null> {
  const { wire } = scene;
  try {
    await run(scene);
    await scene.end();
    if (!wire.trouble) return null;
  } catch (error) {
    if (!wire.trouble && (error instanceof RuleBroken || error instanceof GameFailed)) {
      const requests = wire.exchanges.slice(-LAST_REQUESTS).map(inOneLine);
      await scene.leave();
      return { broken: error.message, requests };
    }
    if (!wire.trouble) throw error;
  }
  // No game is to blame when our own server fails, so its results would mean nothing.
  throw new Error(`The server failed in \`${id}\``, { cause: wire.trouble });
}

function inOneLine({ at, asked, method, path, answer, got, code, fault }: Exchange): string {
  const what = asked === 'unknown' ? `${method} ${path}` : asked;
  const status = answer?.status ?? got;
  const came = status === null ? 'no answer' : [status, code].filter(Boolean).join(' ');
  return `${at.toISOString()} ${what}: ${came}${fault ? ` (${fault})` : ''}`;
}
