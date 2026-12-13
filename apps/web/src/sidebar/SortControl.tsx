// Sort control of a note list: one small button (the current order's icon and direction) that opens a menu with every
// order spelled out ("Modified, newest first"). It has the same size at every width and in every language.
import { Icon, type IconName } from "../icons/Icon";
import { MenuButton, type MenuEntry } from "../shell/menu-button";

export interface SortOption {
  key: string;
  icon: IconName;
  /** Short name (the entry of a one-direction order). */
  label: string;
  /** The entry text of the ascending / descending order. */
  asc: string;
  desc: string;
  /** False: one direction only (a manual order). */
  directional: boolean;
  /** The direction a first press picks (dates: newest first). */
  startDesc: boolean;
}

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
  const current = options.find((o) => o.key === value) ?? options[0]!;
  const now = current.directional ? (desc ? current.desc : current.asc) : current.label;
  // The order a menu entry stands for: each direction of an order is an entry of its own, the start direction first.
  const entries: MenuEntry[] = options.flatMap((o, i) => {
    if (!o.directional)
      return [
        {
          id: `${testid}-${o.key}`,
          label: o.label,
          icon: o.icon,
          checked: o.key === current.key,
          sepBefore: i > 0,
          run: () => onChange(o.key, false),
        },
      ];
    const dirs = o.startDesc ? [true, false] : [false, true];
    return dirs.map((d, j) => ({
      id: `${testid}-${o.key}-${d ? "desc" : "asc"}`,
      label: d ? o.desc : o.asc,
      icon: o.icon,
      checked: o.key === current.key && d === desc,
      sepBefore: i > 0 && j === 0,
      run: () => onChange(o.key, d),
    }));
  });
  return (
    <span
      class="sort-control"
      data-testid={testid}
      data-key={current.key}
      data-dir={current.directional ? (desc ? "desc" : "asc") : undefined}
    >
      <MenuButton
        entries={entries}
        label={`${label}: ${now}`}
        testid={`${testid}-button`}
        menuTestid={`${testid}-menu`}
        class="sort-trigger"
      >
        <Icon name={current.icon} size="sm" />
        {current.directional && (
          <Icon name={desc ? "arrowDown" : "arrowUp"} size="sm" class="sort-dir" />
        )}
        <Icon name="chevron" size="sm" class="sort-caret" />
      </MenuButton>
    </span>
  );
}
