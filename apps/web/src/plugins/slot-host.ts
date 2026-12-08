// Host side of the plugin slots: a strip of the app (today only `sidebar.bottom`) that plugins fill with a frame of their
// own. Each filled slot gets one frame, created when the strip appears and removed when it goes. A frame that stops by
// itself leaves a notice with "Restart" and "Disable" instead of an empty strip.
import { h, type ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import type { PluginLoader, SlotInfo } from "./loader";
import { getPluginRuntime } from "./runtime";
import type { StopReason } from "./sandbox/transport";

function SlotSurface(p: { loader: PluginLoader; info: SlotInfo }): ComponentChildren {
  const host = useRef<HTMLDivElement>(null);
  const [stopped, setStopped] = useState<StopReason | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const el = host.current;
    if (!el || stopped) return;
    let frame: { close(): void } | null = null;
    try {
      frame = p.loader.mountSlot(p.info.pluginId, p.info.id, el, {
        onStop: (reason) => {
          if (reason !== "closed") setStopped(reason);
        },
      });
    } catch {
      setStopped("failed");
    }
    return () => {
      frame?.close();
    };
  }, [p.loader, p.info.pluginId, p.info.id, attempt, stopped === null]);
  return h(
    "div",
    {
      class: "plugin-slot",
      "data-testid": "plugin-slot",
      "data-plugin": p.info.pluginId,
      role: "region",
      "aria-label": p.info.title,
    },
    stopped
      ? h(
          "div",
          { class: "plugin-view-notice", role: "alert" },
          h("span", null, t("plugins.view.stopped", "This plugin stopped.")),
          h(
            "button",
            {
              type: "button",
              class: "btn btn--sm",
              onClick: () => {
                p.loader.restart(p.info.pluginId);
                setStopped(null);
                setAttempt((n) => n + 1);
              },
            },
            t("plugins.view.restart", "Restart"),
          ),
          h(
            "button",
            {
              type: "button",
              class: "btn btn--sm",
              onClick: () => {
                void p.loader.disable(p.info.pluginId);
              },
            },
            t("plugins.view.disable", "Disable"),
          ),
        )
      : null,
    h("div", { ref: host, class: "plugin-slot-host", hidden: stopped !== null }),
  );
}

/** Every active plugin contribution for the named slot. Renders nothing when no plugin fills it (or in safe mode). */
export function PluginSlots(p: { slot: string }): ComponentChildren {
  useLang();
  const rt = getPluginRuntime();
  const [, bump] = useState(0);
  useEffect(() => {
    if (!rt) return;
    return rt.loader.subscribe(() => bump((n) => n + 1));
  }, [rt]);
  if (!rt) return null;
  const list = rt.loader.listSlots().filter((s) => s.slot === p.slot);
  if (list.length === 0) return null;
  return list.map((info) =>
    h(SlotSurface, { key: `${info.pluginId}/${info.id}`, loader: rt.loader, info }),
  );
}
