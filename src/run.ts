/**
 * Dust consolidator — reference agent for the Plexa x402 API. Run on your own
 * machine with the wallet key passed INLINE (never stored or committed):
 *
 *   read -rs AGENT_WALLET_KEY; export AGENT_WALLET_KEY
 *   CHAIN=base PLEXA_BASE_URL=https://api.getplexa.com npm run consolidate
 *   unset AGENT_WALLET_KEY
 *
 * Per dust token: Plexa /pretrade/check (verdict = safety gate) → if ok/caution,
 * /v1/quote (sell-side executable price) → swap dust→USDC on the DEX Plexa chose
 * → reconcile actual vs quoted (bps). Hard $5 budget, checked BEFORE each spend.
 * M6: avoid/unknown/error → never swap; failures are logged loudly, not hidden.
 * ⚠️ spends real money — keep dust small; budget is the frame.
 */
import { createPublicClient, createWalletClient, http, type PublicClient, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadConfig, requireWalletKey } from "./config.js";
import { makePlexaClient } from "./plexa-client.js";
import { readBalances } from "./discovery.js";
import { filterDust } from "./dust.js";
import { decideAction } from "./policy.js";
import { Budget, BudgetExceeded } from "./budget.js";
import { bpsError, usdcToUsd, usdcReceived } from "./reconcile.js";
import { executeSwap, minOut, NotExecutable } from "./swap.js";

const PLEXA_PRETRADE_USD = 0.05;
const PLEXA_QUOTE_USD = 0.02;
const SLIPPAGE_BPS = Number(process.env.SLIPPAGE_BPS ?? "300"); // market-move buffer for live swap

const pctl = (xs: number[], p: number): number => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!);
};

interface Row {
  symbol: string;
  balance: string;
  verdict: string;
  confidence: string;
  decision: string;
  tx?: string;
  expectedUSDC?: number;
  actualUSDC?: number;
  bps?: number;
  note?: string;
}

