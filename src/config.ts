import { getAddress, type Address } from "viem";
import {
  AGENT_CHAINS,
  agentChainKeyFrom,
  agentRpcUrl,
  type AgentChainConfig,
  type ChainKey,
} from "./chains.js";

/**
 * Agent config. Wallet key is read from env (passed INLINE via `read -rs` at run
 * time — never stored in .env or code, R01). Everything else has safe defaults.
 *
 * chain (S1.8a): CHAIN env selects the target network (default base). rpcUrl and
 * usdc derive from the chain config; swap routers come from chainCfg.venues. Base
 * behaves exactly as before (CHAIN unset → base, same RPC/USDC resolution).
 */
export interface AgentConfig {
  plexaBaseUrl: string;
  /** which network the agent operates on (default base) */
  chain: ChainKey;
  /** resolved chain config (RPC host, USDC, swap venues) */
  chainCfg: AgentChainConfig;
  rpcUrl: string;
  budgetUsd: number;
  usdc: Address;
  /** candidate dust tokens to scan (default = the S1.7 experiment set) */
  candidates: Address[];
  /** ETH/USD for gas→USD budget accounting only [E] */
  ethUsd: number;
  /** accept self-signed TLS for loopback Plexa (private phase) */
  allowSelfSigned: boolean;
}

const DEFAULT_CANDIDATES = [
  "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed", // DEGEN
  "0x532f27101965dd16442E59d40670FaF5eBB142E4", // BRETT
  "0x940181a94A35A4569E4529A3CDfB74e38FD98631", // AERO
];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const plexaBaseUrl = (env.PLEXA_BASE_URL ?? "https://api.getplexa.com").replace(/\/$/, "");
  const candidates = (env.DUST_TOKENS ? env.DUST_TOKENS.split(",") : DEFAULT_CANDIDATES)
    .map((s) => getAddress(s.trim()));

  // resolve target chain (default base). Unknown CHAIN → hard error (don't run blind).
  const chainRaw = env.CHAIN?.trim();
  const chain = chainRaw ? agentChainKeyFrom(chainRaw) : "base";
  if (!chain) throw new Error(`CHAIN "${chainRaw}" not supported (base|polygon|arbitrum)`);
  const chainCfg = AGENT_CHAINS[chain];

  return {
    plexaBaseUrl,
    chain,
    chainCfg,
    // RPC for the agent's OWN on-chain reads/swaps (balances, decimals, swap).
    // Per-chain env override → shared ALCHEMY key → public fallback. Pass a keyed
    // URL at RUN TIME — never hardcode (this repo is public MIT; a keyed URL leaks).
    rpcUrl: agentRpcUrl(chainCfg, env),
    budgetUsd: Number(env.BUDGET_USD ?? "5"),
    usdc: chainCfg.usdc,
    candidates,
    ethUsd: Number(env.ETH_USD ?? "1670"),
    allowSelfSigned: /^https:\/\/(127\.0\.0\.1|localhost)/.test(plexaBaseUrl),
  };
}

/** Read the wallet key from env (inline). Throws if absent (M6 — don't run blind). */
export function requireWalletKey(env: NodeJS.ProcessEnv = process.env): `0x${string}` {
  const k = env.AGENT_WALLET_KEY?.trim();
  if (!k || !/^0x[0-9a-fA-F]{64}$/.test(k)) {
    throw new Error("AGENT_WALLET_KEY missing/invalid — pass inline: read -rs AGENT_WALLET_KEY; export AGENT_WALLET_KEY (R01)");
  }
  return k as `0x${string}`;
}
