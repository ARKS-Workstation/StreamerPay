/** Over a limit (design 9.3), with how long to wait when it is more than a minute. */
export function tooManyTries(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  const wait =
    seconds <= 90
      ? 'a minute'
      : minutes <= 90
        ? `${minutes} minutes`
        : `${Math.ceil(minutes / 60)} hours`;
  return `Too many tries. Wait ${wait}, then try again.`;
}