async function main() {
  const cfg = loadConfig();
  if (cfg.allowSelfSigned) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // loopback self-signed (private)
  const account = privateKeyToAccount(requireWalletKey());
  const viemChain = cfg.chainCfg.viemChain;
  // Cast away the chain-specific getBlock specialization to the generic clients
  // (the engine modules only use the common surface) — same pattern as Plexa rpc.ts.
  const pub = createPublicClient({ chain: viemChain, transport: http(cfg.rpcUrl) }) as unknown as PublicClient;
  const wallet = createWalletClient({ chain: viemChain, transport: http(cfg.rpcUrl), account }) as unknown as WalletClient;
  const plexa = makePlexaClient({
    baseUrl: cfg.plexaBaseUrl,
    account,
    chain: cfg.chain,
    payNetworkCaip2: `eip155:${cfg.chainCfg.chainId}`, // pay on the chain we operate on
  });
  const budget = new Budget(cfg.budgetUsd);
  const friction: string[] = [];

  console.log(`agent=${account.address}  chain=${cfg.chain}  plexa=${cfg.plexaBaseUrl}  budget=$${cfg.budgetUsd}`);
  if (!cfg.chainCfg.addressesVerified) {
    console.warn(`[R09] chain '${cfg.chain}' addresses NOT on-chain-verified yet — S1.8b gate; do not run live until confirmed`);
  }

  const dust = filterDust(await readBalances(pub, account.address, cfg.candidates), { usdc: cfg.usdc });
  console.log(`discovered ${dust.length} dust position(s): ${dust.map((d) => `${d.symbol}(${Number(d.balance) / 10 ** d.decimals})`).join(", ")}`);

  const rows: Row[] = [];
  const plexaLatencyMs: number[] = []; // TD-4: per paid Plexa call, under agent traffic

  for (const d of dust) {
    const humanBal = Number(d.balance) / 10 ** d.decimals;
    const row: Row = { symbol: d.symbol, balance: String(humanBal), verdict: "?", confidence: "?", decision: "?" };
    try {
      // 1) safety verdict (Plexa /pretrade/check) — nominal sizeUSD; verdict is token-safety.
      // S1.8b: pretrade is BASE-ONLY (flags Base-tuned, non-base → 422). On Polygon/Arbitrum
      // we SKIP the gate HONESTLY (no fake "ok") — the dust tokens here are operator-vetted
      // majors (WPOL/LINK/ARB/GMX), not arbitrary. Multichain pretrade is future work.
      let verdict: string | undefined;
      let confidence = "?";
      let decision: ReturnType<typeof decideAction>;
      if (cfg.chain !== "base") {
        decision = { action: "swap_warn", warn: true, reason: "pretrade base-only — gate SKIPPED on this chain; operator-vetted dust" };
        row.verdict = "n/a(base-only)"; row.confidence = "n/a";
      } else {
        budget.guard(PLEXA_PRETRADE_USD, `pretrade ${d.symbol}`);
        try {
          const t0 = performance.now();
          const pt = await plexa.pretradeCheck(d.address, "1");
          plexaLatencyMs.push(performance.now() - t0); // TD-4
          verdict = pt.verdict; confidence = pt.confidence;
          budget.record(PLEXA_PRETRADE_USD, `pretrade ${d.symbol}`); // settled only on 200
        } catch (e) {
          friction.push(`pretrade ${d.symbol} failed: ${(e as Error).message}`);
          verdict = undefined; // M6 → skip
        }
        row.verdict = verdict ?? "error"; row.confidence = confidence;
        decision = decideAction(verdict);
      }

      row.decision = decision.action + (decision.warn ? " (WARN)" : "");
      if (decision.action === "skip") {
        row.note = decision.reason;
        console.log(`[skip] ${d.symbol}: ${decision.reason}`);
        rows.push(row); continue;
      }
      if (decision.warn) console.warn(`[WARN] ${d.symbol}: ${decision.reason}`);

      // 2) sell-side executable price (Plexa /v1/quote, dust→USDC, full balance)
      budget.guard(PLEXA_QUOTE_USD, `quote ${d.symbol}`);
      const tq = performance.now();
      const q = await plexa.quote(d.address, cfg.usdc, String(humanBal));
      plexaLatencyMs.push(performance.now() - tq); // TD-4
      budget.record(PLEXA_QUOTE_USD, `quote ${d.symbol}`);
      const expectedOut = BigInt(q.amountOut);
      row.expectedUSDC = usdcToUsd(expectedOut);

      // 3) budget-guard the swap notional BEFORE swapping (STOP before spend)
      const notional = q.depthAtSize; // USD value of the dust we're moving
      budget.guard(notional, `swap ${d.symbol} ($${notional.toFixed(4)})`);

      // 4) execute: approve + simulate candidates + send best (DEX Plexa chose,
      //    or single-DEX direct fallback for split). min-out from quote + buffer.
      const amountOutMin = minOut(expectedOut, SLIPPAGE_BPS);
      let gasUsd = 0;
      let actual = 0n;
      try {
        const sw = await executeSwap({ pub, wallet, account, route: q.route, usdc: cfg.usdc, amountIn: d.balance, amountOutMin, venues: cfg.chainCfg.venues, chain: viemChain });
        row.tx = sw.swapTx;
        row.note = `executed via ${sw.label}`;
        // gas across all sent txs (approve(s) + swap); measure USDC OUT from the
        // swap receipt's Transfer (not balance delta — that's polluted by x402 fees).
        for (const h of sw.txs) {
          const rcpt = await pub.waitForTransactionReceipt({ hash: h });
          gasUsd += (Number(rcpt.gasUsed * rcpt.effectiveGasPrice) / 1e18) * cfg.ethUsd;
          if (h === sw.swapTx) {
            if (rcpt.status !== "success") { row.note = "swap tx reverted on-chain"; friction.push(`${d.symbol} swap reverted: ${h}`); }
            else actual = usdcReceived(rcpt as never, cfg.usdc, account.address);
          }
        }
      } catch (e) {
        row.note = `swap not executed: ${(e as Error).message}`; // M6: honest, no fake success
        friction.push(`${d.symbol} swap error: ${(e as Error).message}`);
        if (e instanceof NotExecutable) friction.push(`FRICTION: ${d.symbol} route.dex=${q.route.dex} — no candidate simulated (e.g. split-only / no single-DEX path)`);
        budget.record(gasUsd, `swap ${d.symbol} (failed; gas only)`);
        rows.push(row); continue;
      }
      // 5) reconcile actual (from receipt) vs Plexa executable price (live-fill proof)
      row.actualUSDC = usdcToUsd(actual);
      row.bps = actual > 0n ? Math.round(bpsError(actual, expectedOut)) : undefined;
      budget.record(gasUsd, `swap ${d.symbol} (gas; notional returns as USDC)`);
      console.log(`[swap] ${d.symbol}: expected ${row.expectedUSDC?.toFixed(6)} USDC, got ${row.actualUSDC.toFixed(6)} → ${row.bps ?? "?"} bps  tx=${row.tx?.slice(0, 12)}`);
    } catch (e) {
      if (e instanceof BudgetExceeded) {
        row.note = `STOP: ${e.message}`;
        console.error(`[BUDGET STOP] ${e.message}`);
        rows.push(row);
        break; // hard stop — do not continue spending
      }
      row.note = `error: ${(e as Error).message}`;
      friction.push(`${d.symbol}: ${(e as Error).message}`);
    }
    rows.push(row);
  }

  console.log("\n========== DUST CONSOLIDATION [M] ==========");
  console.log(JSON.stringify({
    agent: account.address,
    budgetUsd: cfg.budgetUsd,
    spentUsd: Number(budget.spentUsd.toFixed(4)), // REAL cost: Plexa fees + gas (swap notional returns as USDC)
    ledger: budget.ledger(),
    plexaLatencyMs: { n: plexaLatencyMs.length, median: pctl(plexaLatencyMs, 50), p95: pctl(plexaLatencyMs, 95) }, // TD-4
    rows,
    friction,
  }, null, 2));
  console.log(`\nspent $${budget.spentUsd.toFixed(4)} / $${cfg.budgetUsd} budget`);
}

main().catch((e) => { console.error("run failed:", e instanceof Error ? e.message : e); process.exit(1); });
