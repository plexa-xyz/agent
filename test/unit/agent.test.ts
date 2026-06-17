import { describe, it, expect } from "vitest";
import { decideAction } from "../../src/policy.js";
import { Budget, BudgetExceeded, wouldExceed } from "../../src/budget.js";
import { bpsError, usdcToUsd, usdcReceived } from "../../src/reconcile.js";
import { encodeEventTopics, encodeAbiParameters, parseAbiItem, getAddress } from "viem";
import { filterDust } from "../../src/dust.js";
import { minOut, needsApproval, buildCandidates, ensureApproval, UNIV3_SWAP_ROUTER02, AERO_ROUTER } from "../../src/swap.js";
import { loadConfig, requireWalletKey } from "../../src/config.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

// ---- T7.1 verdict → action (M6) ----
describe("T7.1 decideAction (safety policy)", () => {
  it("ok → swap", () => expect(decideAction("ok").action).toBe("swap"));
  it("caution → swap_warn (with warn flag)", () => {
    const d = decideAction("caution");
    expect(d.action).toBe("swap_warn");
    expect(d.warn).toBe(true);
  });
  it("avoid → skip (safety layer)", () => expect(decideAction("avoid").action).toBe("skip"));
  it("M6: unknown/error/undefined/garbage → skip (never swap on unverified)", () => {
    for (const v of ["unknown", undefined, null, "", "weird", "OK"]) {
      expect(decideAction(v as never).action, `verdict=${v}`).toBe("skip");
    }
  });
});

// ---- T7.2 budget guard ----
describe("T7.2 budget guard (STOP before spend)", () => {
  it("wouldExceed is correct at the boundary", () => {
    expect(wouldExceed(4.99, 0.01, 5)).toBe(false); // exactly at cap → allowed
    expect(wouldExceed(4.99, 0.02, 5)).toBe(true);
  });
  it("guard throws BEFORE a spend that would breach the cap", () => {
    const b = new Budget(5);
    b.spend(3, "swap a");
    b.spend(1.9, "swap b"); // 4.9
    expect(() => b.guard(0.2, "swap c")).toThrow(BudgetExceeded); // 5.1 > 5 → STOP before
    expect(b.spentUsd).toBeCloseTo(4.9); // nothing recorded for the blocked op
  });
  it("spend() guards+records atomically; remaining tracks", () => {
    const b = new Budget(5);
    b.spend(0.05, "pretrade");
    b.spend(0.02, "quote");
    expect(b.spentUsd).toBeCloseTo(0.07);
    expect(b.remaining()).toBeCloseTo(4.93);
    expect(() => b.spend(10, "huge")).toThrow(BudgetExceeded);
  });
});

// ---- T7.3 dust discovery filter ----
describe("T7.3 filterDust", () => {
  const raw = [
    { address: "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed", symbol: "DEGEN", decimals: 18, balance: 1000n },
    { address: USDC, symbol: "USDC", decimals: 6, balance: 5_000_000n }, // excluded (target)
    { address: "0x940181a94A35A4569E4529A3CDfB74e38FD98631", symbol: "AERO", decimals: 18, balance: 0n }, // zero → excluded
    { address: "0x0000000000000000000000000000000000000000", symbol: "ZERO", decimals: 18, balance: 9n }, // zero addr
    { address: "0x532f27101965dd16442E59d40670FaF5eBB142E4", symbol: "BRETT", decimals: 18, balance: 42n },
  ];
  it("keeps nonzero non-USDC non-zero-address tokens", () => {
    const dust = filterDust(raw, { usdc: USDC });
    expect(dust.map((d) => d.symbol).sort()).toEqual(["BRETT", "DEGEN"]);
  });
  it("checksums addresses", () => {
    const dust = filterDust([{ address: "0x4ed4e862860bed51a9570b96d89af5e1b0efefed", decimals: 18, balance: 5n }], { usdc: USDC });
    expect(dust[0]!.address).toBe("0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed");
  });
});

// ---- T7.4 reconcile bps + minOut ----
describe("T7.4 reconcile + slippage", () => {
  it("bpsError: 0 when equal, scales with deviation", () => {
    expect(bpsError(1_000_000n, 1_000_000n)).toBe(0);
    expect(bpsError(990_000n, 1_000_000n)).toBeCloseTo(100); // 1% = 100bps
    expect(bpsError(1_005_000n, 1_000_000n)).toBeCloseTo(50);
  });
  it("bpsError NaN on non-positive expected (no divide-by-zero fake)", () => {
    expect(bpsError(100n, 0n)).toBeNaN();
  });
  it("usdcToUsd 6dp", () => expect(usdcToUsd(1_660_000n)).toBeCloseTo(1.66));
});

