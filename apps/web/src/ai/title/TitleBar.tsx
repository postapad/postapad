// The quiet bar above the editor with the waiting title suggestion of the open note (from the Title skill, run by the
// button or by the automatic mode). It hides itself while the note's body differs from the one the titles were made
// for: such a suggestion would be refused.
import { useEffect, useState } from "preact/hooks";
import { titleBaseMatches } from "@postapad/core";
import { getActiveEditor, subscribeActiveEditor } from "../../editor/commands";
import { getBindingStatus, subscribeBinding } from "../../editor/binding";
import { useLang } from "../../i18n";
import { getAiJobs, subscribeAiHost } from "../panel/host";
import { pendingTitle } from "../suggest/suggestions";
import { TitleOffer } from "./TitleOffer";

function useTick(): void {
  const [, bump] = useState(0);
  useEffect(() => {
    const again = (): void => bump((n) => n + 1);
    let offEditor: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watchEditor = (): void => {
      offEditor?.();
      offEditor =
        getActiveEditor()?.onChange(() => {
          clearTimeout(timer);
          timer = setTimeout(again, 250); // only redraws the bar; nothing is requested from here
        }) ?? null;
    };
    watchEditor();
    const offs = [
      subscribeAiHost(again),
      subscribeBinding(again),
      subscribeActiveEditor(() => {
        watchEditor();
        again();
      }),
    ];
    return () => {
      clearTimeout(timer);
      offEditor?.();
      offs.forEach((off) => off());
    };
  }, []);
}

export function TitleBar() {
  useLang();
  useTick();
  const hit = pendingTitle(getAiJobs(), getBindingStatus().id);
  const ed = getActiveEditor();
  if (!hit || !ed || !titleBaseMatches(ed.getValue(), hit.s.base)) return null;
  return <TitleOffer key={hit.job.id} job={hit.job} s={hit.s} variant="bar" />;
}
