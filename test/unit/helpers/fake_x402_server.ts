/**
 * P110 — поддельный x402-сервер для тестов класса 1 (без сети: только 127.0.0.1).
 *
 * Зачем свой, а не чужой набор: внешний проверяющий (x402-conformance) прогнал наш
 * клиент против своего поддельного сервера; его код мы не скачиваем и не запускаем.
 * Здесь — те же случаи, воспроизведённые с нуля.
 *
 * Главное правило этого файла: тест проверяет ПОДПИСАННОЕ, а не текст журнала.
 * `whatWasSigned` восстанавливает адрес подписавшего EIP-712 по домену-кандидату
 * (сеть + контракт токена). Совпал с плательщиком — значит, подписано именно это.
 * Типы EIP-3009 записаны здесь по спецификации, а не импортированы из кода клиента:
 * проверка не должна зависеть от того, что проверяет.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { getAddress, recoverTypedDataAddress, type Address, type Hex } from "viem";

/** Anvil test key #0 — публичный, денег нет. */
export const ANVIL_KEY: Hex = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
export const PAYER: Address = getAddress("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");

/** USDC по Circle, https://developers.circle.com/stablecoins/usdc-contract-addresses (прочитано 2026-12-19). */
export const USDC_BASE: Address = getAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
export const USDC_POLYGON: Address = getAddress("0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359");
/** «чужой токен» — любой адрес, который не USDC. */
export const FOREIGN_TOKEN: Address = getAddress("0x1111111111111111111111111111111111111111");
/** получатель в предложениях этого сервера («наш» адрес Plexa в тестах) */
export const PAY_TO: Address = getAddress("0x2222222222222222222222222222222222222222");
/** другой получатель — для тела v1, которое спорит с заголовком (случай K проверяющего) */
export const OTHER_PAY_TO: Address = getAddress("0x3333333333333333333333333333333333333333");

export type Caip2 = `eip155:${number}`;

/** Одно предложение оплаты x402 v2. Домен EIP-712 (`extra`) — как у настоящего USDC, у всех. */
export function offer(network: Caip2, asset: Address, amount: string, extra: Record<string, unknown> = {}) {
  return {
    scheme: "exact",
    network,
    asset,
    amount,
    payTo: PAY_TO,
    maxTimeoutSeconds: 60,
    extra: { name: "USD Coin", version: "2", ...extra },
  };
}

export function challengeV2(accepts: unknown[]) {
  return {
    x402Version: 2,
    error: "Payment required",
    resource: { url: "http://127.0.0.1/v1/quote", description: "fake", mimeType: "application/json" },
    accepts,
  };
}

/** 402 первой версии: требования в теле, сеть простым именем (как в x402 v1). */
export function challengeV1(network: string, over: { amount?: string; payTo?: Address } = {}) {
  return {
    x402Version: 1,
    error: "Payment required",
    accepts: [
      {
        scheme: "exact",
        network,
        maxAmountRequired: over.amount ?? "20000",
        resource: "http://127.0.0.1/v1/quote",
        description: "fake",
        mimeType: "application/json",
        payTo: over.payTo ?? PAY_TO,
        maxTimeoutSeconds: 60,
        asset: USDC_BASE,
        extra: { name: "USD Coin", version: "2" },
      },
    ],
  };
}

export const b64 = (x: unknown): string => Buffer.from(JSON.stringify(x)).toString("base64");

/**
 * Заголовок `PAYMENT-RESPONSE` — итог расчёта. Поля — по типу `SettleResponse` в
 * `@x402/core` 2.15.0 (src/types/facilitator.ts): success, errorReason, payer,
 * transaction, network; кодировка — base64 от JSON (`encodePaymentResponseHeader`).
 */
export function settleHeader(success: boolean, network: Caip2 = "eip155:8453"): string {
  return b64(
    success
      ? { success: true, payer: PAYER, transaction: `0x${"ab".repeat(32)}`, network }
      : { success: false, errorReason: "insufficient_funds", payer: PAYER, transaction: "", network },
  );
}

export interface Seen {
  method: string;
  path: string;
  /** заголовок подписи v2 (`PAYMENT-SIGNATURE`) или v1 (`X-PAYMENT`), если был */
  signature?: string;
}

export interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export type Handler = (req: Seen) => Reply;

export interface FakeServer {
  url: string;
  seen: Seen[];
  /** запросы, ушедшие с подписью платежа */
  paid(): Seen[];
  close(): Promise<void>;
}

export async function startFakeServer(handler: Handler): Promise<FakeServer> {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume(); // тело не нужно: решает путь и заголовок подписи
    req.on("end", () => {
      const sig = req.headers["payment-signature"] ?? req.headers["x-payment"];
      const rec: Seen = {
        method: req.method ?? "",
        path: (req.url ?? "").split("?")[0]!,
        ...(typeof sig === "string" ? { signature: sig } : {}),
      };
      seen.push(rec);
      const r = handler(rec);
      const headers: Record<string, string> = { ...(r.headers ?? {}) };
      let payload = "";
      if (r.body !== undefined) {
        payload = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
        headers["content-type"] ??= "application/json";
      }
      res.writeHead(r.status, headers);
      res.end(payload);
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    paid: () => seen.filter((s) => s.signature !== undefined),
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}

/**
 * Обычный сценарий: без подписи — 402 с этими предложениями, с подписью — 200
 * (с заголовками `paidHeaders`, например `PAYMENT-RESPONSE`).
 */
export function payThenServe(
  accepts: unknown[],
  result: unknown = { amountOut: "42" },
  paidHeaders: Record<string, string> = {},
): Handler {
  return (req) =>
    req.signature
      ? { status: 200, headers: paidHeaders, body: result }
      : { status: 402, headers: { "PAYMENT-REQUIRED": b64(challengeV2(accepts)) }, body: {} };
}

// --- что именно подписано -------------------------------------------------------

const TRANSFER_WITH_AUTHORIZATION = [
  { name: "from", type: "address" },
  { name: "to", type: "address" },
  { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" },
  { name: "validBefore", type: "uint256" },
  { name: "nonce", type: "bytes32" },
] as const;

/** домены, против которых проверяем подпись: (сеть, контракт токена) */
const CANDIDATE_DOMAINS: ReadonlyArray<{ chainId: number; asset: Address }> = [
  { chainId: 8453, asset: USDC_BASE },
  { chainId: 8453, asset: FOREIGN_TOKEN },
  { chainId: 137, asset: USDC_POLYGON },
];

export interface Signed {
  /** сеть и токен, для которых подпись действительна; null — ни для одного кандидата */
  chainId: number | null;
  asset: Address | null;
  value: bigint;
  to: Address;
}

export async function whatWasSigned(header: string): Promise<Signed> {
  const p = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  const a = p.payload.authorization;
  const message = {
    from: getAddress(a.from),
    to: getAddress(a.to),
    value: BigInt(a.value),
    validAfter: BigInt(a.validAfter),
    validBefore: BigInt(a.validBefore),
    nonce: a.nonce as Hex,
  };
  for (const d of CANDIDATE_DOMAINS) {
    const signer = await recoverTypedDataAddress({
      domain: { name: "USD Coin", version: "2", chainId: d.chainId, verifyingContract: d.asset },
      types: { TransferWithAuthorization: TRANSFER_WITH_AUTHORIZATION },
      primaryType: "TransferWithAuthorization",
      message,
      signature: p.payload.signature as Hex,
    });
    if (getAddress(signer) === PAYER) return { chainId: d.chainId, asset: d.asset, value: message.value, to: message.to };
  }
  return { chainId: null, asset: null, value: message.value, to: message.to };
}
