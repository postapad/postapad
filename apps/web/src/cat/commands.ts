// The cat's registrations: commands for the palette and the View menu.
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import {
  callCatAction,
  feedAction,
  hasBowl,
  hasToyOut,
  hideCatAction,
  placeBowlAction,
  putAwayToyAction,
  removeBowlAction,
  treatAction,
} from "./actions";
import { isCatEnabled, setCatEnabled } from "./enabled";
import { getUi, showStatus, toggleToy, toggleYarn } from "./toys";

export function registerCatCommands(): void {
  const reg = (id: string, title: () => string, run: () => void, checked?: () => boolean) =>
    registerCommand({ id, title, enabled: isCatEnabled, run, ...(checked ? { checked } : {}) });
  registerCommand({
    id: "view.toggleCat",
    title: () => t("cmd.view.toggleCat", "Toggle cat"),
    checked: isCatEnabled,
    run: () => setCatEnabled(!isCatEnabled()),
  });
  reg("view.summonCat", () => t("cmd.view.summonCat", "Summon cat"), callCatAction);
  reg("view.feedCat", () => t("cmd.view.feedCat", "Feed cat"), feedAction);
  reg("view.placeBowl", () => t("cmd.view.placeBowl", "Place bowl"), placeBowlAction);
  registerCommand({
    id: "view.removeBowl",
    title: () => t("cmd.view.removeBowl", "Remove bowl"),
    enabled: () => isCatEnabled() && hasBowl(),
    run: removeBowlAction,
  });
  reg("view.catTreat", () => t("cmd.view.catTreat", "Give cat a treat"), treatAction);
  reg(
    "view.catWand",
    () => t("cmd.view.catWand", "Cat teaser wand"),
    () => toggleToy("wand"),
    () => getUi().mode === "wand",
  );
  reg(
    "view.catLaser",
    () => t("cmd.view.catLaser", "Cat laser dot"),
    () => toggleToy("laser"),
    () => getUi().mode === "laser",
  );
  reg(
    "view.catYarn",
    () => t("cmd.view.catYarn", "Cat yarn ball"),
    toggleYarn,
    () => getUi().yarn,
  );
  registerCommand({
    id: "view.catPutAway",
    title: () => t("cmd.view.catPutAway", "Put away toy"),
    enabled: () => isCatEnabled() && hasToyOut(),
    run: putAwayToyAction,
  });
  reg("view.catHide", () => t("cmd.view.catHide", "Hide cat for 1 hour"), hideCatAction);
  reg("view.catStatus", () => t("cmd.view.catStatus", "Cat status"), showStatus);
  registerMenuItems("view", [
    "-",
    "view.toggleCat",
    "view.summonCat",
    "view.feedCat",
    "view.placeBowl",
    "view.removeBowl",
    "view.catTreat",
    "view.catWand",
    "view.catLaser",
    "view.catYarn",
    "view.catPutAway",
    "view.catHide",
    "view.catStatus",
  ]);
}
