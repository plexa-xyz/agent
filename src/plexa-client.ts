import { x402Client, x402HTTPClient } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import type { LocalAccount } from "viem";
import type { PretradeResult, QuoteResult } from "./types.js";
import {
  PaymentRefused,
  assertPayable,
  assertUsdcMatchesX402Defaults,
  guardPolicy,
  isPaymentRequiredBody,
  type Caip2,
  type PayerGuard,
} from "./payer-guard.js";

/**
 * Client of the Plexa public x402 API (the dogfooding surface): x402Client +
 * ExactEvmScheme + wrapFetchWithPayment. We depend ONLY on documented response
 * fields — no service internals (moat boundary).
 *
 * M6: a non-2xx / unparseable response THROWS — the caller maps that to a "skip"
 * decision; we never fabricate a verdict or a quote.
 *
 * P110 — the payer signs only what it agreed to (see payer-guard.ts): USDC of the
 * operating chain, at most the route's known price. The first offer passing that
 * check is paid; none passing → refused before signing. The budget is checked
 * against, and charged with, the amount actually signed — not a constant. A
 * redirect is never followed, and a 200 carrying a payment-required challenge is
 * an error, not a result.
 */
export interface PlexaClient {
  pretradeCheck(token: string, sizeUSD: string): Promise<PretradeResult>;
  quote(tokenIn: string, tokenOut: string, sizeIn: string): Promise<QuoteResult>;
}

/**
 * Known prices of the paid routes in atomic USDC (6 decimals) — Plexa's published
 * prices: /v1/quote $0.02, /v1/pretrade/check $0.05. The ceiling of one signature.
 */
export const PLEXA_ROUTE_PRICE_ATOMIC = {
  "/v1/pretrade/check": 50_000n,
  "/v1/quote": 20_000n,
} as const;
type PaidRoute = keyof typeof PLEXA_ROUTE_PRICE_ATOMIC;

/** The part of Budget the client needs: guard before signing, record what was signed. */
export interface BudgetLike {
  guard(usd: number, label: string): void;
  record(usd: number, label: string): void;
}

const atomicToUsd = (atomic: string): number => Number(atomic) / 1e6;

export function makePlexaClient(opts: {
  baseUrl: string;
  account: LocalAccount;
  /** quote-network alias to request; omitted/"base" → server default (base) */
  chain?: string;
  /** CAIP-2 of the chain to PAY on — the only network the payer signs for. */
  payNetworkCaip2: string;
  /** USDC on that chain (chains.ts) — the only token the payer signs for. */
  usdc: `0x${string}`;
  /** when given, every signature is guarded against and recorded in it */
  budget?: BudgetLike;
}): PlexaClient {
  if (!/^eip155:\d+$/.test(opts.payNetworkCaip2)) {
    throw new Error(`payNetworkCaip2 "${opts.payNetworkCaip2}" is not an EVM CAIP-2 id — refusing to build the payer`);
  }
  const network = opts.payNetworkCaip2 as Caip2;
  assertUsdcMatchesX402Defaults(network, opts.usdc); // startup check: two sources agree
  // only attach chain when non-base — keeps requests byte-identical for Base clients
  const chainField =
    opts.chain && opts.chain !== "base" ? { chain: opts.chain } : {};

  /** One paying fetch per call: its own price ceiling and ledger label, no shared state. */
  function payingFetch(route: PaidRoute, label: string): typeof fetch {
    const guard: PayerGuard = { network, usdc: opts.usdc, maxAtomic: PLEXA_ROUTE_PRICE_ATOMIC[route], route };
    const client = new x402Client(); // default selector: first offer left by the policy
    client.register(network, new ExactEvmScheme(opts.account)); // x402 v2 on our chain only
    client.registerPolicy(guardPolicy(guard));
    client.onAfterPaymentCreation(async ({ paymentPayload }) => {
      const value = (paymentPayload.payload as { authorization?: { value?: unknown } }).authorization?.value;
      if (typeof value !== "string" || !/^\d+$/.test(value)) {
        throw new PaymentRefused(`signed payment for ${route} carries no readable amount — not sent, cannot be accounted`);
      }
      opts.budget?.record(atomicToUsd(value), `${label} (signed ${value} atomic USDC)`);
    });
    const http = new x402HTTPClient(client).onPaymentRequired(async ({ paymentRequired }) => {
      const offer = assertPayable(paymentRequired, guard); // PaymentRefused leaves as is
      opts.budget?.guard(atomicToUsd(offer.amount), label); // BudgetExceeded leaves as is — STOP before signing
    });
    return wrapFetchWithPayment(fetch, http);
  }

  async function post<T>(route: PaidRoute, body: unknown, label: string): Promise<T> {
    const res = await payingFetch(route, label)(`${opts.baseUrl}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "manual", // P110: a paid request is never re-sent to another URL
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`Plexa ${route} answered HTTP ${res.status} (redirect) — not followed; nothing was re-sent`);
    }
    if (res.status !== 200) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Plexa ${route} HTTP ${res.status}: ${detail.slice(0, 200)}`);
    }
    const json: unknown = await res.json();
    if (isPaymentRequiredBody(json) || res.headers.has("PAYMENT-REQUIRED")) {
      throw new Error(`Plexa ${route} answered HTTP 200 with an x402 payment-required challenge instead of a result`);
    }
    return json as T;
  }

  return {
    pretradeCheck(token, sizeUSD) {
      return post<PretradeResult>("/v1/pretrade/check", { token, sizeUSD, ...chainField }, `pretrade ${token}`);
    },
    quote(tokenIn, tokenOut, sizeIn) {
      return post<QuoteResult>("/v1/quote", { tokenIn, tokenOut, sizeIn, ...chainField }, `quote ${tokenIn}`);
    },
  };
}
