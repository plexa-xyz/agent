import { DEFAULT_STABLECOINS } from "@x402/evm";
import type { PaymentPolicy } from "@x402/core/client";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";

/**
 * P110 — WHAT THIS CLIENT AGREES TO SIGN.
 *
 * Root cause of the external conformance findings (17.12.2026): the client had no
 * model of what it agreed to pay. Its only rule was "first offer on CHAIN"; amount,
 * token and transfer method in the signed EIP-3009 authorization were whatever the
 * server's 402 said. Now one pure decision says which offer may be signed:
 *   x402 version 2 · scheme "exact" · the configured CHAIN · USDC of that chain ·
 *   EIP-3009 transfer · amount a whole number not above the route's known price.
 * Anything else is refused BEFORE signing, with the reason. Unclear = not signed.
 *
 * Built on @x402 2.15.0's own extension points (no fork of the payment path):
 * `registerPolicy` filters the offers, so the default selector takes the first one
 * that passed; `onPaymentRequired` sees every 402 and throws the refusal as is.
 */

export type Caip2 = `eip155:${number}`;

export interface PayerGuard {
  /** the only network this client pays on (CHAIN) */
  network: Caip2;
  /** USDC on that network — `chains.ts` (Circle), checked at startup by `assertUsdcMatchesX402Defaults` */
  usdc: `0x${string}`;
  /** the route's known price in atomic USDC (6 decimals) — the ceiling of one signature */
  maxAtomic: bigint;
  /** route path, for messages */
  route: string;
}

/** A payment the guard refused to sign. Thrown before anything is signed. */
export class PaymentRefused extends Error {
  override name = "PaymentRefused";
}

const usd = (atomic: string | bigint): string => `$${Number(atomic) / 1e6}`;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const sameAddress = (a: unknown, b: string): boolean =>
  typeof a === "string" && ADDRESS.test(a) && a.toLowerCase() === b.toLowerCase();

/** Why this offer must not be signed, or null when it may. Pure. */
export function offerProblem(r: PaymentRequirements, g: PayerGuard): string | null {
  if (r.scheme !== "exact") return `scheme "${String(r.scheme)}" is not "exact"`;
  if (r.network !== g.network) return `network ${String(r.network)} is not the configured CHAIN (${g.network})`;
  if (!sameAddress(r.asset, g.usdc)) return `asset ${String(r.asset)} is not USDC on ${g.network} (${g.usdc})`;
  const method = r.extra?.assetTransferMethod;
  if (method !== undefined && method !== "eip3009") return `transfer method "${String(method)}" is not EIP-3009`;
  if (typeof r.amount !== "string" || !/^\d+$/.test(r.amount)) {
    return `amount "${String(r.amount)}" is not a whole number of atomic USDC`;
  }
  if (BigInt(r.amount) > g.maxAtomic) {
    return (
      `amount ${r.amount} atomic USDC (${usd(r.amount)}) is above the price of ${g.route} ` +
      `(${g.maxAtomic} atomic = ${usd(g.maxAtomic)})`
    );
  }
  return null;
}

/**
 * The offer that will be signed, or a PaymentRefused that says why none can be.
 * The default @x402 selector takes the first offer left by `guardPolicy`, which is
 * this same offer: both read `offerProblem` in the server's order.
 */
export function assertPayable(pr: PaymentRequired, g: PayerGuard): PaymentRequirements {
  if (pr.x402Version !== 2) {
    throw new PaymentRefused(
      `Refusing to pay ${g.route}: x402 version ${String(pr.x402Version)} is not supported — ` +
        "this client pays x402 version 2 only. Nothing was signed.",
    );
  }
  const accepts: PaymentRequirements[] = Array.isArray(pr.accepts) ? pr.accepts : [];
  const problems = accepts.map((r) => offerProblem(r, g));
  const i = problems.indexOf(null);
  if (i < 0) {
    const why = problems.map((p, k) => `#${k + 1}: ${p}`).join("; ") || "the challenge lists no offers";
    throw new PaymentRefused(
      `Refusing to pay ${g.route}: no offer is USDC on ${g.network} within the route price ` +
        `(${g.maxAtomic} atomic = ${usd(g.maxAtomic)}). ${why}. Nothing was signed.`,
    );
  }
  return accepts[i]!;
}

/** @x402 policy: keep only the offers the guard allows (order kept). */
export function guardPolicy(g: PayerGuard): PaymentPolicy {
  return (_version, reqs) => reqs.filter((r) => offerProblem(r, g) === null);
}

/** "$0.02" → 20000n (atomic USDC, 6 decimals). Exact string arithmetic, no floats. */
export function usdPriceToAtomic(price: string): bigint {
  const m = /^\$(\d+)(?:\.(\d{1,6}))?$/.exec(price);
  if (!m) throw new Error(`price "${price}" is not a dollar amount with at most 6 decimals`);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

/** A 2xx body that is an x402 payment-required challenge, not a result. */
export function isPaymentRequiredBody(json: unknown): boolean {
  if (!json || typeof json !== "object") return false;
  const j = json as Record<string, unknown>;
  return typeof j.x402Version === "number" && Array.isArray(j.accepts);
}

/**
 * Startup check (R09/4.8): our USDC constant must equal @x402/evm's own table for the
 * network — a second, independent source. Mismatch or no entry → the payer is not built.
 */
export function assertUsdcMatchesX402Defaults(network: Caip2, usdc: string): void {
  const lib = DEFAULT_STABLECOINS[network];
  if (!lib || lib.address.toLowerCase() !== usdc.toLowerCase()) {
    throw new Error(
      `USDC for ${network} is ${usdc} here but ${lib?.address ?? "absent"} in @x402/evm DEFAULT_STABLECOINS — ` +
        "refusing to start the payer until the two sources agree",
    );
  }
}
