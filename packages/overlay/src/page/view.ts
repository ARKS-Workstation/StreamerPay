import {
  OVERLAY_COUNTER_LABELS,
  overlayAlertLine,
  overlayCodeLead,
  overlayNumber,
} from '@sp/domain/overlay';
import { overlayAlertEnter, overlayAlertExit, rollDigit } from '@sp/ui/motion/overlay';
import { duration } from '@sp/ui/tokens';

import type { Alert, Counter, Layout } from '../contract';
import type { Around } from './api';
import type { AlertStage } from './queue';

/** An alert as it stands on the screen: with the code that it names. */
export interface ShownAlert extends Alert {
  code: string;
}

/** What the page has to draw on (design 8.3): one alert and one counter. */
export interface View extends AlertStage {
  arrange(layout: Layout): void;
  /** The counter's number, or no counter. */
  count(counter: Counter | null): void;
}

function element(
  tag: 'section' | 'p' | 'span' | 'div',
  name: string,
  ...children: (Element | string)[]
): HTMLElement {
  const made = document.createElement(tag);
  made.className = name;
  made.append(...children);
  return made;
}

/** Draws in `root`, which stays empty until there is something to see. */
export function createView({ later }: Pick<Around, 'later'>, root: HTMLElement): View {
  const amount = element('span', 'number');
  const words = element('span', 'words');
  const lead = element('span', 'lead');
  const code = element('span', 'code');
  const rule = element('span', 'rule');
  const alert = element(
    'section',
    'panel alert',
    rule,
    element('p', 'line', amount, ' ', words),
    element('p', 'with', lead, ' ', code),
    element('span', 'test', 'TEST'),
  );
  const label = element('p', 'label');
  const value = element('p', 'value number');
  const counter = element('section', 'panel counter', label, value);
  const alertPlace = element('div', 'place', alert);
  const counterPlace = element('div', 'place', counter);
  alert.hidden = counter.hidden = true;
  root.append(alertPlace, counterPlace);

  let calm = false;
  let counted: Counter | null = null;
  /** Keeps an alert on the screen that was on its way out. */
  let stay: () => void = () => undefined;

  /**
   * Writes a number. When it `rises`, the digits that change roll up by one line, each in a cell of
   * its own, and everything else stands still.
   */
  const write = (row: HTMLElement, text: string, rises: boolean) => {
    const before = (row.dataset.number ?? '').padStart(text.length).slice(-text.length);
    row.dataset.number = text;
    row.replaceChildren(
      ...[...text].map((digit, i) => {
        const old = before[i] ?? '';
        if (!rises || calm || old === digit) return element('span', 'digit', digit);
        const [out, into] = [element('span', 'out', old.trim()), element('span', 'in', digit)];
        const cell = element('span', 'digit', into, out);
        rollDigit(out, into, { calm });
        later(duration.m, () => cell.replaceChildren(digit));
        return cell;
      }),
    );
  };

  const say = (next: ShownAlert, rises: boolean) => {
    const line = overlayAlertLine(next);
    write(amount, line.count ?? '', rises && !amount.hidden);
    amount.hidden = line.count === null;
    words.textContent = line.words;
    lead.textContent = overlayCodeLead(next.kind);
    code.textContent = next.code;
    alert.toggleAttribute('data-test', next.test);
  };

  return {
    arrange: (layout) => {
      alertPlace.dataset.at = layout.alert;
      counterPlace.dataset.at = layout.counter;
      calm = layout.calm;
    },
    count: (next) => {
      // Nothing on the page is touched while nothing changes.
      if (next?.kind === counted?.kind && next?.value === counted?.value) return;
      counter.hidden = next === null;
      if (next) {
        label.textContent = OVERLAY_COUNTER_LABELS[next.kind];
        const rises = counted?.kind === next.kind && next.value > counted.value;
        write(value, overlayNumber(next.value), rises);
      }
      counted = next;
    },
    enter: (next) => {
      stay();
      for (const animation of alert.getAnimations({ subtree: true })) animation.cancel();
      say(next, false);
      alert.hidden = false;
      overlayAlertEnter(alert, rule, { calm });
    },
    raise: (next) => say(next, true),
    leave: () => {
      overlayAlertExit(alert, { calm });
      stay = later(duration.m, () => {
        alert.hidden = true;
      });
    },
  };
}
