// Manage profiles: create, rename, recolour, move to the profile trash, restore, and delete permanently (only from the
// trash, after typing the name). Profiles keep notes apart on this device; they do not lock them.
import {
  ACCENT_IDS,
  DEFAULT_PROFILE_ID,
  isPurging,
  activeProfiles,
  checkProfileName,
  renameProfile,
  restoreProfile,
  trashBlocker,
  trashProfile,
} from "@postapad/core";
import type { AccentId, ProfileEntry } from "@postapad/core";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { isImeProcessKey } from "../ime-key";
import { t, useLang } from "../i18n";
import { accentName } from "../settings/SettingsDialog";
import { showToast } from "../shell/toast";
import { activeProfileId } from "./active";
import { createProfile, switchProfile } from "./commands";
import { profileInUse, purgeProfile } from "./purge";
import { readRegistry, updateRegistry } from "./registry-store";
import { setManageOpen, useManageOpen } from "./ui";
import { profileLabel, useRegistry } from "./view";
import "./profiles.css";

const nameError = (code: string): string =>
  code === "taken"
    ? t("profile.err.taken", "A profile with this name already exists.")
    : code === "too-long"
      ? t("profile.err.long", "The name is too long (40 characters at most).")
      : t("profile.err.empty", "Enter a name for the profile.");

function ColorSelect({
  value,
  onChange,
  testid,
}: {
  value: AccentId;
  onChange: (c: AccentId) => void;
  testid: string;
}) {
  return (
    <span class="profile-color-pick">
      <span class="profile-dot" data-pcolor={value} aria-hidden="true" />
      <select
        class="field"
        aria-label={t("profile.color", "Color")}
        data-testid={testid}
        value={value}
        onChange={(e) => onChange(e.currentTarget.value as AccentId)}
      >
        {ACCENT_IDS.map((c) => (
          <option key={c} value={c}>
            {accentName(c)}
          </option>
        ))}
      </select>
    </span>
  );
}

/** Enter that ends an IME composition must not submit. */
const guardEnter = (e: KeyboardEvent): void => {
  if (e.key === "Enter" && (e.isComposing || isImeProcessKey(e))) e.preventDefault();
};

function ActiveRow({ p, onError }: { p: ProfileEntry; onError: (m: string | null) => void }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [color, setColor] = useState<AccentId>(p.color);
  const isActive = p.id === activeProfileId();

  const startEdit = () => {
    onError(null);
    setName(profileLabel(p));
    setColor(p.color);
    setEditing(true);
  };
  const save = async () => {
    const err = checkProfileName(readRegistry(), name, p.id);
    if (err !== null) {
      onError(nameError(err));
      return;
    }
    try {
      await updateRegistry((r) => renameProfile(r, p.id, name, color));
      onError(null);
      setEditing(false);
    } catch {
      onError(nameError("taken"));
    }
  };
  const trash = async () => {
    onError(null);
    const held = await profileInUse(p.id);
    const why = trashBlocker(readRegistry(), p.id, activeProfileId(), held);
    if (why === "locked") {
      onError(
        t("profile.err.locked", "Close the windows using this profile first, then try again."),
      );
      return;
    }
    if (why !== null) return;
    await updateRegistry((r) => trashProfile(r, p.id, Date.now()));
    showToast(t("profile.toast.trashed", "Profile moved to the trash. Its notes are kept."));
  };

  return (
    <li class="profile-row" data-testid={`profile-row-${p.id}`}>
      <span class="profile-dot" data-pcolor={p.color} aria-hidden="true" />
      {editing ? (
        <form
          class="profile-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
          onKeyDown={guardEnter}
        >
          <input
            type="text"
            class="field"
            autocomplete="off"
            spellcheck={false}
            aria-label={t("profile.name", "Name")}
            data-testid="profile-edit-name"
            value={name}
            ref={(el) => el?.focus()}
            onInput={(e) => setName(e.currentTarget.value)}
          />
          <ColorSelect value={color} onChange={setColor} testid="profile-edit-color" />
          <button type="submit" class="btn btn--sm" data-testid="profile-edit-save">
            {t("profile.save", "Save")}
          </button>
          <button type="button" class="btn btn--sm" onClick={() => setEditing(false)}>
            {t("dialog.cancel", "Cancel")}
          </button>
        </form>
      ) : (
        <>
          <span class="profile-row-name" data-testid="profile-row-name">
            {profileLabel(p)}
            {isActive && (
              <span class="profile-row-tag"> · {t("profile.thisWindow", "this window")}</span>
            )}
          </span>
          <button
            type="button"
            class="btn btn--sm"
            data-testid={`profile-edit-${p.id}`}
            onClick={startEdit}
          >
            {t("profile.edit", "Rename / color")}
          </button>
          <button
            type="button"
            class="btn btn--sm"
            data-testid={`profile-trash-${p.id}`}
            disabled={p.id === DEFAULT_PROFILE_ID || isActive}
            title={
              p.id === DEFAULT_PROFILE_ID
                ? t("profile.err.default", "The default profile cannot be moved to the trash.")
                : isActive
                  ? t("profile.err.active", "Switch to another profile first.")
                  : undefined
            }
            onClick={() => void trash()}
          >
            {t("profile.trash", "Move to trash")}
          </button>
        </>
      )}
    </li>
  );
}

