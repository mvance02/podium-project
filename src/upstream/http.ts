import http, { type Agent, type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import type { HeaderMap } from "../context.ts";

export interface UpstreamRequest {
  method: string;
  headers?: HeaderMap;
  body?: Buffer;
  signal: AbortSignal;
  /** Keep-alive pool for plain-http targets; https targets use Node's default agent, which owns TLS sessions. */
  agent: Agent;
}

export interface BodyLimits {
  maxBodyBytes: number;
}

export type UpstreamOutcome =
  | { kind: "response"; status: number; headers: IncomingHttpHeaders; body: Buffer }
  | { kind: "error"; reason: string };

/**
 * The single place that turns a node:http exchange into a settled outcome.
 * node:http has many ways to end a request without a response (101 upgrade,
 * hang-up before or mid-response, abort, oversized body), and missing one
 * leaves a promise that never settles: a proxied request hangs, or a health
 * probe freezes its target forever. Every close path resolves exactly once
 * here, the body is capped so an upstream cannot exhaust memory, and the
 * promise never rejects, so callers map outcomes to their own policy
 * (status codes, health) without try/catch.
 */
export function requestOnce(url: URL, options: UpstreamRequest, limits: BodyLimits): Promise<UpstreamOutcome> {
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  return new Promise((resolve) => {
    let settled = false;
    const settle = (outcome: UpstreamOutcome): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    const fail = (reason: string): void => settle({ kind: "error", reason });

    try {
      const req = transport.request(
        url,
        { method: options.method, headers: options.headers, signal: options.signal, agent: isHttps ? undefined : options.agent },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status < 100 || status > 599) {
            res.destroy();
            fail(`invalid upstream status code ${status}`);
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > limits.maxBodyBytes) {
              res.destroy(new Error(`upstream body exceeded ${limits.maxBodyBytes} bytes`));
              return;
            }
            chunks.push(chunk);
          });
          res.on("error", (err) => fail(describeError(err)));
          res.on("end", () => settle({ kind: "response", status, headers: res.headers, body: Buffer.concat(chunks) }));
          res.on("close", () => fail("upstream closed the connection mid-response"));
        },
      );
      req.on("error", (err) => fail(describeError(err)));
      // A 101 reply with no 'upgrade' listener destroys the socket silently; the gateway doesn't proxy upgrades.
      req.on("upgrade", (_res, socket) => {
        socket.destroy();
        fail("upstream attempted a protocol upgrade, which is not supported");
      });
      req.on("close", () => fail("upstream closed the connection without a response"));
      req.end(options.body);
    } catch (err) {
      // transport.request throws synchronously on invalid input (e.g. a header with control characters).
      fail(err instanceof Error ? describeError(err) : String(err));
    }
  });
}

/** Connection errors to dual-stack hosts arrive as an AggregateError with an empty message; the code is what matters. */
function describeError(err: Error): string {
  const code = (err as NodeJS.ErrnoException).code;
  return [code, err.message].filter(Boolean).join(": ") || err.name;
}
