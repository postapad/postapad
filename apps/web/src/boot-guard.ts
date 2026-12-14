// Framed boot guard: the app never runs inside a frame. If a host or the service worker ever served the app shell at
// the net frame path, the app would otherwise start inside its own hidden network frame. This module is the first
// import of main.tsx, so it throws before any other module's import-time side effects (channels, IDB opens,
// listeners) run. The demo build is the one legitimate embed (the project site shows it in an iframe) and has no net
// frame.
if (window.top !== window && import.meta.env.VITE_DEMO !== "1") {
  throw new Error("the app does not start inside a frame");
}
