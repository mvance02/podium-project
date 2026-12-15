import type { IncomingMessage } from "node:http";
import { gatewayError, type Middleware } from "../context.ts";

/** Client request bodies are buffered (needed for retries and body transforms), so they are capped. */
export const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

type BodyResult = Buffer | "too_large" | "aborted";

/**
 * Buffers the client's request body. It is a pipeline stage rather than work
 * done up front so that rate limiting and auth reject a caller before the
 * gateway spends memory reading up to `limitBytes` from it. Node discards the
 * unread body of a rejected request when the response finishes.
 */
export function createBodyReader(limitBytes: number): Middleware {
  return async (ctx, next) => {
    const body = await readBody(ctx.req, limitBytes);
    if (body === "too_large") {
      ctx.response = gatewayError(413, "payload_too_large", `request body exceeds ${limitBytes} bytes`);
      return;
    }
    if (body === "aborted") {
      // A client that disconnects mid-upload is not a gateway fault; keep it out of 5xx counts.
      ctx.response = gatewayError(499, "client_closed_request", "client disconnected while sending the request body");
      return;
    }
    ctx.requestBody = body;
    await next();
  };
}

function readBody(req: IncomingMessage, limit: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.removeAllListeners("data");
        req.resume();
        resolve("too_large");
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => resolve("aborted"));
    req.on("close", () => {
      if (!req.complete) resolve("aborted");
    });
  });
}
