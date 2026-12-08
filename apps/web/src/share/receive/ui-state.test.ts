import { describe, expect, it } from "vitest";
import { closeReceive, openReceive, receiveOpen, receiveStartsScan } from "./ui-state";

describe("receive dialog state", () => {
  it("starts the QR scan only when opened for it, and forgets it on close", () => {
    openReceive();
    expect(receiveOpen()).toBe(true);
    expect(receiveStartsScan()).toBe(false);
    closeReceive();
    openReceive({ scan: true });
    expect(receiveStartsScan()).toBe(true);
    closeReceive();
    expect(receiveOpen()).toBe(false);
    expect(receiveStartsScan()).toBe(false);
  });
});
