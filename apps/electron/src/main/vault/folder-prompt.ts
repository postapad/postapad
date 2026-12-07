// The question the app asks before it opens a folder as a vault, built from `FolderState`. Pure; the native
// dialog is shown by main. English and Korean, chosen from the OS language (main has no UI language).
import type { FolderState } from "./folder-state";

export type PromptLang = "en" | "ko";

export interface FolderPrompt {
  type: "info" | "question" | "warning" | "error";
  message: string;
  detail: string;
  /** null: the folder cannot be used; the dialog only has a close button. */
  ok: string | null;
  cancel: string;
  /** The safe answer is the default button (Enter does not open a risky folder). */
  defaultCancel: boolean;
}

const date = (ms: number): string => {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${String(d.getFullYear())}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};

const atLeast = (n: number, capped: boolean, lang: PromptLang): string =>
  capped
    ? lang === "ko"
      ? `${String(n)}개 이상`
      : `at least ${String(n)}`
    : lang === "ko"
      ? `${String(n)}개`
      : String(n);

/** Lines that apply to every kind: where the folder sits and what is around it. */
function contextLines(s: FolderState, lang: PromptLang): string[] {
  const ko = lang === "ko";
  const out: string[] = [];
  if (s.insideVault) {
    out.push(
      ko
        ? "• 이 폴더는 다른 저장소 안에 있습니다. 여기 노트는 이미 그 저장소의 노트이기도 해서, 두 저장소에서 같은 파일을 고치게 됩니다."
        : "• This folder is inside another vault. Its notes already belong to that vault, so both vaults would edit the same files.",
    );
  }
  if (s.nestedVaults > 0) {
    out.push(
      ko
        ? `• 안에 다른 저장소가 ${String(s.nestedVaults)}개${s.capped ? " 이상" : ""} 있습니다. 그 노트들이 이 저장소에도 함께 나타납니다.`
        : `• ${atLeast(s.nestedVaults, s.capped, lang)} other vault${s.nestedVaults === 1 ? " is" : "s are"} inside it. Their notes would show up in this vault too.`,
    );
  }
  if (s.projectMarkers.length > 0) {
    out.push(
      ko
        ? `• 프로그램이나 코드 프로젝트 폴더로 보입니다 (${s.projectMarkers.join(", ")}). 잘못 고른 폴더일 가능성이 큽니다.`
        : `• It looks like a program's or a code project's folder (${s.projectMarkers.join(", ")}). It is probably the wrong folder.`,
    );
  }
  if (s.knownElsewhere !== null) {
    out.push(
      ko
        ? `• 같은 저장소를 다른 위치에서 연 적이 있습니다: ${s.knownElsewhere.path} (마지막 ${date(s.knownElsewhere.lastOpenedAt)}). 옮긴 폴더가 아니라 복사본이라면, 한쪽에서 고친 내용은 다른 쪽에 반영되지 않습니다.`
        : `• You opened this same vault at another location: ${s.knownElsewhere.path} (last ${date(s.knownElsewhere.lastOpenedAt)}). If this is a copy rather than the moved folder, edits in one copy do not reach the other.`,
    );
  }
  if (s.replacedHere && s.knownHere !== null) {
    out.push(
      s.marker === "none" || s.marker === "partial"
        ? ko
          ? `• 이 폴더를 저장소로 쓴 적이 있지만 (마지막 ${date(s.knownHere.lastOpenedAt)}) 그 저장소 정보(.postapad)가 지금은 없습니다.`
          : `• You used this folder as a vault before (last ${date(s.knownHere.lastOpenedAt)}), but its vault data (.postapad) is gone now.`
        : ko
          ? `• 이 위치에서 연 적이 있는 저장소와 다른 저장소가 지금 이 자리에 있습니다 (예전 저장소는 마지막 ${date(s.knownHere.lastOpenedAt)}).`
          : `• A different vault is at this location now than the one you opened here before (last ${date(s.knownHere.lastOpenedAt)}).`,
    );
  }
  if (s.marker === "newer") {
    out.push(
      ko
        ? "• 더 새로운 버전의 Postapad로 만든 저장소입니다. 읽기 전용으로 열립니다."
        : "• A newer version of Postapad made this vault. It opens read-only.",
    );
  }
  if (s.marker === "invalid") {
    out.push(
      ko
        ? "• 저장소 설정 파일(.postapad/vault.json)을 읽을 수 없습니다. 기본 설정으로 열리고, 파일은 그대로 둡니다."
        : "• The vault settings file (.postapad/vault.json) cannot be read. The vault opens with default settings; the file is left as it is.",
    );
  }
  return out;
}

