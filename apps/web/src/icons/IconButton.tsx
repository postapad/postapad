import type { HTMLAttributes } from "preact";
import { Icon, type IconName } from "./Icon";

export interface IconButtonProps extends Omit<
  HTMLAttributes<HTMLButtonElement>,
  "title" | "children"
> {
  icon: IconName;
  /** Accessible name. Always required: icon-only controls need it. */
  label: string;
  /** Tooltip; defaults to label. Add the shortcut hint here, e.g. "Search (Ctrl+K)". */
  title?: string;
  /** Optional visible text. Without it the button is icon-only (.btn--icon). */
  text?: string;
  variant?: "default" | "primary" | "ghost" | "danger";
  size?: "sm" | "md";
}

export function IconButton({
  icon,
  label,
  title,
  text,
  variant = "ghost",
  size = "md",
  class: cls,
  ...rest
}: IconButtonProps) {
  // `class` may be a signal whose toString() is its value, which join() relies on.
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  const classes = [
    "btn",
    variant === "primary" && "btn--primary",
    variant === "ghost" && "btn--ghost",
    variant === "danger" && "btn--ghost btn--danger",
    text === undefined && "btn--icon",
    size === "sm" && "btn--sm",
    cls,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      type="button"
      class={classes}
      title={title ?? label}
      aria-label={text === undefined ? label : undefined}
      {...rest}
    >
      <Icon name={icon} size={size === "sm" ? "sm" : "md"} />
      {text !== undefined && <span>{text}</span>}
    </button>
  );
}
