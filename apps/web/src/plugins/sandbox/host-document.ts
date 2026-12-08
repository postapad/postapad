// The plugin host document: the srcdoc of every plugin frame. A constant built from checked-in sources (the boot
// script and the host policy in csp.ts), never from plugin or note content. It is a srcdoc document rather than a
// page fetched from the app origin because Chromium does not let the service worker answer a sandboxed frame's
// navigation, so a fetched host page would not load offline; a srcdoc document needs no request at all.
import boot from "../../../plugin-host/boot.js?raw";
import { pluginHostCsp } from "../../../csp";

/** Exact text of the inline boot script (its SHA-256 is PLUGIN_BOOT_HASH in both policies). */
export const PLUGIN_BOOT_SCRIPT: string = boot;

/** The host policy is in <head>, so it is in force before the boot script runs. */
export const PLUGIN_HOST_DOCUMENT =
  `<!doctype html><html><head><meta charset="utf-8">` +
  `<meta http-equiv="Content-Security-Policy" content="${pluginHostCsp()}"><title>Plugin</title></head>` +
  `<body><script>${PLUGIN_BOOT_SCRIPT}</script></body></html>`;
