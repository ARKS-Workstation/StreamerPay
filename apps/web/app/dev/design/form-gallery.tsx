'use client';

import {
  Button,
  Checkbox,
  CodeInput,
  Radio,
  RadioGroup,
  SegmentedControl,
  SelectField,
  Switch,
  Tabs,
  TextArea,
  TextField,
} from '@sp/ui/components';
import { Copy, Mail } from 'lucide-react';
import { useState, type FormEvent } from 'react';

import styles from './design.module.css';

/**
 * Form controls in every state (design 7.1, 7.2), for one theme panel. The code field accepts
 * 123456 and counts down tries for anything else, so the shake can be seen.
 */
export function FormGallery({ theme }: { theme: string }) {
  const [tries, setTries] = useState(3);
  const [wrong, setWrong] = useState(0);
  const [accepted, setAccepted] = useState(false);
  const check = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const code = new FormData(event.currentTarget).get('code');
    if (code === '123456') {
      setAccepted(true);
      return;
    }
    setAccepted(false);
    setTries((t) => Math.max(0, t - 1));
    setWrong((n) => n + 1);
  };
  const id = (name: string) => `${theme}:${name}`;
  return (
    <div className={styles.formGallery} data-form-gallery={theme}>
      <div className={styles.formGrid}>
        <TextField
          label="Email"
          type="email"
          placeholder="you@example.com"
          help="We send your code here."
          prefixIcon={Mail}
          data-sample={id('text:default')}
        />
        <TextField
          label="Hover"
          defaultValue="maya@example.com"
          forceState="hover"
          data-sample={id('text:hover')}
        />
        <TextField
          label="Focus"
          defaultValue="maya@example.com"
          forceState="focus"
          data-sample={id('text:focus')}
        />
        <TextField
          label="Error"
          type="email"
          defaultValue="maya@"
          error="Enter an email address like maya@example.com."
          data-sample={id('text:error')}
        />
        <TextField
          label="Read-only"
          defaultValue="streamerpay.example/c/maya"
          readOnly
          data-sample={id('text:readonly')}
        />
        <TextField
          label="Disabled"
          defaultValue="maya@example.com"
          disabledReason="Verify your email first."
          data-sample={id('text:disabled')}
        />
        <TextField
          label="With an action"
          defaultValue="streamerpay.example/games/horror?code=MAYA"
          readOnly
          suffix={
            <Button size="sm" variant="ghost" icon={Copy}>
              Copy
            </Button>
          }
        />
        <TextField label="With a key" placeholder="A name or an address" shortcut="/" />
        <SelectField
          label="Game"
          help="Pick the game this link is for."
          options={[
            { value: 'horror', label: 'Horror' },
            { value: 'cozy', label: 'Cozy' },
            { value: 'szr', label: 'SZR racing' },
          ]}
          data-sample={id('select:default')}
        />
        <TextArea
          label="Message"
          placeholder="One or two sentences."
          help="Plain text, no links."
        />
      </div>

      <form onSubmit={check} className={styles.codeForm} data-code-form={theme}>
        <CodeInput
          label="Sign-in code"
          help={accepted ? 'Signed in.' : 'Try 123456, or anything else to see it shake.'}
          error={!accepted && wrong > 0 ? "That code didn't match." : undefined}
          triesLeft={tries}
          errorKey={wrong}
          data-sample={id('code')}
        />
      </form>
      <div className={styles.codeForm}>
        <CodeInput
          kind="activation"
          label="Code on your game’s screen"
          help="Eight letters, in two groups of four."
          data-sample={id('code:activation')}
        />
      </div>

      <div className={styles.formGrid}>
        <div className={styles.choices}>
          <Checkbox label="Email me about launches" data-sample={id('checkbox:off')} />
          <Checkbox label="Show my sales count" defaultChecked data-sample={id('checkbox:on')} />
          <Checkbox label="Live now slot" disabledReason="Unlocks once you're a proven seller." />
        </div>
        <RadioGroup legend="Payout method">
          <Radio name={id('method')} value="iban" label="IBAN" defaultChecked />
          <Radio name={id('method')} value="local" label="Local account" />
        </RadioGroup>
        <div className={styles.choices}>
          <Switch label="Calm alerts" data-sample={id('switch')} />
          <Switch label="Sale flash" defaultChecked />
          <Switch label="Early builds" disabledReason="Unlocks once you're a proven seller." />
        </div>
      </div>

      <Tabs
        label={`Chat bot (${theme})`}
        items={[
          {
            value: 'nightbot',
            label: 'Nightbot',
            content: <p className="t-body-sm">!code, !game and !earn for Nightbot.</p>,
          },
          {
            value: 'streamelements',
            label: 'StreamElements',
            content: <p className="t-body-sm">The same three commands for StreamElements.</p>,
          },
          {
            value: 'other',
            label: 'Other bots',
            content: <p className="t-body-sm">Copy the lines into any bot.</p>,
          },
        ]}
      />

      <SegmentedControl
        label={`Counter (${theme})`}
        name={id('counter')}
        defaultValue="stream"
        options={[
          { value: 'stream', label: 'This stream' },
          { value: 'today', label: 'Today' },
          { value: 'all', label: 'All time' },
        ]}
      />
      <SegmentedControl
        label={`Size (${theme})`}
        showLabel
        labelSize="label"
        fill
        name={id('size')}
        defaultValue="M"
        options={[
          { value: 'S', label: 'Small' },
          { value: 'M', label: 'Medium' },
          { value: 'L', label: 'Large' },
        ]}
      />
    </div>
  );
}
