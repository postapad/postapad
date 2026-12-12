// "Move to group..." for a note: the keyboard (and pointer) alternative to dragging a note onto a group.
import type { GroupPath } from "@postapad/core";
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { getBackend, moveNote } from "../notes/store";
import { FormDialog, TargetField, groupErrorText } from "./dialogs";
import { groupChoices, type GroupChoice } from "./groups";
import { moveMany } from "./multi-move";
import { onMoveNoteRequest, type MoveNoteRequest } from "./moveNote";
import "./sidebar.css";

/** Where the dialog reads the groups from and how it moves a note (the groups window asks the main window). */
export interface MoveNoteSource {
  groups: () => Promise<readonly GroupPath[]>;
  move: (id: string, dest: GroupPath) => Promise<unknown>;
}

const localSource: MoveNoteSource = {
  groups: () => getBackend().listGroups(),
  move: moveNote,
};

export function MoveNoteDialog({ source = localSource }: { source?: MoveNoteSource }) {
  useLang();
  const [req, setReq] = useState<MoveNoteRequest | null>(null);
  const [choices, setChoices] = useState<GroupChoice[]>([]);
  const [target, setTarget] = useState<GroupPath>("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onMoveNoteRequest((r) => {
      setError(null);
      setTarget(r.group);
      setReq(r);
      void source
        .groups()
        .then((g) => setChoices(groupChoices(g)))
        .catch((err: unknown) => console.warn("could not read the groups", err));
    });
    return () => onMoveNoteRequest(null);
  }, []);

  const many = req?.ids?.length ?? 1;
  const close = () => {
    const opener = req?.opener;
    setReq(null);
    opener?.focus();
  };
  return (
    <FormDialog
      open={req !== null}
      testid="move-note-dialog"
      title={
        many > 1
          ? t("group.moveNotes.title", "Move {count} notes to group", { count: many })
          : t("group.moveNote.title", "Move note to group")
      }
      confirm={t("group.move.confirm", "Move")}
      error={error}
      onCancel={close}
      onSubmit={() => {
        if (!req) return;
        if (many <= 1 && target === req.group) {
          close();
          return;
        }
        const ids = many > 1 ? [...req.ids!] : [req.id];
        moveMany(ids, (id) => source.move(id, target)).then(close, (err: unknown) => {
          console.warn("could not move the note", err);
          setError(groupErrorText(err));
        });
      }}
    >
      <TargetField
        label={t("group.target", "Group")}
        choices={choices}
        value={target}
        onChange={setTarget}
      />
    </FormDialog>
  );
}
