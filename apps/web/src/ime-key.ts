/**
 * True for the key events an IME composition owns. Safari reports the end of a composition with isComposing
 * already false, so the legacy keyCode 229 ("process key") is checked as well.
 */
export function isImeProcessKey(e: KeyboardEvent): boolean {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- no other signal for this case exists
  return e.keyCode === 229;
}

/** True while an IME owns the key: `isComposing`, or the keyCode 229 Safari sends for the key that ends a composition. */
export function isComposingKey(e: KeyboardEvent): boolean {
  return e.isComposing || isImeProcessKey(e);
}
