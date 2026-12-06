import { t } from "../../i18n";
import { getHideResolved, setHideResolved } from "../store";

/** The "hide done" switch, shared with the other roll-ups (it is remembered on this device). */
export function HideDone() {
  return (
    <label class="views-hide">
      <input
        type="checkbox"
        data-testid="views-hide-resolved"
        checked={getHideResolved()}
        onChange={(e) => setHideResolved(e.currentTarget.checked)}
      />{" "}
      {t("calendar.hideDone", "Hide done")}
    </label>
  );
}
