import type { BotCheckWidget } from '../lib/bot-check';

/**
 * The bot check in the browser (plan 3.10): Cloudflare's script draws an invisible widget and hands
 * back a token that our server checks with Cloudflare. Nothing is loaded from there until `start`,
 * so a page that nobody signs up on never tells Cloudflare about its visitor.
 */

/** The part of Cloudflare's script that is used here (its client-side rendering docs). */
interface Turnstile {
  render(container: HTMLElement, options: TurnstileOptions): string | undefined;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

interface TurnstileOptions {
  sitekey: string;
  action: string;
  callback: (token: string) => void;
  'error-callback': () => void;
  'expired-callback': () => void;
  'timeout-callback': () => void;
  'unsupported-callback': () => void;
  'response-field': boolean;
  retry: 'auto' | 'never';
  'refresh-expired': 'auto' | 'manual' | 'never';
}

declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

/** Longer than the check takes on a slow phone; past it, whoever waits is told to try again. */
const LONGEST_WAIT_MS = 20_000;

let loading: Promise<Turnstile> | undefined;

/** Adds Cloudflare's script to the page, once; a try that failed can be made again. */
function loadTurnstile(address: string): Promise<Turnstile> {
  loading ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = address;
    script.async = true;
    // The page's own nonce, which the script hands on to whatever it loads itself.
    script.nonce = document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce ?? '';
    const fail = () => {
      script.remove();
      loading = undefined;
      reject(new Error('the bot check did not load'));
    };
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : fail());
    script.onerror = fail;
    document.head.append(script);
  });
  return loading;
}

export interface BotCheck {
  /** Runs the check ahead, so that its answer is there when the form is sent. */
  start(): void;
  /** A token for one send, or null when the check could not run, which the next send tries again. */
  token(): Promise<string | null>;
  /** Takes the widget off the page. */
  stop(): void;
}

/** The bot check of one form. `container` is an empty element that nothing else writes in. */
export function createBotCheck(
  widget: BotCheckWidget,
  action: string,
  container: HTMLElement,
): BotCheck {
  let turnstile: Turnstile | undefined;
  let widgetId: string | undefined;
  let stopped = false;
  /** The run whose answer nobody has used yet: a token, or null when it failed. */
  let run: { answer: Promise<string | null>; settle: (token: string | null) => void } | undefined;
  let failed = false;

  const settle = (token: string | null) => {
    failed = token === null;
    run?.settle(token);
  };

  const draw = async () => {
    turnstile ??= await loadTurnstile(widget.script);
    if (stopped) return;
    if (widgetId !== undefined) {
      turnstile.reset(widgetId);
      return;
    }
    widgetId = turnstile.render(container, {
      sitekey: widget.siteKey,
      action,
      callback: settle,
      'error-callback': () => settle(null),
      'timeout-callback': () => settle(null),
      'unsupported-callback': () => settle(null),
      // Five minutes after it was made a token is no good: the next send makes another.
      'expired-callback': () => {
        run = undefined;
      },
      'response-field': false,
      // Every run is ours to start, so a page left open asks Cloudflare for nothing.
      retry: 'never',
      'refresh-expired': 'never',
    });
    if (widgetId === undefined) settle(null);
  };

  const begin = () => {
    failed = false;
    let done: (token: string | null) => void = () => undefined;
    const answer = new Promise<string | null>((resolve) => {
      done = resolve;
    });
    run = { answer, settle: done };
    draw().catch(() => settle(null));
    return run;
  };

  return {
    start: () => {
      if (!run) begin();
    },
    token: async () => {
      const current = run && !failed ? run : begin();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tooLate = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), LONGEST_WAIT_MS);
      });
      const token = await Promise.race([current.answer, tooLate]);
      clearTimeout(timer);
      if (run === current) run = undefined;
      return token;
    },
    stop: () => {
      stopped = true;
      if (widgetId !== undefined) turnstile?.remove(widgetId);
    },
  };
}
