/**
 * P110 — USDC каждой сети (chains.ts, Circle) сверяется при запуске со вторым
 * независимым источником — таблицей DEFAULT_STABLECOINS библиотеки @x402/evm.
 * Контроль подделкой (правило 1.10): подменённый адрес обязан останавливать запуск.
 */
import { describe, it, expect } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { AGENT_CHAINS } from "../../src/chains.js";
import { makePlexaClient, PLEXA_ROUTE_PRICE_ATOMIC } from "../../src/plexa-client.js";
import { assertUsdcMatchesX402Defaults } from "../../src/payer-guard.js";
import { ANVIL_KEY } from "./helpers/fake_x402_server.js";

describe("P110 · USDC constant checked at startup (agent)", () => {
  for (const c of Object.values(AGENT_CHAINS)) {
    it(`${c.key}: chains.ts USDC equals @x402/evm DEFAULT_STABLECOINS[eip155:${c.chainId}]`, () => {
      expect(() => assertUsdcMatchesX402Defaults(`eip155:${c.chainId}`, c.usdc)).not.toThrow();
    });
  }

  it("control: makePlexaClient refuses to build with a tampered USDC", () => {
    expect(() =>
      makePlexaClient({
        baseUrl: "http://127.0.0.1:1",
        account: privateKeyToAccount(ANVIL_KEY),
        payNetworkCaip2: "eip155:8453",
        usdc: "0x1111111111111111111111111111111111111111",
      }),
    ).toThrow(/refusing to start the payer/);
  });

  it("route ceilings equal Plexa's published prices: quote $0.02, pretrade $0.05", () => {
    expect(PLEXA_ROUTE_PRICE_ATOMIC["/v1/quote"]).toBe(20_000n);
    expect(PLEXA_ROUTE_PRICE_ATOMIC["/v1/pretrade/check"]).toBe(50_000n);
  });
});
