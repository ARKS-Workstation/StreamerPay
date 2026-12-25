/** A rule that the game does not keep. The message is for whoever writes the SDK. */
export class RuleBroken extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuleBroken';
  }
}

/** A rule: it holds, or this is what the game does wrong. */
export function check(holds: unknown, broken: string): asserts holds {
  if (!holds) throw new RuleBroken(broken);
}
