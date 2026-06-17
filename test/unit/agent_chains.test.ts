import { describe, it, expect } from "vitest";
import { getAddress, type PublicClient } from "viem";
import {
  AGENT_CHAINS,
  agentChainKeyFrom,
  agentRpcUrl,
} from "../../src/chains.js";
import { loadConfig } from "../../src/config.js";
import { buildCandidates } from "../../src/swap.js";
import type { QuoteResult } from "../../src/types.js";

/**
 * S1.8a class-1 (offline) — agent multichain routing. Proves the agent selects
 * the right chain config (RPC/USDC/venues), and that on a chain WITHOUT
 * Aerodrome (Polygon/Arbitrum) it builds Uni v3 candidates only — never an Aero
 * call with a null router (M6). Real on-chain runs are S1.8b.
 */
const TOKEN = getAddress("0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed");

describe("T8a.agent.1 chain resolution", () => {
  it("alias + CAIP-2 → chain key", () => {
    expect(agentChainKeyFrom("base")).toBe("base");
    expect(agentChainKeyFrom("polygon")).toBe("polygon");
    expect(agentChainKeyFrom("eip155:42161")).toBe("arbitrum");
    expect(agentChainKeyFrom("solana")).toBeNull();
  });

  it("loadConfig defaults to base; CHAIN selects another network's USDC + venues", () => {
    const base = loadConfig({ PLEXA_BASE_URL: "https://api.getplexa.com" });
    expect(base.chain).toBe("base");
    expect(base.usdc).toBe(AGENT_CHAINS.base.usdc);
    expect(base.chainCfg.venues.hasAerodrome).toBe(true);

    const poly = loadConfig({ CHAIN: "polygon", PLEXA_BASE_URL: "https://x" });
    expect(poly.chain).toBe("polygon");
    expect(poly.usdc).toBe(AGENT_CHAINS.polygon.usdc);
    expect(poly.chainCfg.venues.hasAerodrome).toBe(false);
    expect(poly.chainCfg.addressesVerified).toBe(true); // S1.8b: SwapRouter02 + USDC verified on-chain [M]
  });

  it("unknown CHAIN throws (don't run blind)", () => {
    expect(() => loadConfig({ CHAIN: "ethereum" })).toThrow(/not supported/);
  });

  it("agentRpcUrl: shared key builds per-chain host; override wins", () => {
    expect(agentRpcUrl(AGENT_CHAINS.polygon, { ALCHEMY_API_KEY: "K" })).toBe(
      "https://polygon-mainnet.g.alchemy.com/v2/K",
    );
    expect(agentRpcUrl(AGENT_CHAINS.arbitrum, { ARBITRUM_RPC_URL: "https://arb/x" })).toBe("https://arb/x");
    // no key, no override → public fallback (rate-limited)
    expect(agentRpcUrl(AGENT_CHAINS.polygon, {})).toBe(AGENT_CHAINS.polygon.publicRpc);
  });
});

describe("T8a.agent.2 swap candidates respect chain venues (M6: no null-router Aero)", () => {
  const dummyPub = { readContract: async () => 0 } as unknown as PublicClient;
  const splitRoute: QuoteResult["route"] = { dex: "split", path: [TOKEN, AGENT_CHAINS.base.usdc], pools: [] };

  it("Base: fallback builds BOTH univ3 and aero candidates", async () => {
    const c = await buildCandidates(
      dummyPub, splitRoute, TOKEN, AGENT_CHAINS.base.usdc, 1000n, 1n,
      getAddress("0x9999999999999999999999999999999999999999"), 0n,
      AGENT_CHAINS.base.venues,
    );
    const labels = c.map((x) => x.label);
    expect(labels.some((l) => l.startsWith("univ3"))).toBe(true);
    expect(labels.some((l) => l.startsWith("aero"))).toBe(true);
  });

  it("F-1: with route.legs (feePips), builds univ3:route WITHOUT any on-chain pool read", async () => {
    const throwingPub = { readContract: async () => { throw new Error("on-chain read should NOT happen"); } } as unknown as PublicClient;
    const pool = getAddress("0xd0b53D9277642d899DF5C87A3966A349A798F224");
    const route: QuoteResult["route"] = {
      dex: "univ3", path: [TOKEN, AGENT_CHAINS.base.usdc], pools: [pool],
      legs: [{ dex: "univ3", pool, tokenIn: TOKEN, tokenOut: AGENT_CHAINS.base.usdc, feePips: 3000 }],
    };
    const c = await buildCandidates(
      throwingPub, route, TOKEN, AGENT_CHAINS.base.usdc, 1000n, 1n,
      getAddress("0x9999999999999999999999999999999999999999"), 0n, AGENT_CHAINS.base.venues,
    );
    expect(c[0]!.label).toBe("univ3:route"); // built from leg fee, no readContract
  });

  it("Polygon: only univ3 candidates, on the Polygon router; ZERO aero calls", async () => {
    const poly = AGENT_CHAINS.polygon;
    const c = await buildCandidates(
      dummyPub, { dex: "split", path: [TOKEN, poly.usdc], pools: [] }, TOKEN, poly.usdc, 1000n, 1n,
      getAddress("0x9999999999999999999999999999999999999999"), 0n,
      poly.venues,
    );
    const labels = c.map((x) => x.label);
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.some((l) => l.startsWith("aero"))).toBe(false);
    expect(c.every((x) => x.router === poly.venues.univ3Router)).toBe(true);
  });
});