/** Facts worth saying that do not make the folder risky. */
function noteLines(s: FolderState, lang: PromptLang): string[] {
  if (s.otherApps.length === 0) return [];
  const apps = s.otherApps.join(", ");
  return [
    lang === "ko"
      ? `• ${apps}도 이 폴더를 씁니다. 두 앱이 같은 마크다운 파일을 고치게 됩니다.`
      : `• ${apps} uses this folder too. Both apps will edit the same Markdown files.`,
  ];
}

function contents(s: FolderState, lang: PromptLang): string {
  const ko = lang === "ko";
  if (ko) {
    return `항목 ${String(s.items)}개 — 하위 폴더까지 마크다운 파일 ${atLeast(s.markdown, s.capped, lang)}, 다른 파일 ${atLeast(s.otherFiles, s.capped, lang)}.`;
  }
  return `${String(s.items)} item${s.items === 1 ? "" : "s"} — with subfolders, ${atLeast(s.markdown, s.capped, lang)} Markdown file${s.markdown === 1 ? "" : "s"} and ${atLeast(s.otherFiles, s.capped, lang)} other file${s.otherFiles === 1 ? "" : "s"}.`;
}

/**
 * What to ask before opening `path` as a vault. `create` is true when a missing folder will be created (the
 * default folder).
 */
