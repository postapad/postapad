// The stages of a chain run on its job card: each stage with the model it ran on, its status, its own output and its
// own "what was sent". A stage that has not started yet shows as waiting. Text is rendered as text nodes.
import type { AiJob } from "@postapad/core";
import { t } from "../../i18n";
import { skillLabel } from "../skills/display";
import { getSkillRegistry } from "../skills/store";
import { SentLayers } from "./SentLayers";

const STAGE_STATE: Record<AiJob["state"], () => string> = {
  queued: () => t("ai.status.queued", "Queued"),
  running: () => t("ai.status.running", "Running"),
  done: () => t("ai.status.done", "Done"),
  error: () => t("ai.status.failed", "Failed"),
  cancelled: () => t("ai.status.cancelled", "Cancelled"),
};

function stageName(skillId: string): string {
  const e = getSkillRegistry().getSkill(skillId);
  return e ? skillLabel(e) : skillId;
}

/** The title of a chain card: "Chain: <the skill>". */
export const chainTitle = (job: AiJob): string =>
  t("ai.chain.cardTitle", "Chain: {name}", { name: stageName(job.skillId) });

export function ChainStages({ job, all }: { job: AiJob; all: readonly AiJob[] }) {
  const chain = job.chain;
  if (chain?.kind !== "parent") return null;
  const byId = new Map(all.map((j) => [j.id, j]));
  return (
    <>
      <ol class="ai-stages" data-testid="ai-stages">
        {chain.stages.flatMap((s, i) => {
          const runs = chain.children.filter((c) => c.stage === i);
          const name = `${String(i + 1)}. ${stageName(s.skillId)}${s.role === "check" ? ` (${t("ai.chain.role.check", "check")})` : ""}`;
          if (runs.length === 0)
            return [
              <li
                key={`s${String(i)}`}
                class="ai-stage"
                data-testid="ai-stage"
                data-state="waiting"
              >
                <div class="ai-stage-head">
                  <span>{name}</span>
                  <span class="ai-card-meta">
                    {s.providerId} · {s.model}
                  </span>
                  <span class="ai-status" data-state="queued">
                    {job.state === "running"
                      ? t("ai.chain.waiting", "Waiting")
                      : t("ai.chain.notRun", "Not run")}
                  </span>
                </div>
              </li>,
            ];
          return runs.map((r) => {
            const child = byId.get(r.jobId);
            return (
              <li
                key={r.jobId}
                class="ai-stage"
                data-testid="ai-stage"
                data-state={child?.state ?? "gone"}
              >
                <div class="ai-stage-head">
                  <span>
                    {name}
                    {r.attempt > 0 ? ` · ${t("ai.chain.again", "second run")}` : ""}
                  </span>
                  <span class="ai-card-meta">
                    {child
                      ? `${child.providerId} · ${child.model}`
                      : `${s.providerId} · ${s.model}`}
                  </span>
                  {child && (
                    <span class="ai-status" data-state={child.state}>
                      {STAGE_STATE[child.state]()}
                    </span>
                  )}
                </div>
                {child && child.text !== "" && (
                  <details class="ai-details" data-testid="ai-stage-output">
                    <summary>{t("ai.chain.output", "Output of this stage")}</summary>
                    <div class="ai-text ai-text--muted">{child.text}</div>
                  </details>
                )}
                {child?.sent && (
                  <details class="ai-details" data-testid="ai-stage-sent">
                    <summary>{t("ai.sent", "What was sent")}</summary>
                    <SentLayers layers={child.sent.layers} />
                    <pre class="ai-sent">{JSON.stringify(child.sent, null, 2)}</pre>
                  </details>
                )}
              </li>
            );
          });
        })}
      </ol>
      {chain.stopped && (
        <div class="ai-chain-stop" data-testid="ai-chain-stopped">
          <p>
            {t(
              "ai.chain.stopped",
              "The check in stage {n} found problems, so nothing is suggested. The draft is below.",
              { n: String(chain.stopped.stage + 1) },
            )}
          </p>
          <ul>
            {chain.stopped.issues.map((is, i) => (
              <li key={i}>
                {is.quote !== "" && <q>{is.quote}</q>} {is.problem}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
