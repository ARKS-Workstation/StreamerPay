'use client';

import { Checkbox } from '@sp/ui/components';
import { hold } from '@sp/ui/tokens';
import {
  Animated,
  CountUp,
  growSegment,
  overlayAlertEnter,
  overlayAlertExit,
  playMilestone,
  pulseOnce,
  rollDigit,
  shake,
  useAnimated,
} from '@sp/ui/motion';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import styles from './design.module.css';

/**
 * Every micro-animation of design 6.2, for the gallery and its UI checks. "Play all" replays
 * them; hover and press are left to the pointer. The component demos appear twice: as on the
 * site, and inside `Animated animated={false}` as in the ops console, where they appear at once.
 */

function Demo({ name, title, children }: { name: string; title: string; children: ReactNode }) {
  return (
    <li className={styles.demo} data-demo-card={name}>
      <span id={`demo-${name}`} className={`t-label ${styles.demoTitle}`}>
        {title}
      </span>
      {children}
    </li>
  );
}

/** A dialog, menu, sheet and tab line, honouring the console's `animated` setting. */
function ComponentDemos({ run, scope }: { run: number; scope: string }) {
  const animated = useAnimated();
  const tabs = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    // The tab line moves with a transform the component sets (CSSOM, allowed by the CSP).
    tabs.current?.style.setProperty('transform', `translateX(${(run % 3) * 100}%)`);
  }, [run]);
  const enter = (name: string) => (animated ? name : '');
  return (
    <>
      <Demo name={`${scope}-dialog`} title="Dialog">
        <div className={styles.stage}>
          <div
            key={run}
            className={`${styles.scrim} ${enter('sp-scrim-enter')}`}
            data-demo={`${scope}-scrim`}
          />
          <div
            key={`p${run}`}
            className={`${styles.panelDemo} ${enter('sp-dialog-enter')}`}
            data-demo={`${scope}-dialog`}
          >
            Dialog
          </div>
        </div>
      </Demo>
      <Demo name={`${scope}-menu`} title="Menu, popover, tooltip">
        <div
          key={run}
          className={`${styles.menuDemo} ${enter('sp-pop-enter')}`}
          data-demo={`${scope}-menu`}
        >
          Menu
        </div>
      </Demo>
      <Demo name={`${scope}-sheet`} title="Sheet">
        <div
          key={run}
          className={`${styles.menuDemo} ${enter('sp-sheet-enter')}`}
          data-demo={`${scope}-sheet`}
        >
          Sheet
        </div>
      </Demo>
      <Demo name={`${scope}-tabs`} title="Tabs">
        <div className={styles.tabs}>
          <span>One</span>
          <span>Two</span>
          <span>Three</span>
          <span
            ref={tabs}
            className={`${styles.tabLine} sp-tab-indicator`}
            data-demo={`${scope}-tabs`}
          />
        </div>
      </Demo>
    </>
  );
}

