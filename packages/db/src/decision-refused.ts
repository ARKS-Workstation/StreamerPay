/**
 * A decision that its item offers and that cannot be carried out at this moment: what it depends on
 * has changed since the founder opened the item. Nothing was decided, and the message says why, for
 * that founder to read.
 */
export class DecisionRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DecisionRefused';
  }
}
