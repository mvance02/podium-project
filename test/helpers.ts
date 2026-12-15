import type { AddressInfo } from "node:net";
import { parseConfig } from "../src/config/load.ts";
import { createGateway, type Gateway } from "../src/server.ts";

export { startMockUpstream, type MockUpstream } from "../mock/upstream.ts";

export interface RunningGateway {
  readonly url: string;
  readonly gateway: Gateway;
  close(): Promise<void>;
}

/**
 * Boots a gateway on an ephemeral port from YAML text. Going through the real
 * YAML loader means every test also exercises config parsing, and every test
 * uses its own config - proof the gateway is schema-driven, not tied to gateway.yaml.
 */
export async function startGateway(yaml: string): Promise<RunningGateway> {
  const { config } = parseConfig(yaml);
  const gateway = createGateway(config, { log: () => {} });
  await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
  const port = (gateway.server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, gateway, close: () => gateway.close() };
}

export interface TestResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  json<T = Record<string, unknown>>(): T;
}

export async function send(url: string, init: RequestInit = {}): Promise<TestResponse> {
  const res = await fetch(url, init);
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: <T>() => JSON.parse(text) as T };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
