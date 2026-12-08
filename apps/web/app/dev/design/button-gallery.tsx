'use client';

import {
  Button,
  IconButton,
  SignInButton,
  TooltipProvider,
  type ButtonSize,
  type ButtonVariant,
} from '@sp/ui/components';
import { Copy, Download, Eye, Settings } from 'lucide-react';

import styles from './design.module.css';

/**
 * Buttons in every variant, size and state (design 7.1, 7.2), for one theme panel. Hover, press
 * and focus are shown with `forceState`; the live ones react to the pointer and keyboard.
 */
const VARIANTS: ButtonVariant[] = ['primary', 'secondary', 'ghost', 'danger'];
const SIZES: ButtonSize[] = ['sm', 'md', 'lg'];
const STATES = ['default', 'hover', 'active', 'focus', 'loading', 'disabled'] as const;

const LABEL: Record<ButtonVariant, string> = {
  primary: 'Buy for $26.99',
  secondary: 'Make a link',
  ghost: 'Remove code',
  danger: 'Mark batch paid',
};

export function ButtonGallery({ theme }: { theme: string }) {
  return (
    <TooltipProvider>
      <div className={styles.buttonGallery} data-button-gallery={theme}>
        <table className={styles.stateTable}>
          <thead>
            <tr>
              <th scope="col">
                <span className="sp-visually-hidden">Variant</span>
              </th>
              {STATES.map((state) => (
                <th key={state} scope="col" className="t-body-sm">
                  {state}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {VARIANTS.map((variant) => (
              <tr key={variant}>
                <th scope="row" className="t-body-sm">
                  {variant}
                </th>
                {STATES.map((state) => (
                  <td key={state}>
                    <Button
                      variant={variant}
                      size="md"
                      loading={state === 'loading'}
                      forceState={
                        state === 'hover' || state === 'active' || state === 'focus'
                          ? state
                          : undefined
                      }
                      disabledReason={state === 'disabled' ? 'Add bank details first' : undefined}
                      data-sample={`${theme}:${variant}:${state}`}
                    >
                      {LABEL[variant]}
                    </Button>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>

        <div className={styles.row}>
          {SIZES.map((size) => (
            <Button
              key={size}
              variant="secondary"
              size={size}
              icon={Download}
              data-sample={`${theme}:size:${size}`}
            >
              Download
            </Button>
          ))}
          <Button variant="secondary" icon={Copy} iconPosition="end">
            Copy code
          </Button>
        </div>

        <div className={styles.row}>
          <IconButton icon={Copy} label="Copy link" data-sample={`${theme}:icon:ghost`} />
          <IconButton icon={Settings} label="Settings" variant="secondary" />
          <IconButton icon={Eye} label="Reveal" size="sm" />
          <IconButton icon={Copy} label="Copy link" forceState="hover" />
          <IconButton icon={Copy} label="Copy link" loading />
        </div>

        <div className={styles.signIn}>
          <SignInButton provider="twitch" href="#sign-in-twitch" />
          <SignInButton provider="google" href="#sign-in-google" caption="For YouTube creators" />
          <SignInButton provider="twitch" href="#sign-in-twitch" loading />
        </div>
      </div>
    </TooltipProvider>
  );
}
