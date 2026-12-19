# Plexa Dust Consolidator — reference agent

![license: MIT](https://img.shields.io/badge/license-MIT-6ee7a8)
![chains: Base · Polygon · Arbitrum](https://img.shields.io/badge/chains-Base%20%C2%B7%20Polygon%20%C2%B7%20Arbitrum-9aa8f0)
![x402](https://img.shields.io/badge/payments-x402-aab4f0)

A small, complete, MIT-licensed agent that shows how to build on **[Plexa](https://getplexa.com)** —
the x402-native **economic-safety layer for trading agents**. It finds **dust** (small leftover token
balances) in a wallet, checks each token through Plexa, and consolidates the safe ones back into USDC —
skipping anything Plexa flags `avoid` or can't verify.

It is a **client of the public API only** (`https://api.getplexa.com`) — it uses nothing but documented
HTTP responses. So it doubles as a **working integration pattern you can fork**.

---

## What is Plexa?

A generic wallet guard (e.g. Blockaid) answers *"can I sign this transaction?"*. It can't answer the
**economic** question an automated trader actually needs:

- **What price will this swap actually fill at, under my size?** — not the mid/spot, the *executable* price.
- **Is this token an economic trap?** — rug / honeypot / thin liquidity / concentrated holders.

Plexa answers both as two pay-per-call HTTP tools, paid inline with [x402](https://x402.org) (USDC,
per call, no accounts):

| Endpoint | Price | Returns |
|---|---|---|
| `POST /v1/quote` | $0.02 | Executable fill price under size, price impact (bps), depth, per-leg route, slippage, confidence — from canonical on-chain quoters on Base, Polygon & Arbitrum. |
| `POST /v1/pretrade/check` | $0.05 | Economic-safety verdict `ok` / `caution` / `avoid` + reasons + confidence, plus an executable quote. |

Learn more at **[getplexa.com](https://getplexa.com)**.

---

## What this agent does

Per dust token:

1. **`POST /v1/pretrade/check`** → safety verdict (`ok` / `caution` / `avoid`). The gate.
2. If `ok` / `caution`: **`POST /v1/quote`** (dust → USDC, full balance) → the executable sell price + route.
3. **Swap** dust → USDC using the venue Plexa chose, then **reconcile** actual received vs Plexa's quote (bps).
4. `avoid` / `unknown` / any error → **skip**. The agent never swaps on the unverified — that's the point.

It is **dogfooding**: the Plexa team runs this same agent against the same public API. It has been
exercised on **Base, Polygon and Arbitrum** mainnet, with realized fills landing within a few bps of the
quoted executable price.

---

## Quick start

```bash
git clone https://github.com/plexa-xyz/agent.git plexa-agent && cd plexa-agent
cp .env.example .env        # then edit .env (see the comments in the file)
npm install

# the wallet key is a secret — prefer passing it inline rather than storing in .env:
read -rs AGENT_WALLET_KEY; export AGENT_WALLET_KEY
CHAIN=base npm run consolidate
unset AGENT_WALLET_KEY
```

Use a **dedicated, low-balance wallet** funded with a little USDC (to pay Plexa) + gas, and ~$1 of a
couple of dust tokens to consolidate. Configure `DUST_TOKENS`, `CHAIN`, and `BUDGET_USD` in `.env`.

---

## How the integration works (the part worth forking)

**Paying with x402.** Every Plexa call is paid per-request. The agent wraps `fetch` with an x402 client;
on a `402 Payment Required` the client reads the payment requirements, signs a USDC authorization
(EIP-3009) with your wallet, and retries — Plexa returns the response **only after the payment settles
on-chain** (settle-before-serve). Plexa never sees your key; your wallet signs locally.

```ts
// plexa-client.ts (sketch) — sign ONLY what you agreed to pay (payer-guard.ts)
const guard = { network: "eip155:8453", usdc: USDC_BASE, maxAtomic: 20_000n, route: "/v1/quote" };
const client = new x402Client();                           // default: first offer the policy kept
client.register(guard.network, new ExactEvmScheme(account)); // x402 v2, your chain only
client.registerPolicy(guardPolicy(guard));                  // USDC of your chain, ≤ the route price
const http = new x402HTTPClient(client)
  .onPaymentRequired(async ({ paymentRequired }) => { assertPayable(paymentRequired, guard); }); // refuse before signing
const pay = wrapFetchWithPayment(fetch, http);
const res = await pay(`${baseUrl}/v1/quote`, { method: "POST", body: JSON.stringify(body), redirect: "manual" });
// 402 → check → sign USDC → retry → 200. A 3xx, or a 200 that is a payment request, is an error.
```

> **Why the guard (P110, 2026-12).** An external conformance review showed that the earlier sketch
> (`registerExactEvmScheme` + "first offer on my chain") signs whatever a server's `402` asks for: $50
> instead of $0.02, a token that is not USDC, and a second copy of the payment after a `307`. The
> budget now checks and records the amount actually signed, not a constant price. The findings came
> from an independent review with [x402-conformance](https://github.com/atsp-protocol/x402-conformance)
> (Ryan Gillespie, Optitransfer).

**Executing the swap from the quote.** Plexa's `/v1/quote` response includes a `route.legs[]` array with
the per-leg `dex`, `pool`, `feePips` (Uni v3) / `stable` (Aerodrome) and token path. The agent uses that
to build the swap **without re-reading each pool on-chain** — the route is self-describing. It then
**simulates every candidate before sending** (so a doomed swap is skipped with zero gas), and reconciles
the realized output against the quoted `executablePrice`.

**Multichain.** Pass `chain` (`base` / `polygon` / `arbitrum`, or CAIP-2 `eip155:8453/137/42161`) — the
agent quotes on that chain and pays on the same chain.

> **Just want the tools in your own agent?** The same two endpoints are available as a drop-in MCP
> server — no forking required. Add **[`@getplexa/mcp`](https://www.npmjs.com/package/@getplexa/mcp)**
> to any MCP client (Claude Desktop, Cursor, …) with `npx -y @getplexa/mcp`. This repo is the deeper,
> end-to-end example; the MCP server is the fastest way to start calling Plexa.

---

## Safety

- **Client-only.** The agent talks to the public Plexa API and your own RPC. No service internals.
- **Your key stays yours.** x402 signs locally; Plexa only ever receives a settled USDC payment.
- **Hard budget ceiling** (`BUDGET_USD`) — checked *before* every spend; the run STOPs if it would breach.
- **Never trades the unverified** — `avoid` / `unknown` / any error → skip.
- **Simulate-before-send** — swaps that would revert are filtered out before any gas is spent.

---

## Project layout

```
src/
  run.ts          orchestrator: discover dust -> pretrade -> quote -> swap -> reconcile
  plexa-client.ts x402 client of the Plexa API (the integration surface)
  payer-guard.ts  what the wallet agrees to sign (USDC of CHAIN, ≤ route price)
  chains.ts       per-chain config (RPC, USDC, swap venues)
  discovery.ts    wallet balance discovery      dust.ts       dust filter
  policy.ts       verdict -> action gate         swap.ts       approve + simulate + send
  budget.ts       hard spend ceiling             reconcile.ts  actual-vs-quoted bps
test/unit/        offline unit tests (vitest)
```

```bash
npm test         # offline unit tests
npm run build    # type-check + compile
```

---

## License

MIT — see [LICENSE](./LICENSE). Build whatever you want on it.

Questions: **[support@getplexa.com](mailto:support@getplexa.com)** · **[getplexa.com](https://getplexa.com)**

> Informational on-chain data and heuristic economic signals, **not financial advice**. Absence of flags
> is not a guarantee of safety. Verify independently before trading.
