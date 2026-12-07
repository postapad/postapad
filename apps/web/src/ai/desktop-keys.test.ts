import { describe, expect, it } from "vitest";
import { AI_KEY_PLACEHOLDER } from "@postapad/core";
import { fakeDesktop } from "../desktop/fake-api";
import { createDesktopKeyStore } from "./desktop-keys";

describe("desktop key store", () => {
  it("sends the key to main once and only ever returns the placeholder", async () => {
    const stored = new Map<string, string>();
    const { api } = fakeDesktop();
    const ai = {
      ...api.ai,
      keys: {
        has: (id: string) => Promise.resolve(stored.has(id)),
        set: (id: string, k: string) => Promise.resolve(void stored.set(id, k)),
        remove: (id: string) => Promise.resolve(void stored.delete(id)),
      },
    };
    const store = createDesktopKeyStore(ai);
    expect(await store.has("p")).toBe(false);
    expect(await store.forRequest("p")).toBeNull();
    await store.set("p", "sk-secret-0123456789", true);
    expect(await store.has("p")).toBe(true);
    expect(await store.forRequest("p")).toBe(AI_KEY_PLACEHOLDER);
    await store.remove("p");
    expect(await store.forRequest("p")).toBeNull();
  });
});
