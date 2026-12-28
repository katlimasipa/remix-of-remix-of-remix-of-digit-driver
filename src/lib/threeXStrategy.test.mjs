import { describe, expect, test } from "bun:test";
import { getThreeXBarrier } from "./derivBot.ts";

describe("3x strategy trigger", () => {
  const selectedDigits = [1, 4, 8];

  test("triggers on a selected digit at the exact repetition count", () => {
    expect(getThreeXBarrier(4, 3, 3, selectedDigits)).toBe(4);
  });

  test("does not trigger for an unselected digit or a different streak length", () => {
    expect(getThreeXBarrier(6, 3, 3, selectedDigits)).toBeNull();
    expect(getThreeXBarrier(4, 2, 3, selectedDigits)).toBeNull();
    expect(getThreeXBarrier(4, 4, 3, selectedDigits)).toBeNull();
  });

  test("requires three distinct valid selections", () => {
    expect(getThreeXBarrier(4, 3, 3, [1, 1, 4])).toBeNull();
    expect(getThreeXBarrier(4, 3, 3, [1, 4, 8, 9])).toBeNull();
  });
});