// The participant list as the bar shows it. DOM-free.
import type { Participant } from "./presence";

/** One entry per device id (this participant first); typing when any of its replicas composes. */
export function chipsOf(list: readonly Participant[]): Participant[] {
  const byDevice = new Map<string, Participant>();
  for (const p of list) {
    const prev = byDevice.get(p.deviceId);
    byDevice.set(
      p.deviceId,
      prev ? { ...prev, self: prev.self || p.self, typing: prev.typing || p.typing } : p,
    );
  }
  return [...byDevice.values()].sort((a, b) => Number(b.self) - Number(a.self));
}