export function folderPrompt(
  s: FolderState,
  path: string,
  create: boolean,
  lang: PromptLang,
): FolderPrompt {
  const ko = lang === "ko";
  const cancel = ko ? "취소" : "Cancel";
  const warnings = contextLines(s, lang);
  const risky = warnings.length > 0;
  const extra = [...warnings, ...noteLines(s, lang)];
  const join = (...parts: (string | null)[]): string =>
    // Paragraphs apart; the warnings together as one list at the end.
    [
      path,
      ...parts.filter((p): p is string => p !== null && p !== ""),
      ...(extra.length > 0 ? [extra.join("\n")] : []),
    ].join("\n\n");

  switch (s.kind) {
    case "blocked": {
      const why =
        s.blocked === "not-folder"
          ? ko
            ? "폴더가 아니라 파일입니다."
            : "This is a file, not a folder."
          : s.blocked === "unreadable"
            ? ko
              ? "이 폴더를 읽을 수 없습니다. 권한을 확인하세요."
              : "This folder cannot be read. Check its permissions."
            : ko
              ? "이 폴더의 .postapad가 폴더가 아니라 파일이나 링크입니다. 이 폴더는 저장소로 쓸 수 없습니다."
              : "The .postapad in this folder is a file or a link, not a folder. This folder cannot be a vault.";
      return {
        type: "error",
        message: ko ? "이 폴더는 쓸 수 없습니다." : "This folder cannot be used.",
        detail: [path, why].join("\n\n"),
        ok: null,
        cancel: ko ? "확인" : "OK",
        defaultCancel: true,
      };
    }
    case "missing":
      if (!create) {
        return {
          type: "error",
          message: ko ? "폴더를 찾을 수 없습니다." : "The folder was not found.",
          detail: path,
          ok: null,
          cancel: ko ? "확인" : "OK",
          defaultCancel: true,
        };
      }
      return {
        type: risky ? "warning" : "question",
        message: ko ? "여기에 새 저장소를 만들까요?" : "Create a new vault here?",
        detail: join(
          ko
            ? "이 폴더는 아직 없습니다. Postapad가 폴더를 만들고 노트를 마크다운 파일로 보관합니다."
            : "This folder does not exist yet. Postapad will create it and keep your notes in it as Markdown files.",
        ),
        ok: ko ? "저장소 만들기" : "Create vault",
        cancel,
        defaultCancel: risky,
      };
    case "empty":
      return {
        type: risky ? "warning" : "question",
        message: ko
          ? "빈 폴더입니다. 새 저장소로 만들까요?"
          : "This folder is empty. Make it a new vault?",
        detail: join(
          ko
            ? "Postapad가 이 폴더에 숨김 폴더 .postapad를 만들고 노트를 마크다운 파일로 보관합니다."
            : "Postapad will add a hidden .postapad folder to it and keep your notes in it as Markdown files.",
          s.marker === "partial"
            ? ko
              ? "예전에 쓰다 만 .postapad 폴더가 있습니다. 그 안의 파일은 지우지 않고 이어서 씁니다."
              : "A .postapad folder from an earlier, unfinished open is already there. Nothing in it is deleted; it is completed."
            : null,
        ),
        ok: ko ? "저장소로 만들기" : "Make vault",
        cancel,
        defaultCancel: risky,
      };
    case "foreign":
      return {
        type: "warning",
        message: ko
          ? "비어 있지 않고, Postapad 저장소로 쓴 적이 없는 폴더입니다."
          : "This folder is not empty and has never been a Postapad vault.",
        detail: join(
          contents(s, lang),
          ko
            ? "이 폴더를 열면 Postapad가 숨김 폴더 .postapad를 만들고, 하위 폴더의 모든 마크다운 파일을 노트로 보여 줍니다. 여는 것만으로는 다른 파일을 바꾸지 않지만, 노트를 고치면 그 파일을 다시 쓰고 제목을 바꾸면 파일 이름도 바꿉니다."
            : "If you open it, Postapad adds a hidden .postapad folder and shows every Markdown file below it as a note. Opening changes no other file, but editing a note rewrites its file, and changing a title renames the file.",
          ko
            ? "노트를 새로 시작하려면 취소하고 빈 폴더를 고르세요."
            : "To start a new set of notes, cancel and choose an empty folder.",
        ),
        ok: ko ? "그래도 이 폴더 사용" : "Use this folder anyway",
        cancel,
        defaultCancel: true,
      };
    case "vault-new":
      return {
        type: "warning",
        message: ko
          ? "이 컴퓨터에서 이 위치로 연 적이 없는 Postapad 저장소입니다."
          : "This is a Postapad vault this computer has not opened at this location.",
        detail: join(
          contents(s, lang),
          ko
            ? "다른 컴퓨터, 동기화 폴더나 백업에서 온 저장소일 수 있습니다. 열면 이 저장소의 노트를 보고 고치게 됩니다."
            : "It may come from another computer, a sync folder or a backup. Opening it lets you view and edit its notes.",
        ),
        ok: ko ? "저장소 열기" : "Open vault",
        cancel,
        defaultCancel: true,
      };
    case "vault-known":
      return {
        type: risky ? "warning" : "question",
        message: ko ? "예전에 쓰던 저장소를 열까요?" : "Open the vault you used before?",
        detail: join(
          s.knownHere
            ? ko
              ? `마지막으로 연 날: ${date(s.knownHere.lastOpenedAt)}.`
              : `Last opened ${date(s.knownHere.lastOpenedAt)}.`
            : null,
          contents(s, lang),
        ),
        ok: ko ? "열기" : "Open",
        cancel,
        defaultCancel: risky,
      };
  }
}
