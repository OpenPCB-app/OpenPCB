export type ActionId = string; // "<verb>_<primaryKey>_<designId>"

export const ACTION_ID_DESC =
  "Stable idempotency key you generate: `<verb>_<primaryKey>_<designId>` " +
  "(e.g. `place_R1_<designId>`, `wire_U1.OUT__R1.1_<designId>`). " +
  "Re-using the same action_id is a safe no-op.";

/**
 * `<verb>_<key>` is enough; the verb is letters and digits and starts with a letter. Ids are kept per actor, chat and design, and a reused id with other arguments is
 * refused, so a missing design id cannot mix up two calls; it would only make a harmless edit wait for the user.
 */
export function isValidActionId(s: string): boolean {
  return /^[A-Za-z][A-Za-z0-9]*_[^_\s].*$/.test(s);
}
