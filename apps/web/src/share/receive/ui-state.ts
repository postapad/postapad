// Open state of the Receive dialog (not persisted), and which device the Share dialog is sending to right now (its
// questions are answered there, not in the Receive dialog).
import { useEffect, useState } from "preact/hooks";

let open = false;
const listeners = new Set<() => void>();

function set(next: boolean): void {
  if (next === open) return;
  open = next;
  for (const fn of [...listeners]) fn();
}

let scanOnOpen = false;
/** Opens the dialog; `scan` also starts the QR camera when it opens (File > Scan QR codes). */
export const openReceive = (opts?: { scan?: boolean }): void => {
  scanOnOpen = opts?.scan === true;
  set(true);
};
export const closeReceive = (): void => {
  scanOnOpen = false;
  set(false);
};
/** True when the dialog was opened to scan QR codes (read once, while it renders its first content). */
export const receiveStartsScan = (): boolean => scanOnOpen;
export const receiveOpen = (): boolean => open;

export function useReceiveOpen(): boolean {
  const [v, setV] = useState(open);
  useEffect(() => {
    const fn = (): void => setV(open);
    listeners.add(fn);
    fn();
    return () => void listeners.delete(fn);
  }, []);
  return v;
}

let sendingTo: string | null = null;
/** The Share dialog shows a send to this device (null: none). */
export const setSendPanelDevice = (deviceId: string | null): void => {
  sendingTo = deviceId;
};
export const sendPanelDevice = (): string | null => sendingTo;
