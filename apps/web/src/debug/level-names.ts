// The names of the log levels in the UI language (the debug window and Settings).
import { t } from "../i18n";
import type { Level } from "./log-core";

const NAMES: Record<Level, () => string> = {
  error: () => t("debug.level.error", "Error"),
  warn: () => t("debug.level.warn", "Warning"),
  info: () => t("debug.level.info", "Info"),
  debug: () => t("debug.level.debug", "Debug"),
  trace: () => t("debug.level.trace", "Trace (everything)"),
};
export const levelName = (l: Level): string => NAMES[l]();
