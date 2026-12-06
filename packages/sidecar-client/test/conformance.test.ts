// Runs the whole storage conformance suite against the real sidecar binary (docs/desktop/SIDECAR-PROTOCOL.md
// section 13.2). Build it first: `cargo build -p postapad-cli` (or set POSTAPAD_BIN).
import { describe, expect, it } from "vitest";
import { defineStorageConformance } from "@postapad/core/storage/conformance";
import { locateBinary, sidecarHarness } from "./harness";

const { path: bin, tried } = locateBinary();
const SUITE_TIMEOUT_MS = 120_000;

if (bin === null && process.env.CI) {
  // CI never skips: a missing binary is a broken pipeline.
  describe("sidecar conformance", () => {
    it("needs the sidecar binary", () => {
      expect.fail(`sidecar binary not found at ${tried}; CI must build it before the tests`);
    });
  });
} else if (bin === null) {
  console.warn(
    `[sidecar-client] conformance against the real sidecar is SKIPPED: no binary at ${tried}. ` +
      "Run `cargo build -p postapad-cli` or set POSTAPAD_BIN.",
  );
  describe.skip(`sidecar conformance (skipped: binary not built at ${tried})`, () => {
    it("is skipped", () => undefined);
  });
} else {
  defineStorageConformance("sidecar conformance", sidecarHarness(bin), {
    describe,
    it: (name, fn) => {
      it(name, fn, SUITE_TIMEOUT_MS);
    },
    todo: (name) => {
      it.todo(name);
    },
  });
}
