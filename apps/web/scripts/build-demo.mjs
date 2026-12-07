#!/usr/bin/env node
// Builds the demo: a copy of the app that keeps nothing and makes no network request (see src/demo). Output goes to
// apps/web/dist-demo/ under the base path /demo/. The environment is set here, in plain Node, so the same command
// works in every shell.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
process.env.BASE_PATH = "/demo/";
process.env.VITE_DEMO = "1";
process.chdir(root);
await build({ root });
