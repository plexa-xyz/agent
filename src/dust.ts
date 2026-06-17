import { getAddress } from "viem";
import type { DustToken } from "./types.js";

/**
 * Dust discovery filtering (pure). Given raw token balances, keep the "dust":
 * non-zero balances, excluding USDC (the consolidation target) and the zero
 * address. Native ETH is handled separately (not an ERC-20 balance). Unit-tested
 * (T7.3); the on-chain balance read lives in discovery.ts.
 */
export interface RawBalance {
  address: string;
  symbol?: string;
  decimals: number;
  balance: bigint;
}

const ZERO = "0x0000000000000000000000000000000000000000";

export function filterDust(raw: RawBalance[], opts: { usdc: string }): DustToken[] {
  const usdc = opts.usdc.toLowerCase();
  return raw
    .filter((r) => r.balance > 0n)
    .filter((r) => r.address.toLowerCase() !== usdc && r.address.toLowerCase() !== ZERO)
    .map((r) => ({
      address: getAddress(r.address),
      symbol: r.symbol ?? "?",
      decimals: r.decimals,
      balance: r.balance,
    }));
}
