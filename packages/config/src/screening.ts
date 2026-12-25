/**
 * The names on the sanctions lists that we check payees against (plan 7.4, Creator Terms 16.5), one
 * entry a name, as the list writes it ("DOE, John"). Nobody has told us yet which lists our bank wants
 * (O8). While this is empty, a founder checks each new payee by hand.
 */
export const SANCTIONED_NAMES: readonly string[] = [];
