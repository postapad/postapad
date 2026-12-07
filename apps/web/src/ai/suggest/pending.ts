// Whether a job's suggestion still waits for the user's answer. Pure; shared by the panel views and the suggestion code.
import type { AiJob } from "@postapad/core";

/** A finished job's suggestion that waits for the user's answer. */
export const isPending = (j: AiJob): boolean =>
  j.state === "done" && j.suggestion !== null && j.decision === null;
