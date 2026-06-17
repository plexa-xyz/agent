import type { Action } from "./types.js";

/**
 * Verdict → action policy. THE safety contract of the agent.
 *
 * M6 (critical): anything that is not explicitly ok/caution/avoid — `unknown`, a
 * thrown Plexa error mapped to undefined, a missing field — maps to **skip**.
 * We NEVER swap on an unverified token. avoid → skip is the safety layer doing
 * its job. Pure → unit-tested (T7.1).
 */
export interface Decision {
  action: Action;
  warn: boolean;
  reason: string;
}

export function decideAction(verdict: string | null | undefined): Decision {
  switch (verdict) {
    case "ok":
      return { action: "swap", warn: false, reason: "verdict=ok — safe to consolidate" };
    case "caution":
      return { action: "swap_warn", warn: true, reason: "verdict=caution — consolidating WITH WARNING (elevated risk)" };
    case "avoid":
      return { action: "skip", warn: false, reason: "verdict=avoid — safety layer blocked the swap" };
    default:
      return {
        action: "skip",
        warn: false,
        reason: `verdict='${verdict ?? "none"}' (unknown/error) — skipping; never swap on the unverified (M6)`,
      };
  }
}
