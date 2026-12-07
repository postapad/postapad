// A note line in a list, rendered from `formatSnippet` parts as elements (never as HTML).
import { Icon } from "../icons/Icon";
import { getLabelDefs } from "../labels/store";
import { formatSnippet } from "./snippet";

export function Snippet({
  text,
  testid,
  plain = false,
}: {
  text: string;
  testid?: string;
  /** Inside a button or heading that already styles its text: no own text class. */
  plain?: boolean;
}) {
  const defs = getLabelDefs();
  const parts = formatSnippet(
    text,
    defs.map((d) => d.name),
  );
  return (
    <span class={plain ? undefined : "views-snippet"} data-testid={testid}>
      {parts.map((p, i) => {
        switch (p.kind) {
          case "strong":
            return <strong key={i}>{p.text}</strong>;
          case "em":
            return <em key={i}>{p.text}</em>;
          case "del":
            return <del key={i}>{p.text}</del>;
          case "code":
            return <code key={i}>{p.text}</code>;
          case "date":
            return (
              <span key={i} class="snip-date">
                {p.sign && <Icon name={p.sign === "due" ? "calendar" : "start"} size="sm" />}
                {p.text}
              </span>
            );
          case "label": {
            const def = defs.find((d) => d.name.toLowerCase() === p.text.toLowerCase());
            return (
              <span
                key={i}
                class={`snip-label label-swatch-${def?.color ?? "gray"}`}
                data-muted={p.muted ? "true" : undefined}
              >
                {p.text}
              </span>
            );
          }
          default:
            return p.text;
        }
      })}
    </span>
  );
}
