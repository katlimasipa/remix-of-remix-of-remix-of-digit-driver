import { describe, expect, test } from "bun:test";
import { DerivBot, getMartingaleStake } from "./derivBot.ts";

function makeBot(overrides = {}) {
  const bot = new DerivBot({
    wsUrl: undefined, token: "", symbol: "1HZ100V", stake: 1,
    martingaleEnabled: true, targetDigit: 5, repetitionCount: 3,
    anyRepetitions: 3, oddRepetitions: 3, evenRepetitions: 3,
    stopLoss: 10, takeProfit: 10, riskMode: "trades", maxTrades: 100,
    triggerMode: "specific", ...overrides,
  });
  const buys = [];
  bot.state.running = true;
  bot.state.balance = 10000;
  bot.send = async (payload) => {
    if (!payload.buy) return {};
    buys.push(payload);
    return { buy: { contract_id: buys.length, buy_price: payload.price } };
  };
  bot.watchContract = () => {};
  return { bot, buys };
}

function settle(bot, id, profit) {
  bot.handleContractUpdate({ contract_id: id, is_sold: true, profit });
}

describe("fixed ×16 martingale", () => {
  test("calculates safe cent stakes", () => {
    expect(getMartingaleStake(0.35, 2, true)).toBe(89.6);
    expect(getMartingaleStake(1, 1000, true)).toBeNull();
    expect(getMartingaleStake(1, -1, true)).toBeNull();
    expect(getMartingaleStake(1, 3, false)).toBe(1);
  });

  test("multiplies after consecutive losses and resets after a win", async () => {
    const { bot, buys } = makeBot();
    for (const [id, profit] of [[1, -1], [2, -16], [3, 1], [4, 1]]) {
      await bot.placeTrade(5, "specific");
      settle(bot, id, profit);
    }
    expect(buys.map((b) => b.price)).toEqual([1, 16, 256, 1]);
    expect(buys.map((b) => b.parameters.amount)).toEqual([1, 16, 256, 1]);
    expect(bot.state.martingaleStep).toBe(0);
  });

  test("turning it off or changing the base stake resets the progression", async () => {
    const { bot, buys } = makeBot();
    await bot.placeTrade(5, "specific");
    settle(bot, 1, -1);
    bot.updateConfig({ martingaleEnabled: false });
    await bot.placeTrade(5, "specific");
    settle(bot, 2, -1);
    bot.updateConfig({ martingaleEnabled: true, stake: 2 });
    await bot.placeTrade(5, "specific");
    bot.updateConfig({ stake: 3 });
    settle(bot, 3, -2);
    await bot.placeTrade(5, "specific");
    expect(buys.map((b) => b.price)).toEqual([1, 1, 2, 3]);
  });

  test("does not buy when the next stake exceeds the balance", async () => {
    const { bot, buys } = makeBot();
    await bot.placeTrade(5, "specific");
    settle(bot, 1, -1);
    bot.state.balance = 10;
    await bot.placeTrade(5, "specific");
    expect(buys).toHaveLength(1);
    expect(bot.state.running).toBe(false);
    expect(bot.state.error).toContain("available balance");
  });

  test("duplicate settlements do not advance the progression twice", async () => {
    const { bot } = makeBot();
    await bot.placeTrade(5, "specific");
    settle(bot, 1, -1);
    settle(bot, 1, -1);
    expect(bot.state.martingaleStep).toBe(1);
  });
});
