import {
  encodePacked,
  getAddress,
  parseAbi,
  type Address,
  type Chain,
  type PublicClient,
  type WalletClient,
  type Account,
} from "viem";
import { base } from "viem/chains";
import type { SwapVenues } from "./chains.js";
import type { QuoteResult } from "./types.js";

/**
 * Swap executor — sells a dust token into USDC. Lessons from the first live run
 * (S1.7 run-1, all 3 swaps failed):
 *   1. approve must succeed BEFORE the swap (check receipt + re-read allowance).
 *   2. SIMULATE every swap before sending — turns an opaque on-chain revert (STF /
 *      Aerodrome revert) into a clear reason with ZERO gas wasted (M6: skip, don't
 *      burn gas on a doomed tx).
 *   3. route.dex="split" (cross-DEX) isn't one-call executable → fall back to a
 *      single-DEX DIRECT swap (simulate-filtered); else honest skip.
 *
 * Verified on-chain (R09): SwapRouter02 0x2626…e481 (WETH9=0x4200…0006),
 * Aerodrome Router 0xcF77…74E43, Uni v3 factory / Aero factory (S1.2).
 */
export const UNIV3_SWAP_ROUTER02 = getAddress("0x2626664c2603336E57B271c5C0b26F421741e481");
export const AERO_ROUTER = getAddress("0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43");
export const AERO_FACTORY = getAddress("0x420DD381b31aEf6683db6B902084cB0FFECe40Da");
export const WETH = getAddress("0x4200000000000000000000000000000000000006");
export const UNIV3_FEE_TIERS = [500, 3000, 10000, 100] as const;

/** Base swap venues — the default for buildCandidates/executeSwap (back-compat). */
const BASE_VENUES: SwapVenues = {
  univ3Router: UNIV3_SWAP_ROUTER02,
  weth: WETH,
  aeroRouter: AERO_ROUTER,
  aeroFactory: AERO_FACTORY,
  hasAerodrome: true,
};

const univ3PoolAbi = parseAbi(["function fee() view returns (uint24)"]);
const aeroPoolAbi = parseAbi(["function stable() view returns (bool)"]);
const erc20Abi = parseAbi([
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);
const swapRouter02Abi = parseAbi([
  "function exactInput((bytes path,address recipient,uint256 amountIn,uint256 amountOutMinimum)) payable returns (uint256 amountOut)",
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)",
]);
const aeroRouterAbi = parseAbi([
  "function swapExactTokensForTokens(uint256 amountIn,uint256 amountOutMin,(address from,address to,bool stable,address factory)[] routes,address to,uint256 deadline) returns (uint256[] amounts)",
]);

/** Pure: apply slippage tolerance (bps) to the expected output. */
export function minOut(expectedOut: bigint, slippageBps: number): bigint {
  const bps = BigInt(Math.max(0, Math.min(10_000, Math.round(slippageBps))));
  return (expectedOut * (10_000n - bps)) / 10_000n;
}

/** Pure: does the spender need a fresh approval for this amount? (T: approve logic) */
export function needsApproval(allowance: bigint, amountIn: bigint): boolean {
  return allowance < amountIn;
}

export class NotExecutable extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "NotExecutable";
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function readAllowance(pub: PublicClient, token: Address, owner: Address, spender: Address): Promise<bigint> {
  return (await pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] })) as bigint;
}

/** Ensure `spender` can pull `amount` of `token`. Approves EXACT amount (least
 * privilege), verifies the approve landed.
 *
 * run-3 regression root cause: the verification read is subject to read-after-
 * write staleness. A load-balanced RPC (Alchemy) can serve the PRE-approve state
 * from a lagging node in the same instant the tx is mined → a single re-read sees
 * `allowance 0` and we falsely threw `approve did not take`. It surfaced in run-3
 * (not run-2) because split routes approve BOTH routers, and the extra candidate-
 * simulation RPC churn raised the odds of hitting a lagging node on the verify
 * read. The approve IS on-chain (receipt success) — so POLL until a node reflects
 * it. M6: only throw if it never reflects across all tries (a genuine failure). */
async function ensureApproval(
  pub: PublicClient,
  wallet: WalletClient,
  account: Account,
  token: Address,
  spender: Address,
  amount: bigint,
  opts: { confirmTries?: number; confirmDelayMs?: number; chain?: Chain } = {},
): Promise<`0x${string}` | null> {
  const tries = opts.confirmTries ?? 6;
  const delayMs = opts.confirmDelayMs ?? 800;
  if (!needsApproval(await readAllowance(pub, token, account.address, spender), amount)) return null;
  const hash = await wallet.writeContract({ address: token, abi: erc20Abi, functionName: "approve", args: [spender, amount], account, chain: opts.chain ?? base });
  const rcpt = await pub.waitForTransactionReceipt({ hash });
  if (rcpt.status !== "success") throw new NotExecutable(`approve reverted (${hash})`);
  for (let i = 0; i < tries; i++) {
    if (!needsApproval(await readAllowance(pub, token, account.address, spender), amount)) return hash;
    if (i < tries - 1) await sleep(delayMs);
  }
  throw new NotExecutable(`approve mined but not reflected after ${tries} reads (RPC staleness?), tx=${hash}`);
}

