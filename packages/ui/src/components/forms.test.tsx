// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Mail } from 'lucide-react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  Button,
  Checkbox,
  CodeInput,
  focusFirstInvalid,
  ProblemText,
  Radio,
  RadioGroup,
  SegmentedControl,
  SelectField,
  ShortcutsProvider,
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

  it('names the key that leads to it, and keeps one that was named for it (design 8.2)', () => {
    render(
      <ShortcutsProvider on started={null}>
        <TextField label="Search" shortcut="/" />
        <TextField label="Tag" aria-keyshortcuts="t" />
        <TextField label="Name" />
      </ShortcutsProvider>,
    );
    const keys = ['Search', 'Tag', 'Name'].map((label) =>
      screen.getByLabelText(label).getAttribute('aria-keyshortcuts'),
    );
    expect(keys).toEqual(['/', 't', null]);
    expect(document.querySelectorAll('[data-shortcut-hint]')).toHaveLength(1);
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

  it('moves focus to the first choice of a group that is invalid', () => {
    render(
      <form>
        <RadioGroup legend="Payout method" note="We pay in dollars." error="Choose one.">
          <Radio name="method" value="iban" label="IBAN" />
          <Radio name="method" value="local" label="Local account" />
        </RadioGroup>
        <TextField label="Email" error="Enter your email." />
      </form>,
    );
    expect(focusFirstInvalid(document.querySelector('form') as HTMLFormElement)).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'IBAN' }));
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

describe('the code of a game’s screen (design 7.2, 7.3)', () => {
  const field = (props: Partial<Parameters<typeof CodeInput>[0]> = {}) => {
    const onComplete = vi.fn();
    const onSubmit = vi.fn((event: Event) => event.preventDefault());
    render(
      <form onSubmit={(e) => onSubmit(e.nativeEvent)}>
        <CodeInput kind="activation" label="Code" onComplete={onComplete} {...props} />
      </form>,
    );
    return { input: screen.getByLabelText('Code') as HTMLInputElement, onComplete, onSubmit };
  };

  it('writes capitals and the hyphen by itself, and submits with the eighth letter', async () => {
    const user = userEvent.setup();
    const { input, onComplete, onSubmit } = field();
    expect(input.getAttribute('autocomplete')).toBe('off');
    expect(input.getAttribute('inputmode')).toBe('text');
    await user.type(input, 'wdjb');
    expect(input.value).toBe('WDJB');
    await user.type(input, 'mjh');
    expect(input.value).toBe('WDJB-MJH');
    expect(onSubmit).not.toHaveBeenCalled();
    await user.type(input, 't');
    expect(input.value).toBe('WDJB-MJHT');
    expect(onComplete).toHaveBeenCalledExactlyOnceWith('WDJBMJHT');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    // One letter more is one too many.
    await user.type(input, 'x');
    expect(input.value).toBe('WDJB-MJHT');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('takes a typed hyphen, spaces and a digit someone misread', async () => {
    const user = userEvent.setup();
    const { input } = field();
    await user.type(input, 'WDJB - mj7');
    expect(input.value).toBe('WDJB-MJ7');
  });

  it('takes a whole code that is pasted, whatever was there', async () => {
    const user = userEvent.setup();
    const { input, onSubmit } = field();
    await user.type(input, 'wdx');
    await user.paste(' wdjb–mjht\n');
    expect(input.value).toBe('WDJB-MJHT');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    // A part of one goes where the caret is.
    await user.clear(input);
    await user.type(input, 'wd');
    await user.paste('jbmj');
    expect(input.value).toBe('WDJB-MJ');
  });

  it('keeps the caret where the person is, on either side of the hyphen', async () => {
    const user = userEvent.setup();
    const { input } = field();
    await user.type(input, 'wdjbmjh');
    // A letter that was left out goes in the middle.
    input.setSelectionRange(2, 2);
    await user.keyboard('t');
    expect(input.value).toBe('WDTJ-BMJH');
    expect(input.selectionStart).toBe(3);
    // Backwards over the hyphen: first past it, then the letter before it.
    input.setSelectionRange(5, 5);
    await user.keyboard('{Backspace}');
    expect(input.value).toBe('WDTJ-BMJH');
    expect(input.selectionStart).toBe(4);
    await user.keyboard('{Backspace}');
    expect(input.value).toBe('WDTB-MJH');
    expect(input.selectionStart).toBe(3);
    // And forwards.
    input.setSelectionRange(4, 4);
    await user.keyboard('{Delete}');
    expect(input.value).toBe('WDTB-MJH');
    expect(input.selectionStart).toBe(5);
    await user.keyboard('{Delete}');
    expect(input.value).toBe('WDTB-JH');
    expect(input.selectionStart).toBe(4);
  });

  it('selects a wrong code, so that the next one replaces it', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<CodeInput kind="activation" label="Code" />);
    const input = screen.getByLabelText('Code') as HTMLInputElement;
    await user.type(input, 'wdjbmjht');
    // They pressed a button to send it.
    input.blur();
    rerender(<CodeInput kind="activation" label="Code" error="That didn’t match." errorKey={1} />);
    expect(input.classList.contains('sp-shake')).toBe(true);
    await user.keyboard('b');
    expect(input.value).toBe('B');
  });

  it('keeps what was typed before the page’s scripts ran', async () => {
    const onSubmit = vi.fn((event: Event) => event.preventDefault());
    const page = (
      <form onSubmit={(e) => onSubmit(e.nativeEvent)}>
        <CodeInput kind="activation" label="Code" />
      </form>
    );
    const typedEarly = (typed: string) => {
      const container = document.body.appendChild(document.createElement('div'));
      container.innerHTML = renderToString(page);
      const input = container.querySelector('input') as HTMLInputElement;
      input.value = typed;
      render(page, { container, hydrate: true });
      return input;
    };
    const input = typedEarly('wdjbm');
    expect(input.value).toBe('WDJB-M');
    await userEvent.setup().type(input, 'j');
    expect(input.value).toBe('WDJB-MJ');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(typedEarly('wdjb-mjht').value).toBe('WDJB-MJHT');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('never puts the caret before a letter that was typed while the scripts loaded', () => {
    const container = document.body.appendChild(document.createElement('div'));
    const field = <CodeInput kind="activation" label="Code" />;
    container.innerHTML = renderToString(field);
    const input = container.querySelector('input') as HTMLInputElement;
    input.focus();
    input.value = 'WDJBM';
    // Where the next letter would go, however soon it comes.
    const puts = vi.spyOn(input, 'setSelectionRange');
    render(field, { container, hydrate: true });
    expect(puts.mock.calls).toEqual([[6, 6]]);
    expect(input.selectionStart).toBe(6);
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

  it('says under a checkbox why it has to be ticked, and takes the focus there', () => {
    render(
      <form>
        <Checkbox label="I agree" note="You can change this later." error="Tick it to go on." />
      </form>,
    );
    const box = screen.getByRole('checkbox', { name: 'I agree' });
    expect(box.getAttribute('aria-invalid')).toBe('true');
    expect(describedBy(box)).toBe('You can change this later. Tick it to go on.');
    expect(focusFirstInvalid(document.querySelector('form') as HTMLFormElement)).toBe(true);
    expect(document.activeElement).toBe(box);
  });

  it('groups radios under a legend and announces a note and a group error', async () => {
    const user = userEvent.setup();
    render(
      <RadioGroup legend="Payout method" note="We pay in dollars." error="Choose one.">
        <Radio name="method" value="iban" label="IBAN" />
        <Radio name="method" value="local" label="Local account" />
      </RadioGroup>,
    );
    const group = screen.getByRole('group', { name: 'Payout method' });
    expect(describedBy(group)).toBe('We pay in dollars. Choose one.');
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

describe('what went wrong (design 2.5, 7.1)', () => {
  it('has its icon beside its words wherever it is said, and never the colour alone', () => {
    render(
      <>
        <TextField label="Email" error="That isn’t an address." />
        <Checkbox label="I agree" error="Tick it to go on." />
        <RadioGroup legend="Payout method" error="Choose one.">
          <Radio name="method" value="iban" label="IBAN" />
        </RadioGroup>
        <ProblemText role="alert">That didn’t go through.</ProblemText>
      </>,
    );
    const said = ['That isn’t an address.', 'Tick it to go on.', 'Choose one.'].map((words) =>
      screen.getByText(words),
    );
    for (const words of [...said, screen.getByText('That didn’t go through.')]) {
      expect(words.previousElementSibling?.tagName).toBe('svg');
      expect(words.previousElementSibling?.getAttribute('aria-hidden')).toBe('true');
    }
    expect(screen.getByRole('alert').textContent).toBe('That didn’t go through.');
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
