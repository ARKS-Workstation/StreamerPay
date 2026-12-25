import { conformance } from './command';

/** `pnpm conformance ...`. The first Ctrl+C ends it in an orderly way, the second as it is. */
const stop = new AbortController();
process.once('SIGINT', () => stop.abort());

process.exitCode = await conformance(process.argv.slice(2), {
  say: (line) => console.info(line),
  stop: stop.signal,
});
