import { useEffect, useRef, useState } from "react";
import { DEFAULT_THREE_X_DIGITS, DerivBot, type BotConfig, type BotState } from "@/lib/derivBot";

const DEFAULT_CFG: BotConfig = {
  wsUrl: undefined,
  token: "",
  symbol: "R_100",
  stake: 1,
  martingaleEnabled: false,
  targetDigit: 5,
  repetitionCount: 3,
  anyRepetitions: 3,
  oddRepetitions: 3,
  evenRepetitions: 3,
  sequenceDirection: "up",
  sequenceStart: 0,
  sequenceLength: 2,
  threeXDigits: [...DEFAULT_THREE_X_DIGITS],
  threeXRepetitions: 3,
  stopLoss: 10,
  takeProfit: 10,
  riskMode: "pnl",
  maxTrades: 10,
  stopOnLoss: false,
  triggerMode: "specific",
  thDpstModes: ["specific", "any", "xxxyyy", "odd", "even", "sequence", "three_x"],
  waitFailModes: [],
};


export function useDerivBot() {
  const botRef = useRef<DerivBot | null>(null);
  const [state, setState] = useState<BotState | null>(null);
  const [cfg, setCfg] = useState<BotConfig>(DEFAULT_CFG);

  useEffect(() => {
    const bot = new DerivBot(cfg);
    botRef.current = bot;
    const unsub = bot.subscribe(setState);
    return () => {
      unsub();
      bot.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    botRef.current?.updateConfig(cfg);
  }, [cfg]);

  return {
    state,
    cfg,
    setCfg,
    connect: (wsUrl?: string) => botRef.current?.connect(wsUrl),
    recoverConnection: (wsUrl?: string) => botRef.current?.recoverConnection(wsUrl),
    start: () => botRef.current?.start(),
    stop: () => botRef.current?.stop(),
    reset: () => botRef.current?.resetSession(),
    disconnect: () => botRef.current?.disconnect(),
    onEvent: (fn: (e: import("@/lib/derivBot").BotEvent) => void) =>
      botRef.current?.onEvent(fn),
  };
}
