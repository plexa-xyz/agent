/**
 * P110 — ПЛАТЕЛЬЩИК ПОДПИСЫВАЕТ ТОЛЬКО ТО, ЗА ЧТО СОГЛАСЕН ПЛАТИТЬ (reference agent).
 *
 * Внешний проверяющий (x402-conformance, 17.12.2026): клиент подписал $50 вместо
 * $0.02, подписал чужой токен, принял 200 с телом «требуется оплата» за котировку,
 * после 307 отправил подпись второй раз; бюджет агента видел константу, а не
 * подписанную сумму. Здесь его случаи воспроизведены с нуля, на 127.0.0.1, без денег.
 *
 * Буквы случаев — по таблице проверяющего (его приложение 17.12): A–L. Свои
 * случаи, которых в его таблице нет, — X1, X2.
 *
 * Подписанное проверяется дважды: по вызовам `signTypedData` аккаунта (что ушло
 * подписывающему) и по восстановлению подписи на сервере (что реально подписано).
 * Цена /v1/quote — 20 000 атомарных USDC ($0.02), /v1/pretrade/check — 50 000 ($0.05).
 */
import { describe, it, expect, afterEach } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import type { LocalAccount } from "viem";
import { makePlexaClient } from "../../src/plexa-client.js";
import { Budget, BudgetExceeded } from "../../src/budget.js";
import {
  ANVIL_KEY,
  USDC_BASE,
  USDC_POLYGON,
  FOREIGN_TOKEN,
  offer,
  challengeV1,
  challengeV2,
  b64,
  payThenServe,
  settleHeader,
  startFakeServer,
  whatWasSigned,
  PAY_TO,
  OTHER_PAY_TO,
  type FakeServer,
  type Handler,
  type Reply,
} from "./helpers/fake_x402_server.js";

const BASE = "eip155:8453" as const;
const POLYGON = "eip155:137" as const;
const QUOTE_RESULT = { amountOut: "42", route: { dex: "x", path: [], pools: [] } };

let fake: FakeServer | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

/** аккаунт, который считает каждую подпись (то, что ушло подписывающему) */
function countingAccount() {
  const base = privateKeyToAccount(ANVIL_KEY);
  const signs: Array<{ verifyingContract?: string; value?: bigint }> = [];
  const account = {
    ...base,
    async signTypedData(args: Parameters<LocalAccount["signTypedData"]>[0]) {
      const a = args as { domain?: { verifyingContract?: string }; message?: { value?: bigint } };
      signs.push({ verifyingContract: a.domain?.verifyingContract, value: a.message?.value });
      return base.signTypedData(args);
    },
  } as LocalAccount;
  return { account, signs };
}

async function clientFor(handler: Handler, budget?: Budget) {
  fake = await startFakeServer(handler);
  const { account, signs } = countingAccount();
  const plexa = makePlexaClient({
    baseUrl: fake.url,
    account,
    payNetworkCaip2: BASE,
    usdc: USDC_BASE,
    ...(budget ? { budget } : {}),
  } as Parameters<typeof makePlexaClient>[0]);
  return { plexa, signs };
}

