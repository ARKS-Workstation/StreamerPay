import { run } from './run';
import { askHidden } from './terminal';

/** `pnpm release-cli ...`. pnpm runs it from the repository, so INIT_CWD says where it was typed. */
process.exitCode = await run(process.argv.slice(2), {
  out: (text) => void process.stdout.write(text),
  say: (text) => void process.stderr.write(text),
  askHidden: (question) =>
    askHidden(question, process.stdin, (text) => void process.stderr.write(text)),
  cwd: process.env.INIT_CWD ?? process.cwd(),
});
