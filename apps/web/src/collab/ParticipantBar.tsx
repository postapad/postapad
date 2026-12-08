// Who is in the live note: one chip per person (a person on two devices of the same account is one chip per
// device id), in the author colour. Shown in the editor header next to the mode badge.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { authorClass } from "../editor/collab/authors";
import { chipsOf } from "../editor/collab/participants";
import type { Participant, Presence } from "../editor/collab/presence";
import "./participant-bar.css";

/** The participants of `presence`, kept up to date. */
export function useParticipants(presence: Presence | null): Participant[] {
  const [list, setList] = useState<Participant[]>(() => presence?.participants() ?? []);
  useEffect(() => {
    if (!presence) {
      setList([]);
      return;
    }
    setList(presence.participants());
    return presence.subscribe(() => setList(presence.participants()));
  }, [presence]);
  return list;
}

export interface ParticipantBarProps {
  participants: readonly Participant[];
  /** The connection badge, e.g. "Co-editing · relayed". */
  badge?: string;
}

export function ParticipantBar({ participants, badge }: ParticipantBarProps) {
  useLang();
  const chips = chipsOf(participants);
  if (chips.length === 0 && !badge) return null;
  return (
    <div
      class="participant-bar"
      role="group"
      aria-label={t("collab.participants", "People in this note")}
      data-testid="participant-bar"
    >
      {badge ? (
        <span class="participant-badge" data-testid="participant-badge">
          {badge}
        </span>
      ) : null}
      <ul class="participant-list">
        {chips.map((p) => {
          const label = p.self
            ? t("collab.participantYou", "{name} (you)", { name: p.name })
            : p.name;
          return (
            <li
              key={p.deviceId}
              class={`participant-chip ${authorClass(p.slot)}`}
              data-testid="participant-chip"
              data-typing={p.typing ? "true" : undefined}
              title={
                p.typing
                  ? t("collab.participantTyping", "{name} is typing", { name: p.name })
                  : label
              }
            >
              <span class="participant-dot" aria-hidden="true" />
              <span class="participant-name">{label}</span>
              {p.typing ? (
                <span class="participant-typing">{t("collab.typingShort", "typing")}</span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
