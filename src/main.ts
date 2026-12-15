import { ConfigError, loadConfigFile } from "./config/load.ts";
import { createGateway } from "./server.ts";

/**
 * Entry point. Config path comes from argv[2] or GATEWAY_CONFIG. Invalid config
 * is fatal at startup (exit 1) with every problem listed - a gateway must never
 * come up half-configured.
 */
function main(): void {
  const configPath = process.argv[2] ?? process.env["GATEWAY_CONFIG"];
  if (!configPath) {
    process.stderr.write("usage: node src/main.ts <config.yaml>   (or set GATEWAY_CONFIG)\n");
    process.exit(2);
  }

  let loaded;
  try {
    loaded = loadConfigFile(configPath);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
  for (const warning of loaded.warnings) process.stderr.write(`config warning: ${warning}\n`);

  const { config } = loaded;
  const gateway = createGateway(config);
  gateway.server.on("error", (err) => {
    process.stderr.write(`failed to start gateway on port ${config.port}: ${err.message}\n`);
    process.exit(1);
  });
  gateway.server.listen(config.port, () => {
    process.stdout.write(
      `${JSON.stringify({ level: "info", msg: "gateway listening", port: config.port, routes: config.routes.map((r) => r.path) })}\n`,
    );
  });

  const shutdown = (signal: string): void => {
    process.stdout.write(`${JSON.stringify({ level: "info", msg: "shutting down", signal })}\n`);
    const forceExit = setTimeout(() => process.exit(1), 10_000);
    forceExit.unref();
    void gateway.close().then(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main();
