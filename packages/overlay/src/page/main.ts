import type { Around } from './api';
import { watch, type Kept } from './watch';

/**
 * The page behind `/o#<token>`. The browser never sends what stands after the `#`, so the token
 * reaches us only in the body of one request. Once it has, the address says `/o` and nothing more.
 * What the page needs after a new load, as from the "Refresh" button in OBS, is in the state of its
 * place in the browser's history, and in no storage that outlives the page.
 */
const around: Around = {
  ask: (path, init) => fetch(path, init),
  later: (milliseconds, run) => {
    const timer = setTimeout(run, milliseconds);
    return () => clearTimeout(timer);
  },
  elapsed: () => performance.now(),
  random: Math.random,
};

watch(around, {
  token: location.hash.slice(1) || null,
  kept: history.state as Kept | null,
  keep: (kept) => history.replaceState(kept, '', location.pathname),
  screen: {
    arrange: () => undefined,
    blank: () => document.body.replaceChildren(),
  },
});
