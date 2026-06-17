/** Shared types. The Plexa-response shapes are the CLIENT view of the public API
 * (we depend only on documented response fields — no service internals: moat). */

export type Verdict = "ok" | "caution" | "avoid";
export type Action = "swap" | "swap_warn" | "skip";

/** Subset of POST /v1/pretrade/check response we consume. */
export interface PretradeResult {
  token: string;
  verdict: string;
  confidence: string;
  reasons?: string[];
}

/** Subset of POST /v1/quote response we consume (sell-side: dust → USDC). */
export interface QuoteResult {
  executablePrice: number;
  amountOut: string; // atomic USDC out
  depthAtSize: number;
  priceImpactBps: number;
  worstCaseSlippageBps: number;
  confidence: string;
  /** legs (F-1, S1.8b) carry per-hop dex+feePips+stable so the agent can encode the
   *  swap WITHOUT re-reading each pool on-chain. Optional (pre-F-1 back-compat). */
  route: { dex: string; path: string[]; pools: string[]; legs?: QuoteRouteLeg[] };
  decimals: { in: number; out: number };
}

/** One execution hop from the quote route (F-1). */
export interface QuoteRouteLeg {
  dex: string;
  pool: string;
  tokenIn: string;
  tokenOut: string;
  feePips?: number;
  stable?: boolean;
}

export interface DustToken {
  address: `0x${string}`;
  symbol: string;
  decimals: number;
  balance: bigint;
}
