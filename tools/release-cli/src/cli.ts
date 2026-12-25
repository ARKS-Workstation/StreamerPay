import { releaseTools } from './publish';
import { run } from './run';
import { askHidden, askShown, type Terminal } from './terminal';

/** `pnpm release-cli ...`. pnpm runs it from the repository, so INIT_CWD says where it was typed. */
const terminal: Terminal = {
  out: (text) => void process.stdout.write(text),
  say: (text) => void process.stderr.write(text),
  askHidden: (question) =>
    askHidden(question, process.stdin, (text) => void process.stderr.write(text)),
  ask: (question) => askShown(question, process.stdin, (text) => void process.stderr.write(text)),
  cwd: process.env.INIT_CWD ?? process.cwd(),
};

process.exitCode = await run(process.argv.slice(2), terminal, () => {
  const stop = new AbortController();
  // The first Ctrl+C clears away a half-finished upload. A second one ends the command as it is.
  process.once('SIGINT', () => stop.abort());
  return releaseTools(stop.signal);
});
