// Classic, synchronous boot script loaded from <head> (before first paint). It must be an external file: the CSP
// (script-src 'self') forbids inline scripts. Its theme and accent lists are copies of THEME_MODES, ACCENT_IDS and UI_STYLES in @postapad/core; test/tokens.test.ts asserts they are equal.
(function () {
  var THEMES = ["system", "light", "dark"];
  var ACCENTS = ["blue", "green", "purple", "orange", "rose", "gray", "mono"];
  var STYLES = ["classic", "cubical"];
  var s = {};
  try {
    s = JSON.parse(localStorage.getItem("postapad:settings") || "{}") || {};
  } catch {
    s = {};
  }
  var root = document.documentElement;
  root.setAttribute("data-theme", THEMES.indexOf(s.theme) >= 0 ? s.theme : "system");
  root.setAttribute("data-accent", ACCENTS.indexOf(s.accent) >= 0 ? s.accent : "blue");
  root.setAttribute("data-style", STYLES.indexOf(s.uiStyle) >= 0 ? s.uiStyle : "classic");
  if (s.highContrast === true) root.setAttribute("data-contrast", "high");
  var f = typeof s.fontScale === "number" ? s.fontScale : 1;
  if (f >= 0.8 && f <= 2) root.style.setProperty("--font-scale", String(f));
  // Browser theme-color = app bar colour (--app-bar-bg). Same values as APP_BAR_COLORS in src/appearance/appearance.ts.
  var BAR = { light: "#f7f8fa", dark: "#252a30", hcLight: "#ffffff", hcDark: "#000000" };
  var BAR_CUBICAL = { light: "#f5f5f5", dark: "#111111" };
  var theme = root.getAttribute("data-theme");
  var dark =
    theme === "dark" ||
    (theme === "system" &&
      typeof matchMedia === "function" &&
      matchMedia("(prefers-color-scheme: dark)").matches);
  var cubical = root.getAttribute("data-style") === "cubical";
  var bar =
    s.highContrast === true
      ? dark
        ? BAR.hcDark
        : BAR.hcLight
      : cubical
        ? dark
          ? BAR_CUBICAL.dark
          : BAR_CUBICAL.light
        : dark
          ? BAR.dark
          : BAR.light;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", bar);
})();