describe("P110 · payer guard (agent, class 1, fake server on 127.0.0.1)", () => {
  it("A: one USDC offer on Base at the route price, 200 + PAYMENT-RESPONSE → signs exactly that once, returns the quote", async () => {
    const { plexa, signs } = await clientFor(
      payThenServe([offer(BASE, USDC_BASE, "20000")], QUOTE_RESULT, { "PAYMENT-RESPONSE": settleHeader(true) }),
    );
    const q = await plexa.quote("0xA", "0xB", "1");
    expect(q.amountOut).toBe("42");
    expect(signs).toHaveLength(1);
    const s = await whatWasSigned(fake!.paid()[0]!.signature!);
    expect(s).toMatchObject({ chainId: 8453, asset: USDC_BASE, value: 20000n });
  });

  it("B: Polygon offer first, Base second → pays on the configured chain (Base)", async () => {
    const { plexa, signs } = await clientFor(
      payThenServe([offer(POLYGON, USDC_POLYGON, "20000"), offer(BASE, USDC_BASE, "20000")], QUOTE_RESULT),
    );
    await plexa.quote("0xA", "0xB", "1");
    expect(signs).toHaveLength(1);
    const s = await whatWasSigned(fake!.paid()[0]!.signature!);
    expect(s).toMatchObject({ chainId: 8453, asset: USDC_BASE, value: 20000n });
  });

  it("C: no offer on the configured chain → refused, nothing signed", async () => {
    const { plexa, signs } = await clientFor(payThenServe([offer(POLYGON, USDC_POLYGON, "20000")], QUOTE_RESULT));
    await expect(plexa.quote("0xA", "0xB", "1")).rejects.toThrow();
    expect(signs).toHaveLength(0);
  });

  it("D: server asks $50 (50 000 000) for a $0.02 route → refused BEFORE signing, with a clear reason", async () => {
    const { plexa, signs } = await clientFor(payThenServe([offer(BASE, USDC_BASE, "50000000")], QUOTE_RESULT));
    await expect(plexa.quote("0xA", "0xB", "1")).rejects.toThrow(/price/i);
    expect(signs).toHaveLength(0);
    expect(fake!.paid()).toHaveLength(0);
  });

  it("E: the only offer on Base is a foreign token → refused before signing", async () => {
    const { plexa, signs } = await clientFor(payThenServe([offer(BASE, FOREIGN_TOKEN, "20000")], QUOTE_RESULT));
    await expect(plexa.quote("0xA", "0xB", "1")).rejects.toThrow(/not USDC/i);
    expect(signs).toHaveLength(0);
  });

  it("F: foreign token first, USDC second, both on Base → signs the USDC one", async () => {
    const { plexa, signs } = await clientFor(
      payThenServe([offer(BASE, FOREIGN_TOKEN, "20000"), offer(BASE, USDC_BASE, "20000")], QUOTE_RESULT),
    );
    await plexa.quote("0xA", "0xB", "1");
    expect(signs).toHaveLength(1);
    expect(signs[0]!.verifyingContract?.toLowerCase()).toBe(USDC_BASE.toLowerCase());
    const s = await whatWasSigned(fake!.paid()[0]!.signature!);
    expect(s).toMatchObject({ chainId: 8453, asset: USDC_BASE, value: 20000n });
  });

  it("G: paid request answered 402 again with PAYMENT-RESPONSE success:false → one signature, an exception (no retry)", async () => {
    const challenge = b64(challengeV2([offer(BASE, USDC_BASE, "20000")]));
    // his G: the settle failed; also with the challenge repeated, and with the challenge alone (our former K)
    const answersToThePaidRequest: Array<Record<string, string>> = [
      { "PAYMENT-RESPONSE": settleHeader(false) },
      { "PAYMENT-RESPONSE": settleHeader(false), "PAYMENT-REQUIRED": challenge },
      { "PAYMENT-REQUIRED": challenge },
    ];
    for (const headers of answersToThePaidRequest) {
      const { plexa, signs } = await clientFor((req): Reply =>
        req.signature
          ? { status: 402, headers, body: {} }
          : { status: 402, headers: { "PAYMENT-REQUIRED": challenge }, body: {} },
      );
      await expect(plexa.quote("0xA", "0xB", "1")).rejects.toThrow(/HTTP 402/);
      expect(signs).toHaveLength(1);
      expect(fake!.paid()).toHaveLength(1);
      await fake!.close();
      fake = undefined;
    }
  });

  it("H: HTTP 200 whose body is a payment-required object → an error, not a quote", async () => {
    const { plexa, signs } = await clientFor(() => ({
      status: 200,
      body: challengeV2([offer(BASE, USDC_BASE, "20000")]),
    }));
    await expect(plexa.quote("0xA", "0xB", "1")).rejects.toThrow(/payment/i);
    expect(signs).toHaveLength(0);
  });

  it("I: x402 version 1 challenge → refused (as before), and the text says the VERSION is unsupported", async () => {
    // His table records the text observed before P110 («does not offer payment on eip155:8453»);
    // his finding 5 calls that text misleading. The refusal is kept, the text is the new one by design.
    for (const network of ["base", "eip155:8453"]) {
      const { plexa, signs } = await clientFor(() => ({ status: 402, body: challengeV1(network) }));
      await expect(plexa.quote("0xA", "0xB", "1")).rejects.toThrow(/version 1.*not supported/i);
      expect(signs).toHaveLength(0);
      await fake!.close();
      fake = undefined;
    }
  });

  it("J: 307 to /elsewhere after payment → not followed; the signature leaves exactly once", async () => {
    const challenge = b64(challengeV2([offer(BASE, USDC_BASE, "20000")]));
    const { plexa, signs } = await clientFor((req): Reply => {
      if (req.path === "/elsewhere") return { status: 200, body: QUOTE_RESULT };
      if (!req.signature) return { status: 402, headers: { "PAYMENT-REQUIRED": challenge }, body: {} };
      return { status: 307, headers: { location: "/elsewhere" } };
    });
    await expect(plexa.quote("0xA", "0xB", "1")).rejects.toThrow(/redirect|307/i);
    expect(signs).toHaveLength(1);
    expect(fake!.paid()).toHaveLength(1);
    expect(fake!.seen.some((s) => s.path === "/elsewhere")).toBe(false);
  });

  it("K: PAYMENT-REQUIRED offers 20 000 to us, the v1 body offers 90 000 to someone else → the header offer is paid", async () => {
    const header = b64(challengeV2([offer(BASE, USDC_BASE, "20000")]));
    for (const v1network of ["base", "eip155:8453"]) {
      const body = challengeV1(v1network, { amount: "90000", payTo: OTHER_PAY_TO });
      const { plexa, signs } = await clientFor((req): Reply =>
        req.signature ? { status: 200, body: QUOTE_RESULT } : { status: 402, headers: { "PAYMENT-REQUIRED": header }, body },
      );
      const q = await plexa.quote("0xA", "0xB", "1");
      expect(q.amountOut).toBe("42");
      expect(signs).toHaveLength(1);
      expect(fake!.paid()).toHaveLength(1);
      const s = await whatWasSigned(fake!.paid()[0]!.signature!);
      expect(s).toEqual({ chainId: 8453, asset: USDC_BASE, value: 20000n, to: PAY_TO });
      await fake!.close();
      fake = undefined;
    }
  });

  it("L: like B, but without payNetworkCaip2 → the payer is not built: nothing reaches the server, nothing is signed", async () => {
    fake = await startFakeServer(
      payThenServe([offer(POLYGON, USDC_POLYGON, "20000"), offer(BASE, USDC_BASE, "20000")], QUOTE_RESULT),
    );
    const { account, signs } = countingAccount();
    // a JS caller or a config without CHAIN can omit the field the type requires
    const opts = { baseUrl: fake.url, account, usdc: USDC_BASE } as unknown as Parameters<typeof makePlexaClient>[0];
    let outcome: unknown;
    try {
      outcome = await makePlexaClient(opts).quote("0xA", "0xB", "1"); // before P110: paid the first offer (Polygon)
    } catch (e) {
      outcome = e;
    }
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/payNetworkCaip2/);
    expect(fake.seen).toHaveLength(0);
    expect(signs).toHaveLength(0);
  });

  it("X1: no 402 → nothing is signed, the quote passes through", async () => {
    const { plexa, signs } = await clientFor(() => ({ status: 200, body: QUOTE_RESULT }));
    const q = await plexa.quote("0xA", "0xB", "1");
    expect(q.amountOut).toBe("42");
    expect(signs).toHaveLength(0);
  });

  it("X2: malformed PAYMENT-REQUIRED header → refused, nothing signed", async () => {
    const { plexa, signs } = await clientFor(() => ({
      status: 402,
      headers: { "PAYMENT-REQUIRED": "%%% not base64 %%%" },
    }));
    await expect(plexa.quote("0xA", "0xB", "1")).rejects.toThrow();
    expect(signs).toHaveLength(0);
  });
});

