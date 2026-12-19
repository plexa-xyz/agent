import { getAddress, type Address, type Chain } from "viem";
import { base, polygon, arbitrum } from "viem/chains";

/**
 * Agent-side chain registry (S1.8a) — MIRRORS the Plexa service's quote-network
 * abstraction, but for the agent's OWN on-chain execution (RPC, USDC, swap
 * routers). This is the dogfooding signal the slice asks for: if adding a chain
 * here is hard, an external client integrating Plexa multichain would hit the
 * same friction. Base is unchanged; Polygon/Arbitrum are scaffolded for the
 * S1.8b live run.
 *
 * R09 ⚠: every NON-Base address is from official docs and carries
 * `addressesVerified:false` until confirmed on-chain in S1.8b. Aerodrome exists
 * ONLY on Base; on Polygon/Arbitrum the agent currently builds Uni v3 candidates
 * only (Algebra/QuickSwap/Camelot swap EXECUTION — different router + path
 * encoding — is deferred to S1.8b; quoting them via Plexa already works).
 */

export type ChainKey = "base" | "polygon" | "arbitrum";

export interface SwapVenues {
  /** Uniswap v3 SwapRouter02 */
  univ3Router: Address;
  /** wrapped native (WETH / WPOL) — used for 1-hop fallback paths */
  weth: Address;
  /** Aerodrome router+factory (Base only); null where the DEX doesn't exist */
  aeroRouter: Address | null;
  aeroFactory: Address | null;
  /** whether to build Aerodrome swap candidates on this chain */
  hasAerodrome: boolean;
}

export interface AgentChainConfig {
  key: ChainKey;
  label: string;
  chainId: number;
  viemChain: Chain;
  /** env var overriding the full RPC URL for this chain */
  rpcUrlEnv: string;
  /** Alchemy host for the default URL (shared key, reused across networks) */
  alchemyHost: string;
  /** public fallback RPC (rate-limited; keyed URL preferred) */
  publicRpc: string;
  /** native USDC — Circle, https://developers.circle.com/stablecoins/usdc-contract-addresses
   *  (re-read 2026-12-19); P110: the only token the payer signs for, checked at startup
   *  against @x402/evm DEFAULT_STABLECOINS */
  usdc: Address;
  venues: SwapVenues;
  /** R09: addresses confirmed on-chain for this chain? */
  addressesVerified: boolean;
}

export const AGENT_CHAINS: Record<ChainKey, AgentChainConfig> = {
  base: {
    key: "base",
    label: "Base mainnet",
    chainId: 8453,
    viemChain: base,
    rpcUrlEnv: "BASE_RPC_URL",
    alchemyHost: "base-mainnet.g.alchemy.com",
    publicRpc: "https://mainnet.base.org",
    usdc: getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
    venues: {
      univ3Router: getAddress("0x2626664c2603336E57B271c5C0b26F421741e481"), // verified S1.7 [M]
      weth: getAddress("0x4200000000000000000000000000000000000006"),
      aeroRouter: getAddress("0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43"),
      aeroFactory: getAddress("0x420DD381b31aEf6683db6B902084cB0FFECe40Da"),
      hasAerodrome: true,
    },
    addressesVerified: true,
  },
  polygon: {
    key: "polygon",
    label: "Polygon PoS",
    chainId: 137,
    viemChain: polygon,
    rpcUrlEnv: "POLYGON_RPC_URL",
    alchemyHost: "polygon-mainnet.g.alchemy.com",
    publicRpc: "https://polygon-rpc.com",
    usdc: getAddress("0x3c499c542cEF5E3811e1192ce70d8cc03d5c3359"), // native USDC
    venues: {
      // Uni v3 SwapRouter02 shared deployment (R09 ⚠ confirm on-chain S1.8b)
      univ3Router: getAddress("0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45"),
      weth: getAddress("0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270"), // WPOL
      aeroRouter: null,
      aeroFactory: null,
      hasAerodrome: false,
    },
    // S1.8b [M]: SwapRouter02 WETH9()==WPOL + factory==Uni v3; USDC verified on-chain.
    addressesVerified: true,
  },
  arbitrum: {
    key: "arbitrum",
    label: "Arbitrum One",
    chainId: 42161,
    viemChain: arbitrum,
    rpcUrlEnv: "ARBITRUM_RPC_URL",
    alchemyHost: "arb-mainnet.g.alchemy.com",
    publicRpc: "https://arb1.arbitrum.io/rpc",
    usdc: getAddress("0xaf88d065e77c8cC2239327C5EDb3A432268e5831"), // native USDC
    venues: {
      univ3Router: getAddress("0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45"),
      weth: getAddress("0x82aF49447D8a07e3bd95BD0d56f35241523fBab1"),
      aeroRouter: null,
      aeroFactory: null,
      hasAerodrome: false,
    },
    // S1.8b [M]: SwapRouter02 WETH9()==WETH + factory==Uni v3; USDC verified on-chain.
    addressesVerified: true,
  },
};

const ALIAS: Record<string, ChainKey> = {
  base: "base",
  polygon: "polygon",
  matic: "polygon",
  arbitrum: "arbitrum",
  arb: "arbitrum",
  "eip155:8453": "base",
  "eip155:137": "polygon",
  "eip155:42161": "arbitrum",
};

/** Resolve an alias / CAIP-2 to a ChainKey (null if unknown). */
export function agentChainKeyFrom(value: string): ChainKey | null {
  return ALIAS[value.trim().toLowerCase()] ?? null;
}

/** RPC URL: per-chain env override → shared Alchemy key → public fallback. */
export function agentRpcUrl(cfg: AgentChainConfig, env: NodeJS.ProcessEnv = process.env): string {
  const override = env[cfg.rpcUrlEnv] ?? (cfg.key === "base" ? env.AGENT_RPC_URL : undefined);
  if (override && override.trim() !== "") return override.trim();
  const key = env.ALCHEMY_API_KEY?.trim() || env.ALCHEMY_BASE_KEY?.trim();
  if (key) return `https://${cfg.alchemyHost}/v2/${key}`;
  return cfg.publicRpc;
}
