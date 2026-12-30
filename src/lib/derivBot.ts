// Browser-side Deriv WebSocket bot — Digits Differ on Volatility 100
// Uses OAuth WebSocket URL with OTP from @deriv/core.

export type TriggerMode = "specific" | "any" | "xxxyyy" | "odd" | "even" | "sequence" | "three_x" | "th_dpst";

// TH DPST Strtgy cycles through these seven sub-strategies, one trade per step,
// then loops back to the beginning until stop-loss / take-profit / manual stop.
const TH_DPST_CYCLE: Exclude<TriggerMode, "th_dpst">[] = [
  "specific",
  "any",
  "xxxyyy",
  "odd",
  "even",
  "sequence",
  "three_x",
];

export type BotConfig = {
  wsUrl: string | undefined;
  fetchNewWsUrl?: () => Promise<string | undefined>;
  token: string;
  symbol: string;
  stake: number;
  /** Multiply the previous stake by 16 after each loss when enabled. */
  martingaleEnabled?: boolean;
  targetDigit: number;
  repetitionCount: number;
  anyRepetitions: number;
  oddRepetitions: number;
  evenRepetitions: number;
  /** Sequence strategy: digits climbing (up) or falling (down) one step at a time, wrapping 9-0. */
  sequenceDirection?: "up" | "down";
  /** Digit the sequence must start from; null = any start digit. */
  sequenceStart?: number | null;
  /** How many digits in a row form the sequence before entering. */
  sequenceLength?: number;
  /** 3x strategy: exactly three digits that may trigger an entry. */
  threeXDigits?: number[];
  /** 3x strategy: consecutive repetitions required for an entry. */
  threeXRepetitions?: number;
  stopLoss: number;
  takeProfit: number;
  /** "pnl" = stop by Take Profit / Stop Loss; "trades" = stop after a set number of trades. */
  riskMode?: "pnl" | "trades";
  /** Trades to place before stopping (riskMode "trades"). */
  maxTrades?: number;
  /** Stop immediately after any losing trade (riskMode "trades"). */
  stopOnLoss?: boolean;
  triggerMode: TriggerMode;
  /** Sub-strategies included in the TH DPST cycle. Empty/undefined = all strategies. */
  thDpstModes?: Exclude<TriggerMode, "th_dpst">[];
  /** Strategies that must see one failed cycle before a real trade is entered. */
  waitFailModes?: Exclude<TriggerMode, "th_dpst">[];
};

export type Trade = {
  id: string;
  time: number;
  digit: number;
  buyPrice: number;
  payout?: number;
  profit?: number;
  status: "open" | "won" | "lost";
  mode: TriggerMode;
};

export type BotState = {
  connected: boolean;
  running: boolean;
  authorized: boolean;
  balance: number | null;
  currency: string;
  lastDigit: number | null;
  lastPrice: number | null;
  streak: number;
  streakDigit: number | null;
  ticks: { price: number; digit: number; time: number }[];
  trades: Trade[];
  pnl: number;
  wins: number;
  losses: number;
  totalTrades: number;
  error: string | null;
  pendingTrade: boolean;
  martingaleStep: number;
  remainingCycle: Exclude<TriggerMode, "th_dpst">[];
  /** Whether a prior occurrence has already failed (armed to trade next time), per strategy. */
  patternArmed: Record<Exclude<TriggerMode, "th_dpst">, boolean>;
  /** The current active digit for the sequence strategy. */
  sequenceCurrentDigit: number | null;
};

export type StopReason = "manual" | "stop_loss" | "take_profit" | "trade_limit" | "loss_stop" | "stake_limit";

export type BotEvent =
  | { type: "trade_settled"; trade: Trade; pnl: number }
  | { type: "stop_loss"; pnl: number }
  | { type: "take_profit"; pnl: number }
  | { type: "bot_started" }
  | { type: "bot_stopped"; reason: StopReason };

type Listener = (s: BotState) => void;
type EventListener = (e: BotEvent) => void;

const SYMBOL = "1HZ100V";

type SubMode = Exclude<TriggerMode, "th_dpst">;
const SUB_MODES: SubMode[] = ["specific", "any", "xxxyyy", "odd", "even", "sequence", "three_x"];
export const DEFAULT_THREE_X_DIGITS = [0, 1, 2] as const;
export const MARTINGALE_MULTIPLIER = 16;

