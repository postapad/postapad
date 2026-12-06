// When to restart a crashed sidecar. Pure: the caller supplies the clock and the timer.

/** Seconds to wait before restart attempt 1, 2, 3 ... (the last value repeats). */
export const BACKOFF_SECONDS: readonly number[] = [1, 2, 4, 8, 16, 30];
/** Crashes within the window that end automatic restarts. */
export const MAX_CRASHES = 5;
export const CRASH_WINDOW_MS = 10 * 60 * 1000;

/** Exit codes that are not crashes: usage error, vault unavailable, vault locked. Never restarted. */
export const NO_RESTART_EXIT_CODES: readonly number[] = [2, 3, 4];

export type RestartDecision =
  | { action: "restart"; delayMs: number }
  | { action: "stop"; reason: "exit-code" | "too-many-crashes" };

export class RestartPolicy {
  private crashes: number[] = [];
  private streak = 0;

  /** Records a crash at `now` (epoch ms) with the process exit code (null when killed) and decides. */
  onCrash(now: number, exitCode: number | null): RestartDecision {
    if (exitCode !== null && NO_RESTART_EXIT_CODES.includes(exitCode)) {
      return { action: "stop", reason: "exit-code" };
    }
    this.crashes = this.crashes.filter((t) => now - t < CRASH_WINDOW_MS);
    this.crashes.push(now);
    if (this.crashes.length >= MAX_CRASHES) return { action: "stop", reason: "too-many-crashes" };
    const secs = BACKOFF_SECONDS[Math.min(this.streak, BACKOFF_SECONDS.length - 1)] ?? 30;
    this.streak += 1;
    return { action: "restart", delayMs: secs * 1000 };
  }

  /** A restart reached a working handshake: the next crash starts the backoff over. */
  onHealthy(): void {
    this.streak = 0;
  }
}
