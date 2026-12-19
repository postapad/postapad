// Top-bar buttons of plugin views that ask for one (manifest `toolbar`, API 1.2), next to the sticky board button. A click
// opens the view where it first says it fits, or closes it when it is open.
import { useEffect, useState } from "preact/hooks";
import type { ToolbarIcon } from "@postapad/plugin-api";
import { useLang } from "../../i18n";
import { Icon, type IconName } from "../../icons/Icon";
import { getOpenView, openView, subscribeViews } from "../../views/store";
import { getPluginRuntime, subscribePluginRuntime } from "../runtime";
import { isToolbarShown, subscribePluginToolbar } from "../toolbar";

/** The manifest's icon: a built-in name, or its path data drawn as an attribute (never as markup). */
function ToolbarGlyph({ icon }: { icon: ToolbarIcon | undefined }) {
  if (icon && typeof icon === "object")
    return (
      <svg class="icon icon--sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d={icon.path} />
      </svg>
    );
  // A manifest name that the icon set lacks fails to type-check here.
  const name: IconName = icon ?? "plugin";
  return <Icon name={name} size="sm" />;
}

export function PluginToolbarButtons() {
  useLang();
  const [, set] = useState(0);
  useEffect(() => {
    const bump = () => set((n) => n + 1);
    const offs = [subscribeViews(bump), subscribePluginToolbar(bump)];
    let offLoader: (() => void) | null = null;
    const follow = () => {
      offLoader?.();
      offLoader = getPluginRuntime()?.loader.subscribe(bump) ?? null;
      bump();
    };
    offs.push(subscribePluginRuntime(follow));
    follow();
    return () => {
      offs.forEach((off) => off());
      offLoader?.();
    };
  }, []);
  const views = getPluginRuntime()?.loader.listToolbarViews() ?? [];
  const shown = views.filter((v) => isToolbarShown(v.id));
  if (shown.length === 0) return null;
  const open = getOpenView();
  return (
    <>
      {shown.map((v) => {
        const pressed = open === v.id;
        return (
          <button
            key={v.id}
            type="button"
            class="btn btn--ghost btn--sm plugin-toolbar-btn"
            data-testid={`plugin-toolbar-${v.id}`}
            aria-pressed={pressed}
            aria-label={v.title}
            title={v.title}
            onClick={() =>
              openView(pressed ? null : v.id, v.placement[0] === "pane" ? { expanded: true } : {})
            }
          >
            <ToolbarGlyph icon={v.icon} />
          </button>
        );
      })}
    </>
  );
}