/** Returns null if the next stake cannot be represented safely in cents. */
export function getMartingaleStake(base: number, step: number, enabled: boolean): number | null {
  if (!enabled) return base;
  if (!Number.isFinite(base) || base <= 0 || !Number.isSafeInteger(step) || step < 0) return null;
  const cents = Math.round(base * 100) * MARTINGALE_MULTIPLIER ** step;
  return Number.isSafeInteger(cents) && cents > 0 ? cents / 100 : null;
}

export function isValidThreeXSelection(digits: readonly number[]): boolean {
  return digits.length === 3 && new Set(digits).size === 3 &&
    digits.every((digit) => Number.isInteger(digit) && digit >= 0 && digit <= 9);
}

export function hasValidThreeXConfig(cfg: BotConfig): boolean {
  const usesThreeX = cfg.triggerMode === "three_x" ||
    (cfg.triggerMode === "th_dpst" && (!cfg.thDpstModes?.length || cfg.thDpstModes.includes("three_x")));
  return !usesThreeX || isValidThreeXSelection(cfg.threeXDigits ?? DEFAULT_THREE_X_DIGITS);
}

function emptyArmed(): Record<SubMode, boolean> {
  return { specific: false, any: false, xxxyyy: false, odd: false, even: false, sequence: false, three_x: false };
}

function emptyWatch(): Record<SubMode, number | null> {
  return { specific: null, any: null, xxxyyy: null, odd: null, even: null, sequence: null, three_x: null };
}