// ---- run-2 measurement fix: USDC OUT from swap receipt (not balance delta) ----
describe("usdcReceived (receipt-based, immune to x402 fee noise)", () => {
  const USDC = getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  const TOKEN = getAddress("0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed");
  const AGENT = getAddress("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
  const OTHER = getAddress("0x000000000000000000000000000000000000bEEF");
  const POOL = getAddress("0x1111111111111111111111111111111111111111");
  const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
  const transferLog = (tokenAddr: string, from: string, to: string, value: bigint) => ({
    address: tokenAddr,
    topics: encodeEventTopics({ abi: [TRANSFER], eventName: "Transfer", args: { from: from as `0x${string}`, to: to as `0x${string}` } }) as [`0x${string}`, ...`0x${string}`[]],
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  });

  it("sums ONLY USDC Transfers to the agent (ignores fee debits + other tokens)", () => {
    const receipt = { logs: [
      transferLog(TOKEN, AGENT, POOL, 0n),                  // dust out (not USDC)
      transferLog(USDC, POOL, AGENT, 1_019_811n),          // the swap output → counted
      transferLog(USDC, AGENT, OTHER, 50_000n),                // a USDC debit (e.g. fee) → NOT counted (to≠agent)
    ] };
    expect(usdcReceived(receipt as never, USDC, AGENT)).toBe(1_019_811n);
  });
  it("0 when no USDC reached the agent", () => {
    expect(usdcReceived({ logs: [transferLog(USDC, POOL, OTHER, 5n)] } as never, USDC, AGENT)).toBe(0n);
  });
  it("matches Plexa expected → 0 bps (the run-2 fact: DEGEN 1.019811)", () => {
    const r = { logs: [transferLog(USDC, POOL, AGENT, 1_019_811n)] };
    const actual = usdcReceived(r as never, USDC, AGENT);
    expect(bpsError(actual, 1_019_811n)).toBe(0);
  });
  it("minOut applies slippage bps", () => {
    expect(minOut(1_000_000n, 300)).toBe(970_000n); // 3%
    expect(minOut(1_000_000n, 0)).toBe(1_000_000n);
  });
  it("needsApproval: allowance < amountIn → approve; >= → skip (run-1 STF fix)", () => {
    expect(needsApproval(0n, 1000n)).toBe(true);
    expect(needsApproval(999n, 1000n)).toBe(true);
    expect(needsApproval(1000n, 1000n)).toBe(false);
    expect(needsApproval(5000n, 1000n)).toBe(false);
  });
});

// ---- run-3 regression: route classification (direct vs split) + approve robustness ----
describe("T7.6 swap route classification (run-3: 'direct route went down split path')", () => {
  const TOKEN = getAddress("0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed");
  const USDCa = getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  const RCPT = getAddress("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
  const POOL = getAddress("0x1111111111111111111111111111111111111111");
  const amountIn = 1000n, amountOutMin = 0n, deadline = 0n;
  // pub mock: aerodrome reads stable()->bool, univ3 reads fee()->uint24
  const pubReturning = (val: unknown) => ({ readContract: async () => val }) as never;

  it("dex='aerodrome' direct route → single aero:route candidate (NOT fallback)", async () => {
    const route = { dex: "aerodrome", path: [TOKEN, USDCa], pools: [POOL] };
    const cands = await buildCandidates(pubReturning(false), route, TOKEN, USDCa, amountIn, amountOutMin, RCPT, deadline);
    expect(cands.map((c) => c.label)).toEqual(["aero:route"]);
    expect(cands[0]!.router).toBe(AERO_ROUTER);
  });
  it("dex='univ3' direct route → single univ3:route candidate (NOT fallback)", async () => {
    const route = { dex: "univ3", path: [TOKEN, USDCa], pools: [POOL] };
    const cands = await buildCandidates(pubReturning(500), route, TOKEN, USDCa, amountIn, amountOutMin, RCPT, deadline);
    expect(cands.map((c) => c.label)).toEqual(["univ3:route"]);
    expect(cands[0]!.router).toBe(UNIV3_SWAP_ROUTER02);
  });
  it("dex='split' → single-DEX fallback (direct + WETH-hop), never the *:route direct branch", async () => {
    const route = { dex: "split", path: [TOKEN, USDCa], pools: [POOL] };
    const cands = await buildCandidates(pubReturning(0), route, TOKEN, USDCa, amountIn, amountOutMin, RCPT, deadline);
    const labels = cands.map((c) => c.label);
    expect(labels).not.toContain("aero:route");
    expect(labels).not.toContain("univ3:route");
    expect(labels).toContain("aero:direct:vol");      // the equivalent of run-2's working aero swap
    expect(labels).toContain("univ3:direct:500");     // the equivalent of run-2's working univ3 swap
    expect(labels.some((l) => l.startsWith("univ3:hopWETH"))).toBe(true); // BRETT fallback preserved
  });
});

describe("T7.7 ensureApproval robust to RPC read-after-write staleness (run-3 root cause)", () => {
  const TOKEN = getAddress("0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed");
  const acct = { address: getAddress("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266") } as never;
  // pub mock: serve a queue of allowance reads; last value sticks. write+receipt succeed.
  const mockPub = (seq: bigint[]) => {
    let i = 0;
    return { readContract: async () => seq[Math.min(i++, seq.length - 1)], waitForTransactionReceipt: async () => ({ status: "success" }) } as never;
  };
  const mockWallet = { writeContract: async () => ("0x" + "ab".repeat(32)) as `0x${string}` } as never;
  const fast = { confirmTries: 4, confirmDelayMs: 0 };

  it("already approved (allowance ≥ amount) → no tx, returns null", async () => {
    const h = await ensureApproval(mockPub([1000n]), mockWallet, acct, TOKEN, UNIV3_SWAP_ROUTER02, 1000n, fast);
    expect(h).toBeNull();
  });
  it("STALE read after a mined approve → POLLS and succeeds (run-3 false-negative is gone)", async () => {
    // current=0 (needs approve), then a lagging node serves 0, then the approve reflects
    const h = await ensureApproval(mockPub([0n, 0n, 1000n]), mockWallet, acct, TOKEN, AERO_ROUTER, 1000n, fast);
    expect(h).toMatch(/^0x[a-f0-9]{64}$/);
  });
  it("approve genuinely never reflects → throws (M6: honest, no fake success)", async () => {
    await expect(ensureApproval(mockPub([0n, 0n, 0n, 0n, 0n]), mockWallet, acct, TOKEN, AERO_ROUTER, 1000n, fast))
      .rejects.toThrow(/not reflected/);
  });
});

// ---- T7.5 config: RPC resolution (no hardcoded keyed URL) + key validation ----
describe("T7.5 config", () => {
  const ALCHEMY = "https://base-mainnet.g.alchemy.com/v2/XXXX";
  it("BASE_RPC_URL wins (reliable provider for real runs)", () => {
    expect(loadConfig({ BASE_RPC_URL: ALCHEMY } as never).rpcUrl).toBe(ALCHEMY);
  });
  it("AGENT_RPC_URL alias still works", () => {
    expect(loadConfig({ AGENT_RPC_URL: ALCHEMY } as never).rpcUrl).toBe(ALCHEMY);
  });
  it("falls back to public Base RPC when none set (and it's not a keyed URL)", () => {
    const url = loadConfig({} as never).rpcUrl;
    expect(url).toBe("https://mainnet.base.org");
    expect(url).not.toMatch(/alchemy|\/v2\//); // no embedded key in the default
  });
  it("budget defaults to $5; DUST_TOKENS overrides candidates", () => {
    expect(loadConfig({} as never).budgetUsd).toBe(5);
    const c = loadConfig({ DUST_TOKENS: "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed" } as never);
    expect(c.candidates).toHaveLength(1);
  });
  it("requireWalletKey: accepts 0x+64hex, rejects junk/missing (R01/M6)", () => {
    expect(requireWalletKey({ AGENT_WALLET_KEY: "0x" + "a".repeat(64) } as never)).toMatch(/^0x[a-f0-9]{64}$/);
    expect(() => requireWalletKey({} as never)).toThrow();
    expect(() => requireWalletKey({ AGENT_WALLET_KEY: "nope" } as never)).toThrow();
  });
});
