// Classic, synchronous boot script loaded from <head> (before first paint). It must be an external file: the CSP
// (script-src 'self') forbids inline scripts. Mirrors src/appearance/appearance.ts; keep the lists in sync.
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
})();