export function MotionDemos() {
  const [run, setRun] = useState(0);
  const [copied, setCopied] = useState(false);
  const [toast, setToast] = useState<'in' | 'out' | null>(null);
  const [holding, setHolding] = useState(false);
  const [digit, setDigit] = useState(3);
  const [calm, setCalm] = useState(false);
  const milestone = useRef<HTMLDivElement>(null);
  const tile = useRef<HTMLSpanElement>(null);
  const segment = useRef<HTMLSpanElement>(null);
  const cap = useRef<HTMLSpanElement>(null);
  const code = useRef<HTMLInputElement>(null);
  const alertPanel = useRef<HTMLDivElement>(null);
  const alertRule = useRef<HTMLSpanElement>(null);
  const oldDigit = useRef<HTMLSpanElement>(null);
  const newDigit = useRef<HTMLSpanElement>(null);

  /** Replays every demo: state for the CSS ones here, the scripted ones in the effect below. */
  const playAll = () => {
    setRun((r) => r + 1);
    setCopied(true);
    setToast('in');
    setDigit((d) => d + 1);
  };

  useEffect(() => {
    if (run === 0) return;
    if (milestone.current && tile.current) playMilestone(milestone.current, tile.current);
    if (segment.current) growSegment(segment.current, 0.3, 0.8);
    if (cap.current) pulseOnce(cap.current);
    if (code.current) shake(code.current);
    if (alertPanel.current && alertRule.current) {
      overlayAlertEnter(alertPanel.current, alertRule.current, { calm });
    }
    const copiedTimer = setTimeout(() => setCopied(false), hold.copied);
    const toastTimer = setTimeout(() => setToast('out'), hold.toast);
    return () => {
      clearTimeout(copiedTimer);
      clearTimeout(toastTimer);
    };
  }, [run, calm]);

  useEffect(() => {
    if (run > 0 && oldDigit.current && newDigit.current) {
      rollDigit(oldDigit.current, newDigit.current, { calm });
    }
  }, [digit, run, calm]);

  return (
    <div className={styles.motion}>
      <div className={styles.motionControls}>
        <button type="button" className={`${styles.themeButton} sp-press`} onClick={playAll}>
          Play all
        </button>
        <Checkbox
          label="Calm alerts (overlay)"
          checked={calm}
          onChange={(e) => setCalm(e.target.checked)}
        />
      </div>

      <ul className={styles.demos}>
        <Demo name="press" title="Button press">
          <button type="button" className={`${styles.themeButton} sp-press`} data-demo="press">
            Press and hold
          </button>
        </Demo>
        <Demo name="lift" title="Hover lift">
          <div className={`${styles.liftCard} sp-lift`} data-demo="lift" tabIndex={0}>
            Point at me
          </div>
        </Demo>
        <Demo name="copy" title="Copy to clipboard">
          <span className={`${styles.chip} ${copied ? 'sp-copied' : ''}`} data-demo="copy-chip">
            <span className="t-mono">MAYA</span>
            {copied ? (
              <span
                key={run}
                className={`${styles.check} sp-check-in`}
                data-demo="copy-check"
                aria-hidden="true"
              />
            ) : null}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </span>
        </Demo>
        <Demo name="toast" title="Toast">
          {toast ? (
            <div
              key={`${run}-${toast}`}
              className={`${styles.toast} ${toast === 'in' ? 'sp-toast-enter' : 'sp-toast-exit'}`}
              data-demo="toast"
              role="status"
            >
              Link made.
            </div>
          ) : null}
        </Demo>
        <Demo name="milestone" title="Milestone unlock">
          <div ref={milestone} className={styles.milestone} data-demo="milestone">
            <span ref={tile} className={styles.tile} />
            <span>First sale cleared.</span>
          </div>
        </Demo>
        <Demo name="payout" title="Payout bar">
          <span className={styles.bar}>
            <span ref={segment} className={`${styles.segment} sp-bar-segment`} data-demo="payout" />
            <span ref={cap} className={styles.cap} data-demo="payout-cap" />
          </span>
        </Demo>
        <Demo name="skeleton" title="Skeleton">
          <span className={`${styles.skeletonLine} sp-skeleton`} data-demo="skeleton" />
        </Demo>
        <Demo name="loader" title="Three-pixel loader">
          <span className="sp-loader" data-demo="loader">
            <span />
            <span />
            <span />
            <span className="sp-visually-hidden">Loading</span>
          </span>
        </Demo>
        <Demo name="shake" title="Wrong code">
          <input
            ref={code}
            className={styles.input}
            defaultValue="WDJB-MJHX"
            aria-labelledby="demo-shake"
            data-demo="shake"
          />
        </Demo>
        <Demo name="hold" title="Hold to reveal">
          <button
            type="button"
            className={styles.themeButton}
            onPointerDown={() => setHolding(true)}
            onPointerUp={() => setHolding(false)}
            onPointerLeave={() => setHolding(false)}
          >
            Hold
          </button>
          <span className={styles.holdTrack}>
            <span
              className={`${styles.holdFill} sp-hold-bar`}
              data-holding={holding}
              data-demo="hold"
            />
          </span>
        </Demo>
        <Demo name="code" title="Code reveal">
          <span
            key={run}
            className={`t-mono-xl sp-code-reveal`}
            data-demo="code-reveal"
            aria-label="MAYA"
          >
            {[...'MAYA'].map((char, i) => (
              <span key={i}>{char}</span>
            ))}
          </span>
        </Demo>
        <Demo name="count" title="Earnings count-up">
          <CountUp key={run} cents={1262n} storageKey="dev-design:count-up" className="t-mono-lg" />
        </Demo>
        <Demo name="overlay" title="Overlay alert and counter">
          {/* The overlay always uses the dark tokens, whatever the page theme (design 8.3). */}
          <div
            ref={alertPanel}
            className={styles.alert}
            data-demo="overlay-alert"
            data-theme="dark"
          >
            <span ref={alertRule} className={styles.alertRule} />
            <span>Someone just got Horror</span>
          </div>
          <span className={styles.counter}>
            <span ref={oldDigit} data-demo="digit-old">
              {digit - 1}
            </span>
            <span ref={newDigit} data-demo="digit-new">
              {digit}
            </span>
          </span>
          <button
            type="button"
            className={styles.themeButton}
            onClick={() => alertPanel.current && overlayAlertExit(alertPanel.current, { calm })}
          >
            Exit
          </button>
        </Demo>
        <ComponentDemos run={run} scope="site" />
      </ul>

      <h3 className={`t-eyebrow ${styles.groupTitle}`}>In the console (no component motion)</h3>
      <Animated animated={false}>
        <ul className={styles.demos} data-demo-scope="console">
          <ComponentDemos run={run} scope="console" />
        </ul>
      </Animated>
    </div>
  );
}
