// Which daily relay rooms two paired devices meet in (docs/CRYPTO.md section 3, "Daily room"). Devices never compare
// clocks: each joins its own UTC day's room and, shortly after midnight UTC, also yesterday's, so two devices whose
// clocks disagree by less than ROOM_OVERLAP_MS still share a room.

const DAY_MS = 86_400_000;
/** How long after 00:00 UTC yesterday's room is joined too. */
export const ROOM_OVERLAP_MS = 2 * 3_600_000;

/** The UTC date `YYYY-MM-DD` of a moment. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The UTC days whose rooms to be in at `ms`: today first, then yesterday during the overlap. */
export function roomDays(ms: number): string[] {
  const today = utcDay(ms);
  return ms % DAY_MS < ROOM_OVERLAP_MS ? [today, utcDay(ms - DAY_MS)] : [today];
}

/** Milliseconds until the set of days from `roomDays` changes next. */
export function msUntilRoomChange(ms: number): number {
  const into = ms % DAY_MS;
  return into < ROOM_OVERLAP_MS ? ROOM_OVERLAP_MS - into : DAY_MS - into;
}