export { ensureApproval, buildCandidates };

interface SwapCall {
  label: string;
  router: Address;
  abi: typeof swapRouter02Abi | typeof aeroRouterAbi;
  functionName: string;
  args: readonly unknown[];
}

/** Build candidate swap calls. Primary = the DEX Plexa chose (its route); for a
 * "split" route, fall back to single-DEX DIRECT candidates (one per fee tier /
 * stability), simulate-filtered downstream. */
async function buildCandidates(
  pub: PublicClient,
  route: QuoteResult["route"],
  tokenIn: Address,
  usdc: Address,
  amountIn: bigint,
  amountOutMin: bigint,
  recipient: Address,
  deadline: bigint,
  venues: SwapVenues = BASE_VENUES,
): Promise<SwapCall[]> {
  const path = route.path.map((a) => getAddress(a));
  const out: SwapCall[] = [];
  const univ3 = venues.univ3Router;
  const weth = venues.weth;
  // Aerodrome exists only where configured (Base). On chains without it
  // (Polygon/Arbitrum) we build Uni v3 candidates only — Algebra swap EXECUTION
  // is S1.8b (Plexa still QUOTES those venues). M6: never emit an Aero call with
  // a null router; absence of the DEX is honest, not a silent wrong-router swap.
  const aero = venues.hasAerodrome && venues.aeroRouter && venues.aeroFactory
    ? { router: venues.aeroRouter, factory: venues.aeroFactory }
    : null;

  // F-1 (S1.8b): if Plexa gave per-leg feePips/stable, USE them — skip the on-chain
  // fee()/stable() reads entirely (the dogfooding payoff: route is self-describing).
  const legFees = route.legs?.every((l) => l.feePips !== undefined)
    ? route.legs.map((l) => l.feePips!)
    : null;
  const legStables = route.legs?.length ? route.legs.map((l) => l.stable ?? false) : null;

  if (route.dex === "univ3" && path.length >= 2 && route.pools.length === path.length - 1) {
    const fees = legFees ?? (await Promise.all(route.pools.map((p) => pub.readContract({ address: getAddress(p), abi: univ3PoolAbi, functionName: "fee" }) as Promise<number>)));
    const t: string[] = []; const v: (string | number)[] = [];
    for (let i = 0; i < path.length; i++) { t.push("address"); v.push(path[i]!); if (i < fees.length) { t.push("uint24"); v.push(fees[i]!); } }
    out.push({ label: "univ3:route", router: univ3, abi: swapRouter02Abi, functionName: "exactInput", args: [{ path: encodePacked(t, v), recipient, amountIn, amountOutMinimum: amountOutMin }] });
  } else if (route.dex === "aerodrome" && aero && path.length >= 2 && route.pools.length === path.length - 1) {
    const stables = legStables ?? (await Promise.all(route.pools.map((p) => pub.readContract({ address: getAddress(p), abi: aeroPoolAbi, functionName: "stable" }) as Promise<boolean>)));
    const routes = path.slice(0, -1).map((from, i) => ({ from, to: path[i + 1]!, stable: stables[i] ?? false, factory: aero.factory }));
    out.push({ label: "aero:route", router: aero.router, abi: aeroRouterAbi, functionName: "swapExactTokensForTokens", args: [amountIn, amountOutMin, routes, recipient, deadline] });
  }

  // Fallback (split route, or primary unbuildable): single-DEX candidates,
  // simulate-filtered downstream. DIRECT first, then 1-hop via WETH (covers
  // tokens like BRETT that have no direct USDC pool — Plexa chose a cross-DEX
  // split, but a single-DEX WETH hop may still execute, just at a worse price).
  if (out.length === 0) {
    for (const fee of UNIV3_FEE_TIERS) {
      out.push({ label: `univ3:direct:${fee}`, router: univ3, abi: swapRouter02Abi, functionName: "exactInputSingle", args: [{ tokenIn, tokenOut: usdc, fee, recipient, amountIn, amountOutMinimum: amountOutMin, sqrtPriceLimitX96: 0n }] });
    }
    if (aero) {
      for (const stable of [false, true]) {
        out.push({ label: `aero:direct:${stable ? "stable" : "vol"}`, router: aero.router, abi: aeroRouterAbi, functionName: "swapExactTokensForTokens", args: [amountIn, amountOutMin, [{ from: tokenIn, to: usdc, stable, factory: aero.factory }], recipient, deadline] });
      }
    }
    if (tokenIn.toLowerCase() !== weth.toLowerCase()) {
      for (const a of [3000, 10000] as const) {
        for (const b of [500, 3000] as const) {
          const path1 = encodePacked(["address", "uint24", "address", "uint24", "address"], [tokenIn, a, weth, b, usdc]);
          out.push({ label: `univ3:hopWETH:${a}/${b}`, router: univ3, abi: swapRouter02Abi, functionName: "exactInput", args: [{ path: path1, recipient, amountIn, amountOutMinimum: amountOutMin }] });
        }
      }
      if (aero) {
        out.push({ label: "aero:hopWETH:vol", router: aero.router, abi: aeroRouterAbi, functionName: "swapExactTokensForTokens", args: [amountIn, amountOutMin, [{ from: tokenIn, to: weth, stable: false, factory: aero.factory }, { from: weth, to: usdc, stable: false, factory: aero.factory }], recipient, deadline] });
      }
    }
  }
  return out;
}

