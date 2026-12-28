'use client';

import {
  OVERLAY_COUNTER_LABELS,
  overlayAlertLine,
  overlayCodeLead,
  overlayNumber,
  type OverlayCounter,
  type OverlayPlace,
} from '@sp/domain/overlay';
import {
  Button,
  ConfirmDialog,
  PositionPicker,
  SecretField,
  SegmentedControl,
  SelectField,
  Switch,
  useToast,
  type PositionTarget,
} from '@sp/ui/components';
import { BellRing, RefreshCw, RotateCcw } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useId, useState, useTransition } from 'react';

import styles from './live-tools.module.css';
import { askOverlayUrl, pressOverlay, saveOverlay } from './save-setting';
import { useSetting } from './use-setting';

const PLACES: readonly PositionTarget<OverlayPlace>[] = [
  { value: 'top_left', label: 'Top left', row: 'top', column: 'left' },
  { value: 'top_center', label: 'Top center', row: 'top', column: 'center' },
  { value: 'top_right', label: 'Top right', row: 'top', column: 'right' },
  { value: 'bottom_left', label: 'Bottom left', row: 'bottom', column: 'left' },
  { value: 'bottom_right', label: 'Bottom right', row: 'bottom', column: 'right' },
];

type CounterChoice = OverlayCounter | 'off';

/** When each counter starts again, which its name leaves open. */
const COUNTS: Readonly<Record<CounterChoice, string>> = {
  stream: 'Starts at 0 when you go live.',
  today: 'Starts at 0 at midnight, your time.',
  all_time: 'Every sale with your code so far.',
  signups: 'People who asked to hear about a launch through you.',
  off: 'Your overlay shows alerts only.',
};

interface Places {
  alertAt: OverlayPlace;
  counterAt: OverlayPlace;
}

/**
 * The stream overlay (plan 9.7; design 7.2, 8.3): its address for OBS, which is a secret and never
 * part of the page, a test alert, and what stands where. Everything is saved as it is changed, and
 * an overlay that is open follows within seconds.
 */
