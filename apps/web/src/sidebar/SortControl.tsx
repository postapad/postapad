// Sort control of a note list: a group of icon buttons (tooltips; pressing the active one flips its direction) when
// the row is wide enough, a dropdown with every choice when it is narrow.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Icon, type IconName } from "../icons/Icon";

export interface SortOption {
  key: string;
  icon: IconName;
  /** Short name (also the dropdown's text, followed by the direction). */
  label: string;
  /** Tooltip of the ascending / descending state. */
  asc: string;
  desc: string;
  /** False: one direction only (a manual order). */
  directional: boolean;
  /** The direction a first press picks (dates: newest first). */
  startDesc: boolean;
}

/** Room one button needs, in em. */
const BUTTON_EM = 2.3;

export function SortControl({
  options,
  value,
  desc,
  label,
  testid,
  onChange,
}: {
  options: readonly SortOption[];
  value: string;
  desc: boolean;
  /** Accessible name of the whole control. */
  label: string;
  testid: string;
  onChange: (key: string, desc: boolean) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(true);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const measure = () => {
      const em = parseFloat(getComputedStyle(el).fontSize) || 14;
      setWide(el.clientWidth >= options.length * BUTTON_EM * em);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [options.length]);
  const pick = (o: SortOption) => {
    if (o.key !== value) onChange(o.key, o.startDesc);
    else if (o.directional) onChange(o.key, !desc);
  };
  const current = options.find((o) => o.key === value) ?? options[0]!;
  return (
    <div
      class="sort-control"
      data-testid={testid}
      data-mode={wide ? "buttons" : "select"}
      ref={box}
    >
      {wide ? (
        <div class="sort-buttons" role="group" aria-label={label}>
          {options.map((o) => {
            const active = o.key === current.key;
            const tip =
              active && o.directional
                ? desc
                  ? o.desc
                  : o.asc
                : o.directional
                  ? o.startDesc
                    ? o.desc
                    : o.asc
                  : o.label;
            return (
              <button
                key={o.key}
                type="button"
                class="view-tab sort-button"
                data-testid={`${testid}-${o.key}`}
                data-dir={active && o.directional ? (desc ? "desc" : "asc") : undefined}
                aria-pressed={active}
                aria-label={tip}
                title={tip}
                onClick={() => pick(o)}
              >
                <Icon name={o.icon} size="sm" />
                {active && o.directional && (
                  <Icon name={desc ? "arrowDown" : "arrowUp"} size="sm" class="sort-dir" />
                )}
              </button>
            );
          })}
        </div>
      ) : (
        <select
          class="sidebar-sort"
          data-testid={`${testid}-select`}
          aria-label={label}
          value={`${current.key}:${current.directional && desc ? "desc" : "asc"}`}
          onChange={(e) => {
            const [k, d] = e.currentTarget.value.split(":");
            onChange(k!, d === "desc");
          }}
        >
          {options.flatMap((o) =>
            o.directional
              ? [
                  <option key={`${o.key}:asc`} value={`${o.key}:asc`}>
                    {o.asc}
                  </option>,
                  <option key={`${o.key}:desc`} value={`${o.key}:desc`}>
                    {o.desc}
                  </option>,
                ]
              : [
                  <option key={o.key} value={`${o.key}:asc`}>
                    {o.label}
                  </option>,
                ],
          )}
        </select>
      )}
    </div>
  );
}
