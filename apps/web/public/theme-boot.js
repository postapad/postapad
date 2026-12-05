// Classic, synchronous boot script loaded from <head> (before first paint). It must be an external file: the CSP
// (script-src 'self') forbids inline scripts. Its theme and accent lists are copies of THEME_MODES and ACCENT_IDS in @postapad/core; test/tokens.test.ts asserts they are equal.
(function () {
  var THEMES = ["system", "light", "dark"];
  var ACCENTS = ["blue", "green", "purple", "orange", "rose", "gray"];
  var s = {};
  try {
    s = JSON.parse(localStorage.getItem("postapad:settings") || "{}") || {};
  } catch {
    s = {};
  }
  var root = document.documentElement;
  root.setAttribute("data-theme", THEMES.indexOf(s.theme) >= 0 ? s.theme : "system");
  root.setAttribute("data-accent", ACCENTS.indexOf(s.accent) >= 0 ? s.accent : "blue");
  if (s.highContrast === true) root.setAttribute("data-contrast", "high");
  var f = typeof s.fontScale === "number" ? s.fontScale : 1;
  if (f >= 0.8 && f <= 2) root.style.setProperty("--font-scale", String(f));
  // Browser theme-color = app bar colour (--app-bar-bg). Same values as APP_BAR_COLORS in src/appearance/appearance.ts.
  var BAR = { light: "#f7f8fa", dark: "#252a30", hcLight: "#ffffff", hcDark: "#000000" };
  var theme = root.getAttribute("data-theme");
  var dark =
    theme === "dark" ||
    (theme === "system" &&
      typeof matchMedia === "function" &&
      matchMedia("(prefers-color-scheme: dark)").matches);
  var bar =
    s.highContrast === true ? (dark ? BAR.hcDark : BAR.hcLight) : dark ? BAR.dark : BAR.light;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", bar);
})();
