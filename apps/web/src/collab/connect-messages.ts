// The words for connect errors and ended connections, in one place so the dialog and the banner say the same thing.
import { t } from "../i18n";
import type { RemoteErrorCode } from "../storage/remote-backend";
import type { ConnectErrorId } from "./connect-flow";

export function connectErrorText(id: ConnectErrorId): string {
  switch (id) {
    case "bad-address":
      return t(
        "remote.err.address",
        "That address does not look right. Use the https:// address of the server (http:// works only for a server on this computer).",
      );
    case "too-many-servers":
      return t(
        "remote.err.tooMany",
        "You have added as many servers as this app can remember. Forget one first.",
      );
    case "not-saved":
      return t(
        "remote.err.notSaved",
        "This browser would not save the address, so the app cannot connect. Check that site data is allowed.",
      );
    case "unreachable":
      return t(
        "remote.err.unreachable",
        "The server cannot be reached. Check the address and your internet connection, and that the server is running.",
      );
    case "wrong-server":
      return t(
        "remote.err.wrongServer",
        "This is not the server your invite came from: its fingerprint is different. Do not continue. Check the address and the fingerprint with the person who invited you.",
      );
    case "incompatible":
      return t(
        "remote.err.incompatible",
        "This server and this app speak different versions. Update the app or the server.",
      );
    case "invite-rejected":
      return t(
        "remote.err.invite",
        "The server did not accept this invite code. It may already have been used, or it may have expired. Ask for a new one.",
      );
    case "already-member":
      return t(
        "remote.err.already",
        "This device has already joined this server. Open its vault from the vault menu.",
      );
    case "invalid-input":
      return t(
        "remote.err.input",
        "The server refused the code or the name. Check the invite code, and use a shorter name.",
      );
    case "rate-limited":
      return t(
        "remote.err.busy",
        "The server is busy or has seen too many attempts. Wait a while and try again.",
      );
    case "outcome-unknown":
      return t(
        "remote.err.unknown",
        "The connection dropped before the server answered, so the invite may have been used. Look in the vault menu; if the vault is not there, ask for a new invite.",
      );
    case "need-code":
      return t("remote.err.needCode", "Enter the invite code.");
    case "need-name":
      return t("remote.err.needName", "Enter a name for this device.");
    case "need-confirm":
      return t(
        "remote.err.needConfirm",
        "Compare the fingerprint with the one you were given, then tick the box, or paste the fingerprint from your invite.",
      );
    case "not-member":
      return t(
        "remote.err.notMember",
        "This device is paired with that computer but is not a member of its vault. Ask its owner for an invite code (Settings > Remote access) and enter it here.",
      );
    case "no-home":
      return t(
        "remote.err.noHome",
        'That computer did not answer. It must be running Postapad with remote access on and "Also reachable through paired devices\' relay" switched on, and a relay must be enabled on both devices.',
      );
    default:
      return t("remote.err.other", "Something went wrong. Try again.");
  }
}

/** Why a connection ended for good (the banner shows it). */
export function endedText(code: RemoteErrorCode): string {
  switch (code) {
    case "removed":
      return t(
        "remote.ended.removed",
        "This device was removed from the server. The notes on the server are untouched.",
      );
    case "unknown-device":
      return t(
        "remote.ended.unknown",
        "The server no longer knows this device. Ask for a new invite if you still need the vault.",
      );
    case "denied":
      return t("remote.ended.denied", "This device may no longer open this vault.");
    default:
      return t("remote.ended.other", "The connection to the server ended.");
  }
}