export interface SwapOutcome {
  swapTx: `0x${string}`;
  txs: `0x${string}`[]; // all txs sent (approves + swap) — for gas accounting
  label: string; // which candidate executed (e.g. "univ3:route", "aero:direct:vol")
}

/** Execute the sell: approve needed router(s), simulate every candidate, send the
 * best non-reverting one. Throws NotExecutable if NONE simulate (honest skip). */
export async function executeSwap(opts: {
  pub: PublicClient;
  wallet: WalletClient;
  account: Account;
  route: QuoteResult["route"];
  usdc: Address;
  amountIn: bigint;
  amountOutMin: bigint;
  deadlineSec?: number;
  /** swap venues for the target chain (default Base) */
  venues?: SwapVenues;
  /** viem chain for write txs (default Base) */
  chain?: Chain;
}): Promise<SwapOutcome> {
  const { pub, wallet, account, route, usdc, amountIn, amountOutMin } = opts;
  const venues = opts.venues ?? BASE_VENUES;
  const chain = opts.chain ?? base;
  const tokenIn = getAddress(route.path[0] ?? usdc);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + (opts.deadlineSec ?? 600));
  const candidates = await buildCandidates(pub, route, tokenIn, usdc, amountIn, amountOutMin, account.address, deadline, venues);
  if (candidates.length === 0) throw new NotExecutable(`no swap candidates for route.dex='${route.dex}'`);

  // approve every router we might use (exact amountIn, least privilege). One
  // router's approve failing must NOT kill a token another router can fill (run-3
  // lesson: a stale verify read on the aero approve was aborting the whole token
  // before the univ3 candidate ever simulated). Per-router, non-fatal: drop the
  // router on failure, keep the rest; simulation below is gated on usable routers.
  const approveTxs: `0x${string}`[] = [];
  const usableRouters = new Set<string>();
  for (const router of [...new Set(candidates.map((c) => c.router))]) {
    try {
      const h = await ensureApproval(pub, wallet, account, tokenIn, router, amountIn, { chain });
      if (h) approveTxs.push(h);
      usableRouters.add(router.toLowerCase());
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(`[approve-fail] ${router}: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  if (usableRouters.size === 0) throw new NotExecutable(`no router approval landed (route.dex='${route.dex}')`);

  // simulate all approved-router candidates; keep non-reverting, pick highest out
  const sims: { call: SwapCall; out: bigint }[] = [];
  for (const call of candidates) {
    if (!usableRouters.has(call.router.toLowerCase())) continue;
    try {
      // dynamic dispatch over heterogeneous router ABIs → loosen the viem call site
      const { result } = await (pub.simulateContract as (a: unknown) => Promise<{ result: unknown }>)({ address: call.router, abi: call.abi, functionName: call.functionName, args: call.args, account });
      const out = Array.isArray(result) ? (result[result.length - 1] as bigint) : (result as bigint);
      sims.push({ call, out });
    } catch (e) {
      // M6: a reverting candidate is recorded as unusable, not silently "fine".
      // eslint-disable-next-line no-console
      console.error(`[sim-fail] ${call.label}: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  if (sims.length === 0) throw new NotExecutable(`all swap candidates revert in simulation (route.dex='${route.dex}')`);
  sims.sort((a, b) => (a.out < b.out ? 1 : -1));
  const best = sims[0]!;

  const swapTx = await (wallet.writeContract as (a: unknown) => Promise<`0x${string}`>)({ address: best.call.router, abi: best.call.abi, functionName: best.call.functionName, args: best.call.args, account, chain });
  return { swapTx, txs: [...approveTxs, swapTx], label: best.call.label };
}
