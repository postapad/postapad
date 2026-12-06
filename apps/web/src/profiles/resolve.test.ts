import { describe, expect, it } from "vitest";
import { addProfile, emptyRegistry, serializeRegistry, trashProfile } from "@postapad/core";
import { resolveProfileId } from "./resolve";

const P = "01JF0000000000000000000000";
const reg = (r = addProfile(emptyRegistry(), P, "Work", "green", 1)): string =>
  serializeRegistry(r);

describe("resolveProfileId", () => {
  it("defaults when nothing is asked", () => {
    expect(resolveProfileId({ search: "", session: null, registryText: null })).toEqual({
      id: "default",
      notice: null,
    });
  });
  it("address wins over the tab's profile, which wins over the registry's last", () => {
    const text = reg({ ...addProfile(emptyRegistry(), P, "Work", "green", 1), last: P });
    expect(resolveProfileId({ search: "", session: null, registryText: text }).id).toBe(P);
    expect(resolveProfileId({ search: "", session: "default", registryText: text }).id).toBe(
      "default",
    );
    expect(
      resolveProfileId({ search: `?profile=${P}`, session: "default", registryText: reg() }).id,
    ).toBe(P);
  });
  it("note windows and the viewer ignore the tab's profile", () => {
    expect(
      resolveProfileId({ search: "?view=note&note=X", session: P, registryText: reg() }).id,
    ).toBe("default");
    expect(
      resolveProfileId({ search: `?view=note&profile=${P}`, session: null, registryText: reg() })
        .id,
    ).toBe(P);
  });
  it("unknown or trashed profiles fall back with a notice", () => {
    expect(resolveProfileId({ search: "?profile=zzz", session: null, registryText: null })).toEqual(
      {
        id: "default",
        notice: "not-found",
      },
    );
    const trashed = reg(trashProfile(addProfile(emptyRegistry(), P, "Work", "green", 1), P, 5));
    expect(
      resolveProfileId({ search: `?profile=${P}`, session: null, registryText: trashed }),
    ).toEqual({
      id: "default",
      notice: "trashed",
    });
  });
  it("always uses the default profile in the desktop app", () => {
    const text = reg({ ...addProfile(emptyRegistry(), P, "Work", "green", 1), last: P });
    for (const search of ["", `?profile=${P}`, `?view=note&profile=${P}`]) {
      expect(resolveProfileId({ search, session: P, registryText: text, desktop: true })).toEqual({
        id: "default",
        notice: null,
      });
    }
  });
});
