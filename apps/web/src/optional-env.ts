// Browser globals that exist in the DOM typings but can be missing at runtime (unit tests under Node, locked-down
// frames, privacy modes). Reading through this view keeps the existence checks honest for the type checker.
export const optionalGlobal = globalThis as Partial<
  Pick<typeof globalThis, "localStorage" | "addEventListener" | "matchMedia" | "navigator">
>;

/**
 * A view of a DOM object whose members may be missing at runtime (older engines, unit-test DOMs), so that a
 * guard like `maybe(el).scrollIntoView?.()` is typed honestly.
 */
export function maybe<T extends object>(value: T): Partial<T>;
export function maybe<T extends object>(value: T | null | undefined): Partial<T> | null | undefined;
export function maybe<T extends object>(
  value: T | null | undefined,
): Partial<T> | null | undefined {
  return value;
}