function TrashRow({ p, onError }: { p: ProfileEntry; onError: (m: string | null) => void }) {
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const name = profileLabel(p);

  const restore = async () => {
    onError(null);
    try {
      await updateRegistry((r) => restoreProfile(r, p.id));
    } catch (err) {
      onError(
        err instanceof Error && err.message.includes("being deleted")
          ? t(
              "profile.err.purging",
              "This profile is being deleted and cannot be restored. Finish the deletion with Delete permanently.",
            )
          : t(
              "profile.err.restoreTaken",
              "Another profile uses this name now. Rename it first, then restore.",
            ),
      );
    }
  };
  const purge = async () => {
    setBusy(true);
    onError(null);
    const res = await purgeProfile(p.id, {
      onWaiting: () =>
        onError(t("profile.waiting", "Waiting for other windows that use this profile to close…")),
    });
    setBusy(false);
    if (res === "done") {
      onError(null);
      showToast(t("profile.toast.deleted", "Profile deleted for good."));
    } else
      onError(
        res === "locked"
          ? t("profile.err.locked", "Close the windows using this profile first, then try again.")
          : res === "waiting"
            ? t(
                "profile.err.waiting",
                "Other windows still use this profile. The deletion finishes when they close; the profile cannot be restored meanwhile. Choose Delete permanently again afterwards.",
              )
            : t(
                "profile.err.purge",
                "The deletion did not finish and the profile may be partly deleted. It cannot be restored; choose Delete permanently again to finish.",
              ),
      );
  };

  return (
    <li class="profile-row" data-testid={`profile-trashed-${p.id}`}>
      <span class="profile-dot" data-pcolor={p.color} aria-hidden="true" />
      <span class="profile-row-name">{name}</span>
      {isPurging(p) && (
        <span class="profile-row-tag" data-testid={`profile-purging-${p.id}`}>
          {t("profile.purging", "Being deleted")}
        </span>
      )}
      {confirming ? (
        <form
          class="profile-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed.normalize("NFC").trim() === name.normalize("NFC")) void purge();
          }}
          onKeyDown={guardEnter}
        >
          <label class="profile-check">
            <span>
              {t("profile.purge.type", "This deletes its notes for good. Type {name} to confirm.", {
                name,
              })}
            </span>
          </label>
          <input
            type="text"
            class="field"
            autocomplete="off"
            spellcheck={false}
            aria-label={t("profile.purge.field", "Type the profile name")}
            data-testid="profile-purge-input"
            value={typed}
            ref={(el) => el?.focus()}
            onInput={(e) => setTyped(e.currentTarget.value)}
          />
          <button
            type="submit"
            class="btn btn--sm btn--danger"
            data-testid="profile-purge-confirm"
            disabled={busy || typed.normalize("NFC").trim() !== name.normalize("NFC")}
          >
            {t("profile.purge.confirm", "Delete permanently")}
          </button>
          <button type="button" class="btn btn--sm" onClick={() => setConfirming(false)}>
            {t("dialog.cancel", "Cancel")}
          </button>
        </form>
      ) : (
        <>
          <button
            type="button"
            class="btn btn--sm"
            data-testid={`profile-restore-${p.id}`}
            disabled={isPurging(p)}
            onClick={() => void restore()}
          >
            {t("profile.restore", "Restore")}
          </button>
          <button
            type="button"
            class="btn btn--sm btn--danger"
            data-testid={`profile-purge-${p.id}`}
            onClick={() => {
              setTyped("");
              setConfirming(true);
            }}
          >
            {t("profile.purge", "Delete permanently…")}
          </button>
        </>
      )}
    </li>
  );
}