export function OverlayCard({
  start,
  code,
  game,
  places: savedPlaces,
  counter: savedCounter,
  count,
  calm: savedCalm,
  launch,
  paused,
}: {
  /** What everybody may see of the address: `https://streamerpay.example/o#`. */
  start: string;
  code: string;
  /** The game that the picture names. */
  game: string;
  places: Places;
  /** What it counts now, whether they chose that or not. */
  counter: CounterChoice;
  /** The number on it. */
  count: number;
  calm: boolean;
  /** Whether a launch is to come, which people sign up for. */
  launch: boolean;
  /** Why no overlay shows an alert now; null while they do. */
  paused: string | null;
}) {
  const router = useRouter();
  const toast = useToast();
  const why = useId();
  const [places, choosePlaces] = useSetting(savedPlaces, saveOverlay);
  const [counter, chooseCounter] = useSetting(savedCounter, (next) =>
    saveOverlay({ counter: next }),
  );
  const [calm, chooseCalm] = useSetting(savedCalm, (next) => saveOverlay({ calm: next }));
  const [placing, setPlacing] = useState<'alert' | 'counter'>('alert');
  const [busy, setBusy] = useState<'test' | 'reset' | null>(null);
  const [asking, setAsking] = useState(false);
  /** Goes up with every new address, so that the field forgets the one it had. */
  const [renewed, setRenewed] = useState(0);
  const [, startRefresh] = useTransition();

  const failed = (message: string) =>
    toast({ tone: 'danger', title: 'That didn’t work.', body: message });

  const readUrl = async () => {
    const answer = await askOverlayUrl();
    if (answer.ok) return answer.url;
    failed(answer.message);
    return null;
  };
  const press = async (what: 'test' | 'reset') => {
    setBusy(what);
    const result = await pressOverlay(what);
    setBusy(null);
    if (!result.ok) return failed(result.message);
    if (what === 'test') return toast({ tone: 'success', title: 'Test alert sent. Check OBS.' });
    toast({ tone: 'success', title: 'Counter reset.' });
    startRefresh(() => router.refresh());
  };
  const renew = async () => {
    const result = await pressOverlay('renew');
    if (!result.ok) return failed(result.message);
    setRenewed((times) => times + 1);
    toast({ tone: 'success', title: 'New URL ready.', body: 'Copy it and paste it into OBS.' });
  };

  const line = overlayAlertLine({ kind: 'sale', game, count: 1 });
  const alertPart = (
    <span className={styles.alert} data-part="alert">
      <span className={styles.rule} />
      <span className={styles.line}>{line.words}</span>
      <span className={styles.with}>
        {overlayCodeLead('sale')} <span className={styles.code}>{code}</span>
      </span>
    </span>
  );
  const counterPart =
    counter === 'off' ? null : (
      <span className={styles.counter} data-part="counter">
        <span className={styles.label}>{OVERLAY_COUNTER_LABELS[counter]}</span>
        <span className={styles.value}>{overlayNumber(count)}</span>
      </span>
    );
  const moving = counterPart ? placing : 'alert';
  // Without a counter its place is free, and the counter takes the alert's for when it is back.
  const moveAlert = (alertAt: OverlayPlace) =>
    choosePlaces({
      alertAt,
      counterAt: alertAt === places.counterAt ? places.alertAt : places.counterAt,
    });
  const kinds: readonly CounterChoice[] = [
    ...(['stream', 'today', 'all_time'] as const),
    ...(launch || counter === 'signups' ? (['signups'] as const) : []),
    'off',
  ];

  return (
    <div className={styles.tool} data-overlay-card="">
      <div className={styles.address}>
        <SecretField key={renewed} label="Overlay URL" start={start} read={readUrl} />
        <div className={styles.actions}>
          <Button
            icon={BellRing}
            loading={busy === 'test'}
            onClick={() => (paused ? undefined : void press('test'))}
            {...(paused ? { 'aria-disabled': true, 'aria-describedby': why } : {})}
          >
            Send test alert
          </Button>
          <Button variant="ghost" icon={RefreshCw} onClick={() => setAsking(true)}>
            Regenerate URL
          </Button>
          {paused ? (
            <p id={why} className={`t-body-sm ${styles.quiet} ${styles.why}`}>
              {paused}
            </p>
          ) : null}
        </div>
      </div>
      <div className={styles.split}>
        <div className={styles.picture}>
          {counterPart ? (
            <SegmentedControl<'alert' | 'counter'>
              label="Move"
              showLabel
              labelSize="label"
              name="overlay-part"
              options={[
                { value: 'alert', label: 'Alert' },
                { value: 'counter', label: 'Counter' },
              ]}
              value={placing}
              onChange={setPlacing}
            />
          ) : null}
          {moving === 'alert' ? (
            <PositionPicker
              key="alert"
              label="Where alerts show"
              targets={PLACES}
              value={places.alertAt}
              onChange={moveAlert}
              part={alertPart}
              {...(counterPart
                ? {
                    other: {
                      at: places.counterAt,
                      says: 'The counter is here',
                      part: counterPart,
                    },
                  }
                : {})}
            />
          ) : (
            <PositionPicker
              key="counter"
              label="Where the counter shows"
              targets={PLACES}
              value={places.counterAt}
              onChange={(counterAt) => choosePlaces({ ...places, counterAt })}
              part={counterPart}
              other={{ at: places.alertAt, says: 'Alerts show here', part: alertPart }}
            />
          )}
        </div>
        <div className={styles.choices}>
          <div className={styles.choice}>
            <SelectField
              label="Counter"
              help={COUNTS[counter]}
              options={kinds.map((kind) => ({
                value: kind,
                label: kind === 'off' ? 'No counter' : OVERLAY_COUNTER_LABELS[kind],
              }))}
              value={counter}
              onChange={(event) => chooseCounter(event.target.value as CounterChoice)}
            />
            {counter === 'stream' ? (
              <Button
                size="sm"
                icon={RotateCcw}
                loading={busy === 'reset'}
                onClick={() => void press('reset')}
              >
                Reset to 0
              </Button>
            ) : null}
          </div>
          <Switch
            label="Calm alerts"
            note="Alerts fade in and out. Nothing slides or rolls."
            checked={calm}
            onCheckedChange={chooseCalm}
          />
        </div>
      </div>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        destructive
        title="Regenerate your overlay URL?"
        description="The old URL stops working right away. Paste the new one into OBS."
        confirmLabel="Regenerate URL"
        onConfirm={renew}
      />
    </div>
  );
}
