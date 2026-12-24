/** Over a limit (design 9.3), with the minutes to wait when it is more than one. */
export const tooManyTries = (seconds: number): string =>
  seconds <= 90
    ? 'Too many tries. Wait a minute, then try again.'
    : `Too many tries. Wait ${Math.ceil(seconds / 60)} minutes, then try again.`;
