import type { ControlGroup } from '../chrome/controls';
import { CONSOLE_NAV } from '../chrome/nav';

/**
 * Every key of the console (design 8.2), for the list that `?` opens. They go somewhere, move, or
 * open something to read: whatever moves money, refunds, suspends, switches, corrects a referral,
 * publishes a release or changes an overlay address goes through a dialog, and never has a key.
 */
export const CONSOLE_CONTROLS: readonly ControlGroup[] = [
  {
    title: 'Go to',
    controls: CONSOLE_NAV.flatMap(({ goKey, label }) =>
      goKey ? [{ keys: ['g', goKey], does: label }] : [],
    ),
  },
  {
    title: 'In a list',
    controls: [
      { keys: ['/'], does: 'Type in its search' },
      { keys: ['j'], does: 'Next row or queue item' },
      { keys: ['k'], does: 'The one before' },
      { keys: ['Enter'], does: 'Open it' },
      { keys: ['x'], does: 'Select it, or leave it out' },
      { keys: ['Esc'], does: 'Back from a queue item to the list' },
    ],
  },
  {
    title: 'Anywhere',
    controls: [
      {
        keys: ['Ctrl', 'K'],
        together: true,
        does: 'Find a page, a person, an order or a batch. On a Mac, it’s Cmd and K.',
      },
      { keys: ['?'], does: 'Show these controls' },
      { keys: ['Esc'], does: 'Close a dialog or a menu' },
    ],
  },
];
