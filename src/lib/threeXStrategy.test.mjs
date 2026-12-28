import { describe, expect, test } from "bun:test";
import { DerivBot, getThreeXBarrier, hasValidThreeXConfig, isValidThreeXSelection } from "./derivBot.ts";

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
    expect(isValidThreeXSelection([0, 5, 9])).toBe(true);
    expect(isValidThreeXSelection([1, 4, 8, 8])).toBe(false);
    expect(isValidThreeXSelection([1, 4, 10])).toBe(false);
    expect(isValidThreeXSelection([1, 4, 2.5])).toBe(false);
  });
});

function config(triggerMode, overrides = {}) {
  return {
    wsUrl: undefined, token: "", symbol: "1HZ100V", stake: 1,
    targetDigit: 5, repetitionCount: 3, anyRepetitions: 3,
    oddRepetitions: 3, evenRepetitions: 3, stopLoss: 10, takeProfit: 10,
    triggerMode, threeXDigits: [1, 4, 8], threeXRepetitions: 3,
    ...overrides,
  };
}

describe("3x integration", () => {
  for (const mode of ["three_x", "th_dpst"]) {
    test(`${mode} dispatches only selected digits at the configured streak`, () => {
      const bot = new DerivBot(config(mode, { thDpstModes: ["three_x"] }));
      const trades = [];
      bot.placeTrade = (digit, strategy) => trades.push({ digit, strategy });
      bot.state.running = true;
      for (const digit of [6, 6, 6, 4, 4, 4, 4, 2, 2, 2, 8, 8, 8]) {
        bot.handleTick(100 + digit / 100);
      }
      expect(trades).toEqual([
        { digit: 4, strategy: "three_x" },
        { digit: 8, strategy: "three_x" },
      ]);
    });
  }

  test("validates 3x when selected directly or in DPST", () => {
    expect(hasValidThreeXConfig(config("three_x", { threeXDigits: [1, 4] }))).toBe(false);
    expect(hasValidThreeXConfig(config("th_dpst", { threeXDigits: [1, 4] }))).toBe(false);
    expect(hasValidThreeXConfig(config("th_dpst", {
      threeXDigits: [1, 4], thDpstModes: ["specific"],
    }))).toBe(true);
    const bot = new DerivBot(config("three_x", { threeXDigits: [1, 4] }));
    bot.start();
    expect(bot.state.running).toBe(false);
    expect(bot.state.error).toContain("three distinct digits");
  });

  test("wait-for-fail applies to the matching 3x digit", () => {
    const bot = new DerivBot(config("th_dpst", {
      thDpstModes: ["three_x"], waitFailModes: ["three_x"],
    }));
    const trades = [];
    bot.placeTrade = (digit, strategy) => trades.push({ digit, strategy });
    bot.state.running = true;
    for (const digit of [4, 4, 4, 4, 8, 8, 8, 2, 4, 4, 4]) {
      bot.handleTick(100 + digit / 100);
    }
    expect(trades).toEqual([{ digit: 4, strategy: "three_x" }]);
  });
});
