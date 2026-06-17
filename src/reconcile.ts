import { decodeEventLog, getAddress, parseAbiItem, type Address } from "viem";

/**
 * Live execution check: how far the ACTUAL swap output is from the executable
 * price Plexa quoted (the strongest proof of the engine — live fill, not
 * history). Pure → unit-tested (T7.4).
 */

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

interface MinimalLog {
  address: string;
  topics: readonly `0x${string}`[];
  data: `0x${string}`;
}

/**
 * USDC actually delivered to `recipient` by a swap, read from the swap RECEIPT's
 * Transfer logs (sum of USDC Transfer.value where to==recipient). This is the
 * correct measure — a whole-balance delta is polluted by the x402 fee debits the
 * same wallet pays Plexa (that bug showed negative `actualUSDC` in run-2 despite
 * a clean +1.02 swap on-chain). Pure over the receipt → unit-tested.
 */
export function usdcReceived(
  receipt: { logs: readonly MinimalLog[] },
  usdc: Address,
  recipient: Address,
): bigint {
  const usdcLc = getAddress(usdc).toLowerCase();
  const to = getAddress(recipient).toLowerCase();
  let sum = 0n;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== usdcLc) continue;
    try {
      const ev = decodeEventLog({ abi: [TRANSFER], data: log.data, topics: [...log.topics] as [`0x${string}`, ...`0x${string}`[]] });
      const args = ev.args as unknown as { to: string; value: bigint };
      if (args.to.toLowerCase() === to) sum += args.value;
    } catch {
      /* not a Transfer log on this address — ignore */
    }
  }
  return sum;
}

/** |actual − expected| / expected, in basis points. expected must be > 0. */
export function bpsError(actual: bigint, expected: bigint): number {
  if (expected <= 0n) return NaN;
  const diff = actual > expected ? actual - expected : expected - actual;
  return (Number(diff) / Number(expected)) * 10_000;
}

/** atomic USDC (6dp) → human USD */
export function usdcToUsd(atomic: bigint): number {
  return Number(atomic) / 1e6;
}

/** Expected USDC out (atomic) from Plexa's quote.amountOut string. */
export function expectedOutAtomic(quoteAmountOut: string): bigint {
  return BigInt(quoteAmountOut);
}
