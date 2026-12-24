// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Mail } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  Button,
  Checkbox,
  CodeInput,
  focusFirstInvalid,
  Radio,
  RadioGroup,
  SegmentedControl,
  SelectField,
  Switch,
  Tabs,
  TextArea,
  TextField,
} from './index';

beforeEach(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  // jsdom has no Web Animations API; the shake only needs to be asked for.
  Element.prototype.animate ??= () => ({ finished: Promise.resolve() }) as unknown as Animation;
});

afterEach(() => {
  // No Vitest globals, so Testing Library does not unmount by itself.
  cleanup();
  document.body.innerHTML = '';
});

const describedBy = (el: HTMLElement) =>
  (el.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent)
    .join(' ');

describe('text fields (design 7.1, 7.2)', () => {
  it('labels the field, keeps the help below and links it', async () => {
    const user = userEvent.setup();
    render(
      <TextField label="Email" type="email" help="We send your code here." prefixIcon={Mail} />,
    );
    const input = screen.getByLabelText('Email');
    expect(input.getAttribute('type')).toBe('email');
    expect(describedBy(input)).toBe('We send your code here.');
    await user.type(input, 'maya@example.com');
    expect((input as HTMLInputElement).value).toBe('maya@example.com');
  });

  it('replaces the help with the error, links it and keeps what was typed', () => {
    render(
      <TextField
        label="Email"
        help="We send your code here."
        error="Enter an email address like maya@example.com."
        defaultValue="maya@"
      />,
    );
    const input = screen.getByLabelText('Email');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(describedBy(input)).toBe('Enter an email address like maya@example.com.');
    expect(screen.queryByText('We send your code here.')).toBeNull();
    expect((input as HTMLInputElement).value).toBe('maya@');
  });

  it('says why it cannot be used, stays focusable and keeps its value', async () => {
    const user = userEvent.setup();
    render(
      <TextField
        label="Payout email"
        defaultValue="maya@example.com"
        disabledReason="Verify your email first."
      />,
    );
    const input = screen.getByLabelText('Payout email') as HTMLInputElement;
    expect(input.getAttribute('aria-disabled')).toBe('true');
    expect(input.readOnly).toBe(true);
    expect(describedBy(input)).toBe('Verify your email first.');
    await user.tab();
    expect(document.activeElement).toBe(input);
    await user.type(input, 'x');
    expect(input.value).toBe('maya@example.com');
  });

  it('takes an id of its own and a button beside it, with the error under both', () => {
    render(
      <TextField
        id="creator-code"
        label="Creator code"
        error="That code doesn’t exist. Check the spelling."
        action={<Button type="submit">Apply</Button>}
      />,
    );
    const input = screen.getByLabelText('Creator code');
    expect(input.id).toBe('creator-code');
    expect(describedBy(input)).toBe('That code doesn’t exist. Check the spelling.');
    const button = screen.getByRole('button', { name: 'Apply' });
    const error = screen.getByText('That code doesn’t exist. Check the spelling.');
    expect(input.compareDocumentPosition(button)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(button.compareDocumentPosition(error)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('renders a textarea and a select with the same wiring', async () => {
    const user = userEvent.setup();
    render(
      <>
        <TextArea label="Message" help="One or two sentences." />
        <SelectField
          label="Game"
          options={[
            { value: 'horror', label: 'Horror' },
            { value: 'cozy', label: 'Cozy' },
          ]}
        />
        <SelectField
          label="Platform"
          disabledReason="Only Windows for now."
          options={[
            { value: 'windows', label: 'Windows' },
            { value: 'macos', label: 'macOS' },
          ]}
        />
      </>,
    );
    expect(describedBy(screen.getByLabelText('Message'))).toBe('One or two sentences.');
    const game = screen.getByLabelText('Game') as HTMLSelectElement;
    await user.selectOptions(game, 'cozy');
    expect(game.value).toBe('cozy');
    const platform = screen.getByLabelText('Platform') as HTMLSelectElement;
    expect(platform.getAttribute('aria-disabled')).toBe('true');
    expect(describedBy(platform)).toBe('Only Windows for now.');
    platform.focus();
    expect(fireEvent.keyDown(platform, { key: 'ArrowDown' })).toBe(false);
    expect(fireEvent.mouseDown(platform)).toBe(false);
    expect(platform.value).toBe('windows');
  });

  it('moves focus to the first invalid field on submit', () => {
    render(
      <form>
        <TextField label="Name" />
        <TextField label="Email" error="Enter your email." />
        <TextField label="Code" error="Enter the code." />
      </form>,
    );
    expect(focusFirstInvalid(document.querySelector('form') as HTMLFormElement)).toBe(true);
    expect(document.activeElement).toBe(screen.getByLabelText('Email'));
  });
});

describe('the 6-digit code (design 7.2)', () => {
  it('keeps only digits, takes a paste and submits itself at the sixth', async () => {
    const user = userEvent.setup();
    const onComplete = vi.fn();
    const onSubmit = vi.fn((event: Event) => event.preventDefault());
    render(
      <form onSubmit={(e) => onSubmit(e.nativeEvent)}>
        <CodeInput label="Sign-in code" onComplete={onComplete} />
      </form>,
    );
    const input = screen.getByLabelText('Sign-in code') as HTMLInputElement;
    expect(input.getAttribute('inputmode')).toBe('numeric');
    expect(input.getAttribute('autocomplete')).toBe('one-time-code');
    await user.type(input, '12a3');
    expect(input.value).toBe('123');
    expect(onComplete).not.toHaveBeenCalled();
    await user.clear(input);
    await user.click(input);
    await user.paste('Your code: 482 913');
    expect(input.value).toBe('482913');
    expect(onComplete).toHaveBeenCalledWith('482913');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('shakes on a wrong code and says how many tries are left', () => {
    const { rerender } = render(<CodeInput label="Sign-in code" />);
    const input = screen.getByLabelText('Sign-in code');
    rerender(
      <CodeInput label="Sign-in code" error="That code didn't match." triesLeft={2} errorKey={1} />,
    );
    expect(input.classList.contains('sp-shake')).toBe(true);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(describedBy(input)).toBe("That code didn't match. 2 tries left.");
    rerender(
      <CodeInput label="Sign-in code" error="That code didn't match." triesLeft={1} errorKey={2} />,
    );
    expect(describedBy(input)).toBe("That code didn't match. 1 try left.");
  });
});

describe('checkbox, radio and switch (design 7.2)', () => {
  it('toggles a checkbox by its label and by Space', async () => {
    const user = userEvent.setup();
    render(<Checkbox label="Email me about launches" />);
    const box = screen.getByRole('checkbox', {
      name: 'Email me about launches',
    }) as HTMLInputElement;
    await user.click(screen.getByText('Email me about launches'));
    expect(box.checked).toBe(true);
    box.focus();
    await user.keyboard(' ');
    expect(box.checked).toBe(false);
  });

  it('keeps a checkbox that cannot be used as it is, with its reason', async () => {
    const user = userEvent.setup();
    render(
      <Checkbox label="Live now slot" disabledReason="Unlocks once you're a proven seller." />,
    );
    const box = screen.getByRole('checkbox', { name: 'Live now slot' }) as HTMLInputElement;
    expect(box.getAttribute('aria-disabled')).toBe('true');
    expect(describedBy(box)).toBe("Unlocks once you're a proven seller.");
    await user.click(box);
    box.focus();
    await user.keyboard(' ');
    expect(box.checked).toBe(false);
  });

  it('groups radios under a legend and announces a group error', async () => {
    const user = userEvent.setup();
    render(
      <RadioGroup legend="Payout method" error="Choose one.">
        <Radio name="method" value="iban" label="IBAN" />
        <Radio name="method" value="local" label="Local account" />
      </RadioGroup>,
    );
    const group = screen.getByRole('group', { name: 'Payout method' });
    expect(describedBy(group)).toBe('Choose one.');
    await user.click(screen.getByText('Local account'));
    expect((screen.getByRole('radio', { name: 'Local account' }) as HTMLInputElement).checked).toBe(
      true,
    );
  });

  it('switches with Space, and one that cannot be used stays put', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <>
        <Switch label="Calm alerts" onCheckedChange={onChange} />
        <Switch label="Early builds" disabledReason="Unlocks once you're a proven seller." />
      </>,
    );
    const calm = screen.getByRole('switch', { name: 'Calm alerts' });
    calm.focus();
    await user.keyboard(' ');
    expect(calm.getAttribute('aria-checked')).toBe('true');
    expect(onChange).toHaveBeenCalledWith(true);
    const early = screen.getByRole('switch', { name: 'Early builds' });
    expect(describedBy(early)).toBe("Unlocks once you're a proven seller.");
    await user.click(early);
    early.focus();
    await user.keyboard(' ');
    expect(early.getAttribute('aria-checked')).toBe('false');
  });
});

describe('tabs and the segmented control (design 7.2)', () => {
  it('moves between tabs with the arrow keys', async () => {
    const user = userEvent.setup();
    render(
      <Tabs
        label="Chat bot"
        items={[
          { value: 'nightbot', label: 'Nightbot', content: 'Nightbot commands' },
          { value: 'streamelements', label: 'StreamElements', content: 'StreamElements commands' },
        ]}
      />,
    );
    const first = screen.getByRole('tab', { name: 'Nightbot' });
    expect(first.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel').textContent).toBe('Nightbot commands');
    await user.tab();
    expect(document.activeElement).toBe(first);
    await user.keyboard('{ArrowRight}');
    const second = screen.getByRole('tab', { name: 'StreamElements' });
    expect(document.activeElement).toBe(second);
    expect(second.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel').textContent).toBe('StreamElements commands');
    expect(screen.getByRole('tablist', { name: 'Chat bot' })).toBeTruthy();
  });

  it('offers a segmented choice as a radio group', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <SegmentedControl
        label="Counter"
        name="counter"
        defaultValue="stream"
        onChange={onChange}
        options={[
          { value: 'stream', label: 'This stream' },
          { value: 'today', label: 'Today' },
        ]}
      />,
    );
    expect((screen.getByRole('radio', { name: 'This stream' }) as HTMLInputElement).checked).toBe(
      true,
    );
    await user.click(screen.getByText('Today'));
    expect(onChange).toHaveBeenCalledWith('today');
    expect(screen.queryByText('Counter')).toBeNull();
  });

  it('segmented control: writes its label when asked to, and is named by it', () => {
    render(
      <SegmentedControl
        label="Theme"
        showLabel
        name="theme"
        value="dark"
        options={[
          { value: 'dark', label: 'Dark' },
          { value: 'light', label: 'Light' },
        ]}
      />,
    );
    expect(screen.getByText('Theme')).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Theme' })).toBeTruthy();
  });
});

describe('a form submitted with a button', () => {
  it('works with the fields together', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((event: Event) => event.preventDefault());
    render(
      <form onSubmit={(e) => onSubmit(e.nativeEvent)}>
        <TextField label="Email" name="email" />
        <Button type="submit" variant="primary">
          Notify me at launch
        </Button>
      </form>,
    );
    await user.type(screen.getByLabelText('Email'), 'maya@example.com{Enter}');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
