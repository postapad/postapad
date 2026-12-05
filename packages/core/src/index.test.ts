import { describe, expect, it } from "vitest";
import { greeting } from "./index";

describe("greeting", () => {
  it("greets by name", () => {
    expect(greeting("Postapad")).toBe("Hello Postapad");
  });
});
