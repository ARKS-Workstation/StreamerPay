import type { Around } from './api';
import { alertQueue } from './queue';
import { createView } from './view';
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
  today: () => Date.now(),
  random: Math.random,
};

// Another address that is pasted into a tab with an overlay in it differs only in what stands after the
// `#`, and for that the browser loads nothing. It does not count that we take the token out of there.
addEventListener('hashchange', () => location.reload());

const root = document.body.appendChild(document.createElement('main'));
const view = createView(around, root);
const queue = alertQueue(around, view);

watch(around, {
  token: location.hash.slice(1) || null,
  kept: history.state as Kept | null,
  keep: (kept) => history.replaceState(kept, '', location.pathname),
  screen: {
    arrange: view.arrange,
    tell: ({ code, counter, alerts }) => {
      view.count(counter);
      // Without a code that works there is nothing to show, nor anything to go on showing.
      if (code === null) queue.clear();
      else queue.add(alerts.map((alert) => ({ ...alert, code })));
    },
    blank: () => root.remove(),
  },
});