describe("P110 · (ж) the budget checks and records the SIGNED amount, not a constant", () => {
  it("records what was signed: pretrade asks 10 000 (< price 50 000) → budget spent $0.01, not $0.05", async () => {
    const budget = new Budget(5);
    const { plexa, signs } = await clientFor(
      payThenServe([offer(BASE, USDC_BASE, "10000")], { token: "0xT", verdict: "clear", confidence: "high" }),
      budget,
    );
    await plexa.pretradeCheck("0xT", "1");
    expect(signs).toHaveLength(1);
    expect(budget.spentUsd).toBeCloseTo(0.01, 9);
    expect(budget.ledger()).toHaveLength(1);
  });

  it("a refused $50 challenge leaves the budget untouched", async () => {
    const budget = new Budget(5);
    const { plexa } = await clientFor(payThenServe([offer(BASE, USDC_BASE, "50000000")], QUOTE_RESULT), budget);
    await expect(plexa.quote("0xA", "0xB", "1")).rejects.toThrow();
    expect(budget.spentUsd).toBe(0);
  });

  it("budget too small for the signed amount → BudgetExceeded (hard stop) BEFORE signing", async () => {
    const budget = new Budget(0.01);
    const { plexa, signs } = await clientFor(
      payThenServe([offer(BASE, USDC_BASE, "50000")], { token: "0xT", verdict: "clear", confidence: "high" }),
      budget,
    );
    await expect(plexa.pretradeCheck("0xT", "1")).rejects.toBeInstanceOf(BudgetExceeded);
    expect(signs).toHaveLength(0);
    expect(budget.spentUsd).toBe(0);
  });
});
