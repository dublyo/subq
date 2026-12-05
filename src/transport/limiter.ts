// Concurrency limiter with one queue per SubQ limit pool (SPEC §7.4).
// MUST NOT import "openai". No node:* imports.

import type { LimitPool } from "../models";
import type { ConcurrencyOptions } from "../types";
import { abortReason } from "./retry";

/** Default slots per pool: a little under SubQ's own limits (10 Savant, 100 Snap). */
export const DEFAULT_CONCURRENCY: Readonly<Record<LimitPool, number>> = {
  savant: 8,
  snap: 80,
  shared: 4,
};

/** Default cap on summed estimated input tokens in flight in the savant pool (SubQ's is 5M). */
export const DEFAULT_SAVANT_INPUT_BUDGET = 4_500_000;

/** Releases a slot. Safe to call more than once; only the first call counts. */
export type ReleaseFn = () => void;

interface Waiter {
  est: number;
  grant: () => void;
  cleanup: () => void;
}

interface PoolState {
  /** Max requests in flight; Infinity when the pool is turned off. */
  limit: number;
  /** Max summed estimated input tokens in flight; Infinity when not capped. */
  budget: number;
  active: number;
  tokens: number;
  queue: Waiter[];
}

export interface PoolStats {
  limit: number;
  budget: number;
  active: number;
  waiting: number;
  inFlightInputTokens: number;
}

function slots(value: number | false | undefined, fallback: number): number {
  if (value === false || value === Infinity) return Infinity;
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

/**
 * Hands out concurrency slots per pool, in FIFO order.
 *
 * - `savant`, `snap` and `shared` follow SubQ's own limit pools.
 * - The savant pool also caps the summed estimated input tokens of in-flight
 *   requests. A single request bigger than the whole budget still runs when the
 *   pool is otherwise idle, so it can never wait forever.
 * - The queue is strictly first-in, first-out: a big request at the head is not
 *   overtaken by smaller ones behind it.
 * - Waiting honours an AbortSignal; an aborted waiter leaves the queue and its
 *   promise rejects with the signal's reason.
 */
export class Limiter {
  private readonly pools: Record<LimitPool, PoolState>;

  constructor(c: ConcurrencyOptions = {}) {
    const budget = c.savantInputBudget === false ? Infinity : c.savantInputBudget ?? DEFAULT_SAVANT_INPUT_BUDGET;
    const make = (limit: number, tokenBudget: number): PoolState => ({ limit, budget: tokenBudget, active: 0, tokens: 0, queue: [] });
    this.pools = {
      savant: make(slots(c.savant, DEFAULT_CONCURRENCY.savant), c.savant === false ? Infinity : Math.max(1, budget)),
      snap: make(slots(c.snap, DEFAULT_CONCURRENCY.snap), Infinity),
      shared: make(slots(c.shared, DEFAULT_CONCURRENCY.shared), Infinity),
    };
  }

  /**
   * Wait for a slot in `pool`. Resolves with a release function that must be
   * called once the request is finished (body read, stream ended, cancelled or
   * aborted). Rejects with the signal's reason if `signal` aborts first.
   */
  acquire(pool: LimitPool, estInputTokens: number, signal?: AbortSignal): Promise<ReleaseFn> {
    const state = this.pools[pool];
    const est = Number.isFinite(estInputTokens) && estInputTokens > 0 ? estInputTokens : 0;
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (state.queue.length === 0 && this.fits(state, est)) return Promise.resolve(this.take(state, est));

    return new Promise<ReleaseFn>((resolve, reject) => {
      const onAbort = () => {
        const i = state.queue.indexOf(waiter);
        if (i >= 0) state.queue.splice(i, 1);
        reject(abortReason(signal as AbortSignal));
        // The aborted waiter may have been blocking smaller ones behind it.
        this.pump(state);
      };
      const waiter: Waiter = {
        est,
        grant: () => resolve(this.take(state, est)),
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      state.queue.push(waiter);
    });
  }

  /** Current numbers for a pool (for tests and diagnostics). */
  stats(pool: LimitPool): PoolStats {
    const s = this.pools[pool];
    return { limit: s.limit, budget: s.budget, active: s.active, waiting: s.queue.length, inFlightInputTokens: s.tokens };
  }

  private fits(state: PoolState, est: number): boolean {
    if (state.active >= state.limit) return false;
    if (state.active === 0) return true; // an oversized request may run alone
    return state.tokens + est <= state.budget;
  }

  private take(state: PoolState, est: number): ReleaseFn {
    state.active += 1;
    state.tokens += est;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.active -= 1;
      state.tokens -= est;
      this.pump(state);
    };
  }

  /** Grant slots to waiters at the head of the queue while they fit. */
  private pump(state: PoolState): void {
    while (state.queue.length > 0) {
      const head = state.queue[0] as Waiter;
      if (!this.fits(state, head.est)) return;
      state.queue.shift();
      head.cleanup();
      head.grant();
    }
  }
}
