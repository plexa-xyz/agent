import { parseAbi, type Address, type PublicClient } from "viem";
import type { RawBalance } from "./dust.js";

/**
 * Read ERC-20 balances for the candidate tokens of `owner` on Base (client-side,
 * public RPC). Production auto-discovery (alchemy_getTokenBalances over ALL
 * tokens) is a drop-in upgrade; for the S1.7 experiment we scan a candidate set
 * (the dust Oleg created) — keeps the agent free of an Alchemy key.
 */
const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);

export async function readBalances(
  pub: PublicClient,
  owner: Address,
  tokens: Address[],
): Promise<RawBalance[]> {
  return Promise.all(
    tokens.map(async (address): Promise<RawBalance> => {
      const [balance, decimals, symbol] = await Promise.all([
        pub.readContract({ address, abi: erc20, functionName: "balanceOf", args: [owner] }) as Promise<bigint>,
        pub.readContract({ address, abi: erc20, functionName: "decimals" }) as Promise<number>,
        pub.readContract({ address, abi: erc20, functionName: "symbol" }).catch(() => "?") as Promise<string>,
      ]);
      return { address, symbol, decimals: Number(decimals), balance };
    }),
  );
}