export function getThreeXBarrier(
  digit: number,
  streak: number,
  repetitions: number,
  selectedDigits: readonly number[],
): number | null {
  const requiredRepetitions = Number.isFinite(repetitions) ? Math.max(1, Math.floor(repetitions)) : 1;
  if (!isValidThreeXSelection(selectedDigits) || !selectedDigits.includes(digit) || streak !== requiredRepetitions) {
    return null;
  }
  return digit;
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export class DerivBot {
  private ws: WebSocket | null = null;
  private cfg: BotConfig;
  private listeners: Set<Listener> = new Set();
  private eventListeners: Set<EventListener> = new Set();
  private state: BotState = {
    connected: false,
    running: false,
    authorized: false,
    balance: null,
    currency: "USD",
    lastDigit: null,
    lastPrice: null,
    streak: 0,
    streakDigit: null,
    ticks: [],
    trades: [],
    pnl: 0,
    wins: 0,
    losses: 0,
    totalTrades: 0,
    error: null,
    pendingTrade: false,
    martingaleStep: 0,
    remainingCycle: [...TH_DPST_CYCLE],
    patternArmed: emptyArmed(),
    sequenceCurrentDigit: 0,
  };
  private sequenceCurrentDigit: number = 0;
  private reqId = 1;
  private pending = new Map<number, (msg: any) => void>();
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private cooldown = 0;
  private streakDigit: number | null = null;
  private watchedContracts = new Set<string>();
  private settledContracts = new Set<string>();
  private martingaleRevision = 0;
  private tradeMartingaleRevisions = new Map<string, number>();
  private wasAuthorized = false;
  private intentionalDisconnect = true;
  private reconnectAttempts = 0;
  private patternWatch: Record<SubMode, number | null> = emptyWatch();
  /** The exact barrier digit whose cycle failed, per strategy. Only that digit may be traded. */
  private armedDigit: Record<SubMode, number | null> = emptyWatch();

  /** Sub-strategies selected for the TH DPST cycle (defaults to all strategies). */
  private cycleModes(): Exclude<TriggerMode, "th_dpst">[] {
    const sel = this.cfg.thDpstModes?.filter((m) => TH_DPST_CYCLE.includes(m)) ?? [];
    return sel.length ? sel : [...TH_DPST_CYCLE];
  }

  private shuffleArray<T>(array: T[]): T[] {
    const arr = [...array];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  constructor(cfg: BotConfig) {
    this.cfg = cfg;
    this.sequenceCurrentDigit = cfg.sequenceStart ?? 0;
    this.state.sequenceCurrentDigit = this.sequenceCurrentDigit;
    if (cfg.triggerMode === "th_dpst") {
      this.state.remainingCycle = this.shuffleArray(this.cycleModes());
    }
  }

  subscribe(fn: Listener) {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  onEvent(fn: EventListener) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  private fire(e: BotEvent) {
    this.eventListeners.forEach((l) => {
      try {
        l(e);
      } catch {
        /* ignore */
      }
    });
  }

  private emit() {
    const snap = {
      ...this.state,
      ticks: this.state.ticks.slice(),
      trades: this.state.trades.slice(),
    };
    this.listeners.forEach((l) => l(snap));
  }

  private patch(p: Partial<BotState>) {
    this.state = { ...this.state, ...p };
    this.emit();
  }

  updateConfig(p: Partial<BotConfig>) {
    const previousUrl = this.cfg.wsUrl;
    const previousModes = (this.cfg.thDpstModes ?? []).join(",");
    const previousTrigger = this.cfg.triggerMode;
    const previousStake = this.cfg.stake;
    const previousMartingale = !!this.cfg.martingaleEnabled;
    this.cfg = { ...this.cfg, ...p };
    if (this.cfg.stake !== previousStake || !!this.cfg.martingaleEnabled !== previousMartingale) {
      this.martingaleRevision += 1;
      this.patch({ martingaleStep: 0 });
    }
    if (this.state.running && !hasValidThreeXConfig(this.cfg)) {
      this.stop();
      this.patch({ error: "Select exactly three distinct digits for 3x." });
    }
    if (
      (p.thDpstModes !== undefined && p.thDpstModes.join(",") !== previousModes) ||
      (p.triggerMode !== undefined && p.triggerMode !== previousTrigger)
    ) {
      this.patch({ remainingCycle: this.shuffleArray(this.cycleModes()) });
    }
    if (p.sequenceStart !== undefined && !this.state.running) {
      this.sequenceCurrentDigit = p.sequenceStart ?? 0;
      this.patch({ sequenceCurrentDigit: this.sequenceCurrentDigit });
    }
    if (
      p.wsUrl &&
      p.wsUrl !== previousUrl &&
      this.wasAuthorized &&
      !this.intentionalDisconnect &&
      (!this.ws || this.ws.readyState === WebSocket.CLOSED)
    ) {
      this.scheduleReconnect(0);
    }
  }

  connect(wsUrl?: string) {
    if (wsUrl) this.cfg = { ...this.cfg, wsUrl };
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    )
      return;
    if (!this.cfg.wsUrl) {
      this.patch({ error: "Missing WebSocket URL" });
      return;
    }
    this.intentionalDisconnect = false;
    this.patch({ error: null });
    const ws = new WebSocket(this.cfg.wsUrl);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.patch({ connected: true, authorized: true });
      this.wasAuthorized = true;
      this.reconnectAttempts = 0;
      this.send({ balance: 1, subscribe: 1 }).catch(() => {});
      this.send({ ticks: SYMBOL, subscribe: 1 }).catch(() => {});
      this.startHeartbeat();
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      try {
        this.onMessage(JSON.parse(e.data));
      } catch {
        /* ignore malformed frames */
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.stopHeartbeat();
      this.ws = null;
      this.patch({ connected: false, authorized: false });
      // Auto-reconnect if we were previously connected (running OR just idle).
      if (this.wasAuthorized && !this.intentionalDisconnect) this.scheduleReconnect();
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      if (this.wasAuthorized && !this.intentionalDisconnect) {
        this.patch({ error: null });
      } else {
        this.patch({ error: "WebSocket connection failed" });
      }
    };
  }

  async recoverConnection(wsUrl?: string) {
    if (wsUrl) this.cfg = { ...this.cfg, wsUrl };
    this.intentionalDisconnect = false;

    if (
      !this.ws ||
      this.ws.readyState === WebSocket.CLOSED ||
      this.ws.readyState === WebSocket.CLOSING
    ) {
      this.forceReconnect();
      return;
    }

    if (this.ws.readyState === WebSocket.CONNECTING) return;

    try {
      await this.send({ ping: 1 }, 3500);
    } catch {
      this.forceReconnect();
    }
  }

  private forceReconnect(wsUrl?: string) {
    if (wsUrl) this.cfg = { ...this.cfg, wsUrl };
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    const staleSocket = this.ws;
    this.ws = null;
    try {
      staleSocket?.close();
    } catch {
      /* ignore */
    }
    this.pending.clear();
    this.patch({ connected: false, authorized: false, error: null });
    this.connect();
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.pingTimer = window.setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ ping: 1 }));
        } catch {
          /* ignore */
        }
      }
    }, 20_000);
  }

  private stopHeartbeat() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleReconnect(delay?: number) {
    if (this.intentionalDisconnect) return;
    if (this.reconnectTimer) return;
    const reconnectDelay =
      delay ?? Math.min(30_000, 1000 * 2 ** Math.min(this.reconnectAttempts, 5));
    this.reconnectAttempts += 1;
    this.reconnectTimer = window.setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.cfg.fetchNewWsUrl) {
        try {
          const newUrl = await this.cfg.fetchNewWsUrl();
          if (newUrl) this.cfg.wsUrl = newUrl;
        } catch (e) {
          console.error("Failed to fetch new ws url for reconnect", e);
        }
      }
      this.connect();
    }, reconnectDelay);
  }

  private send(payload: any, timeoutMs = 15000): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("WS not open"));
        return;
      }
      const req_id = this.reqId++;
      this.pending.set(req_id, resolve);
      this.ws.send(JSON.stringify({ ...payload, req_id }));
      setTimeout(() => {
        if (this.pending.has(req_id)) {
          this.pending.delete(req_id);
          reject(new Error("Request timeout"));
        }
      }, timeoutMs);
    });
  }

  private onMessage(msg: any) {
    if (msg.req_id && this.pending.has(msg.req_id)) {
      const fn = this.pending.get(msg.req_id)!;
      this.pending.delete(msg.req_id);
      fn(msg);
    }

    if (msg.error && !msg.req_id) {
      this.patch({ error: msg.error.message });
      if (msg.error.code === "InvalidToken") this.patch({ authorized: false });
    }

    if (msg.msg_type === "balance" && msg.balance) {
      this.patch({
        balance: asFiniteNumber(msg.balance.balance),
        currency: msg.balance.currency,
      });
    }

    if (msg.msg_type === "tick" && msg.tick) {
      const quote = asFiniteNumber(msg.tick.quote, NaN);
      if (Number.isFinite(quote)) this.handleTick(quote);
    }

    if (msg.msg_type === "proposal_open_contract" && msg.proposal_open_contract) {
      this.handleContractUpdate(msg.proposal_open_contract);
    }
  }

  private lastDigitOf(price: number): number {
    const s = price.toFixed(2);
    return parseInt(s[s.length - 1], 10);
  }

  private handleTick(price: number) {
    const digit = this.lastDigitOf(price);
    const tick = { price, digit, time: Date.now() };
    const ticks = [tick, ...this.state.ticks].slice(0, 60);

    // Universal streak: track consecutive runs of the same digit
    let streak = this.state.streak;
    if (this.streakDigit === digit) {
      streak += 1;
    } else {
      streak = 1;
      this.streakDigit = digit;
    }
    const streakDigit = digit;

    this.patch({ lastDigit: digit, lastPrice: price, ticks, streak, streakDigit });

    if (this.cooldown > 0) this.cooldown -= 1;

    // Resolve a skipped (virtual) trade on the following tick. A DIGITDIFF
    // cycle has failed only when the next digit repeats its barrier. For
    // example, a 4-repetition trigger must first become 5 repetitions, and an
    // XXXYYY trigger must first become XXXYYYY. A virtual win stays waiting.
    let armed = this.state.patternArmed;
    let armedChanged = false;
    SUB_MODES.forEach((m) => {
      const watchedBarrier = this.patternWatch[m];
      if (watchedBarrier === null) return;
      this.patternWatch[m] = null;
      if (digit === watchedBarrier) {
        armed = { ...armed, [m]: true };
        this.armedDigit[m] = watchedBarrier;
        armedChanged = true;
      }
    });
    if (armedChanged) this.patch({ patternArmed: armed });

    // Pattern buffer for xxxyyy (three of one digit, then three of another)
    let xxxyyyBarrier: number | null = null;

    if (this.state.ticks.length >= 6) {
      const t0 = this.state.ticks[0].digit;
      const t1 = this.state.ticks[1].digit;
      const t2 = this.state.ticks[2].digit;
      const t3 = this.state.ticks[3].digit;
      const t4 = this.state.ticks[4].digit;
      const t5 = this.state.ticks[5].digit;

      if (t0 === t1 && t1 === t2 && t3 === t4 && t4 === t5 && t0 !== t3) {
        xxxyyyBarrier = t0; // Y is the barrier
      }
    }

    // Sequence (sequential digit repetitions): current target digit repeats N times.
    // e.g. Starting with digit 0 and 2 reps waits for 00 -> barrier is 0 (Differ != 0).
    const seqTarget = this.sequenceCurrentDigit ?? this.cfg.sequenceStart ?? 0;
    const seqReps = Math.max(1, Math.floor(this.cfg.sequenceLength ?? 2));
    const sequenceBarrier = (digit === seqTarget && streak === seqReps) ? seqTarget : null;

    // Raw trigger (barrier digit) per strategy, before wait-for-fail gating.
    const rawBarrier = (m: SubMode): number | null => {
      if (m === "xxxyyy") return xxxyyyBarrier;
      if (m === "sequence") return sequenceBarrier;
      if (m === "three_x")
        return getThreeXBarrier(
          digit,
          streak,
          this.cfg.threeXRepetitions ?? 3,
          this.cfg.threeXDigits ?? DEFAULT_THREE_X_DIGITS,
        );
      if (m === "any") return streak === this.cfg.anyRepetitions ? digit : null;
      if (m === "odd") return digit % 2 !== 0 && streak === this.cfg.oddRepetitions ? digit : null;
      if (m === "even")
        return digit % 2 === 0 && streak === this.cfg.evenRepetitions ? digit : null;
      return digit === this.cfg.targetDigit && streak === this.cfg.repetitionCount
        ? this.cfg.targetDigit
        : null;
    };

    if (this.state.running && !this.state.pendingTrade && this.cooldown === 0) {
      const availableModes =
        this.cfg.triggerMode === "th_dpst" ? this.state.remainingCycle : [this.cfg.triggerMode];
      const waitModes = this.cfg.waitFailModes ?? [];

      let triggeredMode: SubMode | null = null;
      let barrier: number | null = null;

      for (const m of availableModes) {
        const b = rawBarrier(m);
        if (b === null) continue;
        if (waitModes.includes(m)) {
          const armedFor = this.armedDigit[m];
          if (!this.state.patternArmed[m] || armedFor === null) {
            // Observe this occurrence as a virtual trade; trade only after it fails.
            this.patternWatch[m] = b;
            continue;
          }
          if (armedFor !== b) {
            // A different digit triggered. Keep waiting for the digit that failed,
            // and start watching this one too in case it fails next.
            this.patternWatch[m] = b;
            continue;
          }
        }
        triggeredMode = m;
        barrier = b;
        break;
      }

      if (triggeredMode !== null && barrier !== null) {
        this.placeTrade(barrier, triggeredMode);
      }
    }
  }

  private async placeTrade(barrierDigit: number, mode: Exclude<TriggerMode, "th_dpst">) {
    const martingaleEnabled = !!this.cfg.martingaleEnabled;
    const revision = this.martingaleRevision;
    const stake = getMartingaleStake(this.cfg.stake, this.state.martingaleStep, martingaleEnabled);
    if (martingaleEnabled && (stake === null || this.state.balance === null || stake > this.state.balance)) {
      this.stop("stake_limit");
      this.patch({ error: stake === null
        ? "Martingale stopped because the next stake is too large to calculate safely."
        : "Martingale stopped because the next stake exceeds the available balance or the balance is unavailable." });
      return;
    }
    if (stake === null) return;
    // Fire the buy on the wire first, before any state or UI work, so it reaches
    // Deriv on the same tick that triggered it.
    const signalAt = Date.now();
    const buyPromise = this.send({
      buy: 1,
      price: stake,
      parameters: {
        amount: stake,
        basis: "stake",
        contract_type: "DIGITDIFF",
        currency: this.state.currency || "USD",
        duration: 1,
        duration_unit: "t",
        underlying_symbol: SYMBOL,
        barrier: String(barrierDigit),
      },
    });
    if (this.cfg.triggerMode === "th_dpst") {
      const allowed = this.cycleModes();
      let nextCycle = this.state.remainingCycle.filter((m) => m !== mode && allowed.includes(m));
      if (nextCycle.length === 0) {
        nextCycle = this.shuffleArray(allowed);
      }
      this.patch({ pendingTrade: true, streak: 0, streakDigit: null, remainingCycle: nextCycle });
    } else {
      this.patch({ pendingTrade: true, streak: 0, streakDigit: null });
    }
    if (mode === "sequence") {
      const step = this.cfg.sequenceDirection === "down" ? 9 : 1;
      this.sequenceCurrentDigit = (this.sequenceCurrentDigit + step) % 10;
      this.patch({ sequenceCurrentDigit: this.sequenceCurrentDigit });
    }
    this.patternWatch[mode] = null;
    this.armedDigit[mode] = null;
    this.patch({ patternArmed: { ...this.state.patternArmed, [mode]: false } });

    this.streakDigit = null;
    this.cooldown = 2;

    try {
      const buy = await buyPromise;
      if (buy.error) throw new Error(buy.error.message);

      const contractId = buy.buy.contract_id;
      if (martingaleEnabled) this.tradeMartingaleRevisions.set(String(contractId), revision);
      const trade: Trade = {
        id: String(contractId),
        time: signalAt,
        digit: barrierDigit,
        buyPrice: asFiniteNumber(buy.buy.buy_price, stake),
        status: "open",
        mode,
      };
      this.patch({ trades: [trade, ...this.state.trades].slice(0, 100) });

      this.send({
        proposal_open_contract: 1,
        contract_id: contractId,
        subscribe: 1,
      }).catch(() => {});

      this.watchContract(String(contractId));
    } catch (e: any) {
      this.patch({ error: e?.message || "Trade failed", pendingTrade: false });
    }
  }

  private watchContract(contractId: string) {
    if (this.watchedContracts.has(contractId)) return;
    this.watchedContracts.add(contractId);
    const startedAt = Date.now();
    const MAX_WAIT = 60_000;
    const POLL_MS = 1500;

    const poll = async () => {
      const t = this.state.trades.find((x) => x.id === contractId);
      if (!t || t.status !== "open") {
        this.watchedContracts.delete(contractId);
        return;
      }
      if (Date.now() - startedAt > MAX_WAIT) {
        this.watchedContracts.delete(contractId);
        if (this.state.pendingTrade) {
          this.patch({
            pendingTrade: false,
            error: "Contract settlement timeout — released lock",
          });
        }
        return;
      }
      try {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          const res = await this.send({
            proposal_open_contract: 1,
            contract_id: Number(contractId),
          });
          if (res?.proposal_open_contract) {
            this.handleContractUpdate(res.proposal_open_contract);
          }
        }
      } catch {
        /* retry */
      }
      const after = this.state.trades.find((x) => x.id === contractId);
      if (after && after.status === "open") {
        window.setTimeout(poll, POLL_MS);
      } else {
        this.watchedContracts.delete(contractId);
      }
    };

    window.setTimeout(poll, POLL_MS);
  }

  private handleContractUpdate(c: any) {
    const settled = c.is_sold || c.is_expired || c.status === "won" || c.status === "lost";
    if (!settled) return;

    const contractId = String(c.contract_id);
    const existing = this.state.trades.find((t) => t.id === contractId);
    if (!existing || existing.status !== "open" || this.settledContracts.has(contractId)) {
      this.watchedContracts.delete(contractId);
      if (existing?.status === "open") this.patch({ pendingTrade: false });
      return;
    }

    this.settledContracts.add(contractId);
    this.watchedContracts.delete(contractId);
    const profit = asFiniteNumber(
      c.profit ?? asFiniteNumber(c.sell_price) - asFiniteNumber(c.buy_price),
    );
    const status: Trade["status"] = c.status === "won" || c.status === "lost"
      ? c.status
      : profit >= 0 ? "won" : "lost";
    const trades = this.state.trades.map((t) =>
      t.id === contractId ? { ...t, status, profit, payout: asFiniteNumber(c.payout) } : t,
    );
    const pnl = this.state.pnl + profit;
    const wins = this.state.wins + (status === "won" ? 1 : 0);
    const losses = this.state.losses + (status === "lost" ? 1 : 0);
    const totalTrades = this.state.totalTrades + 1;

    const revision = this.tradeMartingaleRevisions.get(contractId);
    this.tradeMartingaleRevisions.delete(contractId);
    const martingaleStep = this.cfg.martingaleEnabled && revision === this.martingaleRevision
      ? (status === "lost" ? this.state.martingaleStep + 1 : 0)
      : this.state.martingaleStep;
    this.patch({ trades, pnl, wins, losses, totalTrades, pendingTrade: false, martingaleStep });

    const settledTrade = trades.find((t) => t.id === contractId)!;

    // Keep the "wait for a failed cycle" loop going: a real loss counts as the
    // failed cycle (stay armed for the next entry), a win re-starts the wait so
    // the pattern must fail virtually once more before the next trade.
    const tradeMode = settledTrade.mode as SubMode | undefined;
    if (tradeMode && (this.cfg.waitFailModes ?? []).includes(tradeMode)) {
      this.patternWatch[tradeMode] = null;
      // A loss keeps the same barrier digit armed; a win resets the wait entirely.
      this.armedDigit[tradeMode] = status === "lost" ? settledTrade.digit : null;
      this.patch({
        patternArmed: {
          ...this.state.patternArmed,
          [tradeMode]: status === "lost",
        },
      });
    }

    this.fire({ type: "trade_settled", trade: settledTrade, pnl });

    if (this.cfg.riskMode === "trades") {
      const done = this.state.totalTrades - this.tradesAtStart;
      const limit = Math.max(1, Math.floor(this.cfg.maxTrades ?? 1));
      if (this.cfg.stopOnLoss && status === "lost") {
        this.stop("loss_stop");
        this.patch({ error: `Stopped after a loss (${done} of ${limit} trades, P/L ${pnl.toFixed(2)})` });
      } else if (done >= limit) {
        this.stop("trade_limit");
        this.patch({ error: `Trade limit reached (${done} trades, P/L ${pnl.toFixed(2)})` });
      }
    } else if (pnl <= -Math.abs(this.cfg.stopLoss)) {
      this.stop("stop_loss");
      this.patch({ error: `Stop Loss hit (${pnl.toFixed(2)})` });
      this.fire({ type: "stop_loss", pnl });
    } else if (pnl >= Math.abs(this.cfg.takeProfit)) {
      this.stop("take_profit");
      this.patch({ error: `Take Profit reached (${pnl.toFixed(2)})` });
      this.fire({ type: "take_profit", pnl });
    }
  }

  private tradesAtStart = 0;

  start() {
    if (!hasValidThreeXConfig(this.cfg)) {
      this.patch({ error: "Select exactly three distinct digits for 3x." });
      return;
    }
    const wasRunning = this.state.running;
    if (!wasRunning) {
      this.tradesAtStart = this.state.totalTrades;
      this.sequenceCurrentDigit = this.cfg.sequenceStart ?? 0;
      this.martingaleRevision += 1;
      this.patch({ martingaleStep: 0 });
    }
    this.intentionalDisconnect = false;
    this.patch({ running: true, error: null, sequenceCurrentDigit: this.sequenceCurrentDigit });
    if (!this.state.connected) this.connect();
    if (!wasRunning) this.fire({ type: "bot_started" });
  }

  stop(reason: StopReason = "manual") {
    const wasRunning = this.state.running;
    this.patch({ running: false });
    if (wasRunning) this.fire({ type: "bot_stopped", reason });
  }

  resetSession() {
    this.martingaleRevision += 1;
    this.tradeMartingaleRevisions.clear();
    this.tradesAtStart = 0;
    this.watchedContracts.clear();
    this.settledContracts.clear();
    this.patternWatch = emptyWatch();
    this.armedDigit = emptyWatch();
    this.sequenceCurrentDigit = this.cfg.sequenceStart ?? 0;

    this.patch({
      pnl: 0,
      wins: 0,
      losses: 0,
      totalTrades: 0,
      martingaleStep: 0,
      trades: [],
      streak: 0,
      streakDigit: null,
      error: null,
      remainingCycle: this.shuffleArray(this.cycleModes()),
      patternArmed: emptyArmed(),
      sequenceCurrentDigit: this.sequenceCurrentDigit,
    });
  }

  disconnect() {
    this.wasAuthorized = false; // suppress auto-reconnect
    this.intentionalDisconnect = true;
    this.reconnectAttempts = 0;
    this.stop();
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
    this.patch({
      connected: false,
      authorized: false,
      balance: null,
      lastDigit: null,
      lastPrice: null,
      streak: 0,
      streakDigit: null,
      ticks: [],
    });
  }
}




