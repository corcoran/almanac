import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./server.js";

describe("request logging", () => {
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => warnings.push(warning);

  afterEach(() => {
    process.off("warning", onWarning);
    warnings.length = 0;
  });

  it("writes one line per request", async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    const app = buildApp({
      dbPath: ":memory:",
      trustProxyHeaders: false,
      logger: { level: "info", stream },
    });
    await app.ready();
    lines.length = 0;

    await app.inject({ method: "GET", url: "/api/v1/users/me" });

    const messages = lines.map((line) => (JSON.parse(line) as { msg: string }).msg);
    expect(messages).toEqual(["request completed"]);
    await app.close();
  });

  it("uses no deprecated Fastify options", async () => {
    process.on("warning", onWarning);
    const app = buildApp({ dbPath: ":memory:", trustProxyHeaders: false });
    await app.ready();
    await new Promise((resolve) => setImmediate(resolve));
    expect(warnings.map((warning) => warning.message)).toEqual([]);
    await app.close();
  });
});
