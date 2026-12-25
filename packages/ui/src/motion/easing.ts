import { easing } from '../../tokens';

export type EasingName = keyof typeof easing;

/** A token easing as CSS text. */
export const easingCss = (name: EasingName): string => `cubic-bezier(${easing[name].join(', ')})`;
