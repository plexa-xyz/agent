import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import type { LocalAccount } from "viem";
import type { PretradeResult, QuoteResult } from "./types.js";

/**
 * Client of the Plexa public x402 API (the dogfooding surface). Uses the SAME
 * x402 path proven in Plexa IT3.1/IT4b.1: x402Client + registerExactEvmScheme +
 * wrapFetchWithPayment. We depend ONLY on documented response fields — no
 * service internals (moat boundary).
 *
 * M6: a non-2xx / unparseable response THROWS — the caller maps that to a "skip"
 * decision; we never fabricate a verdict or a quote.
 */
export interface PlexaClient {
  pretradeCheck(token: string, sizeUSD: string): Promise<PretradeResult>;
  quote(tokenIn: string, tokenOut: string, sizeIn: string): Promise<QuoteResult>;
}

export function makePlexaClient(opts: {
  baseUrl: string;
  account: LocalAccount;
  /** quote-network alias to request; omitted/"base" → server default (base) */
  chain?: string;
  /** CAIP-2 of the chain to PAY on (S1.8b). Plexa advertises several payment
   *  networks now; without this the client defaults to the first (Base). We pay
   *  on the SAME chain we operate on, so the wallet is funded on ONE chain. */
  payNetworkCaip2?: string;
}): PlexaClient {
  // Force payment on our operating chain when the 402 lists multiple options.
  const selector = opts.payNetworkCaip2
    ? (_v: number, reqs: Array<{ network: string }>) => {
        const m = reqs.find((r) => r.network === opts.payNetworkCaip2);
        if (!m) throw new Error(`Plexa 402 does not offer payment on ${opts.payNetworkCaip2}`);
        return m;
      }
    : undefined;
  const client = new x402Client(selector as never);
  registerExactEvmScheme(client, { signer: opts.account });
  const pay = wrapFetchWithPayment(fetch, client);
  // only attach chain when non-base — keeps requests byte-identical for Base clients
  const chainField =
    opts.chain && opts.chain !== "base" ? { chain: opts.chain } : {};

  async function post<T>(path: string, body: unknown): Promise<T> {
    const res = await pay(`${opts.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status !== 200) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Plexa ${path} HTTP ${res.status}: ${detail.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  }

  return {
    pretradeCheck(token, sizeUSD) {
      return post<PretradeResult>("/v1/pretrade/check", { token, sizeUSD, ...chainField });
    },
    quote(tokenIn, tokenOut, sizeIn) {
      return post<QuoteResult>("/v1/quote", { tokenIn, tokenOut, sizeIn, ...chainField });
    },
  };
}