export function ManageProfilesDialog() {
  useLang();
  const open = useManageOpen();
  const r = useRegistry();
  const ref = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [color, setColor] = useState<AccentId>("blue");
  const [copy, setCopy] = useState(true);
  const [switchNow, setSwitchNow] = useState(true);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);
  useEffect(() => {
    if (!open) {
      setError(null);
      setName("");
    }
  }, [open]);

  const create = async () => {
    const err = checkProfileName(readRegistry(), name);
    if (err !== null) {
      setError(nameError(err));
      return;
    }
    try {
      const created = name;
      const id = await createProfile({ name, color, copySettings: copy });
      setError(null);
      // Text typed while the profile was being created belongs to the next one; keep it.
      setName((current) => (current === created ? "" : current));
      if (switchNow) await switchProfile(id);
      else showToast(t("profile.toast.created", "Profile created."));
    } catch {
      setError(nameError("taken")); // another tab took the name a moment ago
    }
  };

  const trashed = r.profiles.filter((p) => p.trashedAt !== null);
  return (
    <dialog
      ref={ref}
      class="dialog profiles-dialog"
      data-testid="profiles-dialog"
      data-backdrop="guard"
      aria-labelledby="profiles-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        setManageOpen(false);
      }}
    >
      {open && (
        <div class="dialog-body">
          <h2 id="profiles-dialog-title">{t("profile.manage.title", "Manage profiles")}</h2>
          <p class="dialog-note">
            {t("profile.note", "Profiles keep notes apart on this device; they do not lock them.")}
          </p>
          {error && (
            <p class="profiles-error" role="alert" data-testid="profiles-error">
              {error}
            </p>
          )}
          <section class="profiles-section">
            <h3>{t("profile.section.profiles", "Profiles")}</h3>
            <ul class="profile-list">
              {activeProfiles(r).map((p) => (
                <ActiveRow key={p.id} p={p} onError={setError} />
              ))}
            </ul>
          </section>
          <section class="profiles-section">
            <h3>{t("profile.section.new", "New profile")}</h3>
            <form
              class="profile-form"
              onSubmit={(e) => {
                e.preventDefault();
                void create();
              }}
              onKeyDown={guardEnter}
            >
              <input
                type="text"
                class="field"
                autocomplete="off"
                spellcheck={false}
                aria-label={t("profile.name", "Name")}
                placeholder={t("profile.name", "Name")}
                data-testid="profile-new-name"
                value={name}
                onInput={(e) => setName(e.currentTarget.value)}
              />
              <ColorSelect value={color} onChange={setColor} testid="profile-new-color" />
              <label class="profile-check">
                <input
                  type="checkbox"
                  data-testid="profile-new-copy"
                  checked={copy}
                  onChange={(e) => setCopy(e.currentTarget.checked)}
                />
                {t(
                  "profile.copySettings",
                  "Copy note settings (naming, order, labels, history) from this profile",
                )}
              </label>
              <label class="profile-check">
                <input
                  type="checkbox"
                  data-testid="profile-new-switch"
                  checked={switchNow}
                  onChange={(e) => setSwitchNow(e.currentTarget.checked)}
                />
                {t("profile.switchNow", "Switch to it now")}
              </label>
              <button
                type="submit"
                class="btn btn--sm btn--primary"
                data-testid="profile-new-create"
              >
                {t("profile.create", "Create profile")}
              </button>
            </form>
          </section>
          {trashed.length > 0 && (
            <section class="profiles-section" data-testid="profiles-trash">
              <h3>{t("profile.section.trash", "Profile trash")}</h3>
              <ul class="profile-list">
                {trashed.map((p) => (
                  <TrashRow key={p.id} p={p} onError={setError} />
                ))}
              </ul>
            </section>
          )}
          <div class="dialog-actions">
            <button type="button" data-testid="profiles-close" onClick={() => setManageOpen(false)}>
              {t("profile.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
