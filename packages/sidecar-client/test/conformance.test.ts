// Runs the whole storage conformance suite against the real sidecar binary (docs/desktop/SIDECAR-PROTOCOL.md
// section 13.2). Build it first: `cargo build -p postapad-cli` (or set POSTAPAD_BIN).
import { describe, expect, it } from "vitest";
import { defineStorageConformance } from "@postapad/core/storage/conformance";
import { locateBinary, probeEngine, sidecarHarness } from "./harness";

const { path: bin, tried } = locateBinary();
const SUITE_TIMEOUT_MS = 120_000;
// A binary without a vault engine (an older build) counts like a missing binary: skipped locally, a failure in CI.
const problem = bin === null ? null : await probeEngine(bin);

if ((bin === null || problem !== null) && process.env.CI) {
  // CI never skips: a missing binary is a broken pipeline.
  describe("sidecar conformance", () => {
    it("needs the sidecar binary", () => {
      expect.fail(
        problem === null
          ? `sidecar binary not found at ${tried}; CI must build it before the tests`
          : `the sidecar binary at ${tried} cannot serve storage: ${problem}`,
      );
    });
  });
} else if (bin === null || problem !== null) {
  console.warn(
    `[sidecar-client] conformance against the real sidecar is SKIPPED: ${
      problem === null
        ? `no binary at ${tried}`
        : `the binary at ${tried} cannot serve storage (${problem})`
    }. Run \`cargo build -p postapad-cli\` or set POSTAPAD_BIN.`,
  );
  describe.skip(`sidecar conformance (skipped: no usable sidecar binary at ${tried})`, () => {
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
