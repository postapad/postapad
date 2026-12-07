import type { AiChatRequest, AiJob } from "@postapad/core";

/** The instruction that asks the model to go on from a cut-off answer. */
export const CONTINUE_PROMPT =
  "Continue exactly where your previous answer stopped. Do not repeat anything you already wrote.";

/** The request that continues `job`'s cut-off answer: the same conversation, the answer so far, then "continue". */
export function continueRequest(job: AiJob): AiChatRequest | null {
  if (!job.sent || job.text === "") return null;
  return {
    ...job.sent,
    messages: [
      ...job.sent.messages,
      { role: "assistant", content: job.text },
      { role: "user", content: CONTINUE_PROMPT },
    ],
  };
}
