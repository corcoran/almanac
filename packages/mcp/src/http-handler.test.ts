import http from "node:http";
import type { AddressInfo } from "node:net";
import { buildApp } from "@almanac/api/server";
import { seedUser } from "@almanac/core/bootstrap";
import { mintToken } from "@almanac/core/repos";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./client.js";
import { createMcpHttpHandler } from "./http-handler.js";

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  },
};

describe("createMcpHttpHandler", () => {
  let app: ReturnType<typeof buildApp>;
  let server: http.Server;
  let url: string;
  let token: string;
  let otherToken: string;

  async function serve(apiUrl: string): Promise<void> {
    const handle = createMcpHttpHandler({ api: new ApiClient({ baseUrl: apiUrl }) });
    server = http.createServer((req, res) => void handle(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  }

  function post(bearer: string, body: unknown, sessionId?: string): Promise<Response> {
    return fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  beforeEach(async () => {
    app = buildApp({ dbPath: ":memory:", trustProxyHeaders: false });
    const { user_id } = seedUser(app.db, {
      name: "Test",
      dob: "1990-01-01",
      height_cm: 180,
      sex: "male",
    });
    token = mintToken(app.db, { user_id, name: "http-handler-test" }).token;
    otherToken = mintToken(app.db, { user_id, name: "http-handler-other" }).token;
    await app.listen({ port: 0, host: "127.0.0.1" });
    await serve(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}`);
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await app.close();
  });

  async function openSession(): Promise<string> {
    const res = await post(token, INITIALIZE);
    expect(res.status).toBe(200);
    await res.text();
    const sessionId = res.headers.get("mcp-session-id");
    if (!sessionId) throw new Error("no session id");
    return sessionId;
  }

  it("opens a session for a valid token", async () => {
    expect(await openSession()).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("rejects an unknown token before opening a session", async () => {
    const res = await post("made-up", INITIALIZE);
    expect(res.status).toBe(401);
    expect(res.headers.get("mcp-session-id")).toBeNull();
  });

  it.each([
    "POST",
    "GET",
    "DELETE",
  ])("rejects %s on an open session without a token", async (method) => {
    const sessionId = await openSession();
    const res = await fetch(url, {
      method,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId,
      },
      ...(method === "POST"
        ? { body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) }
        : {}),
    });
    await res.body?.cancel();
    expect(res.status).toBe(401);
  });

  it.each([
    "POST",
    "GET",
    "DELETE",
  ])("hides an open session from %s with a different token", async (method) => {
    const sessionId = await openSession();
    const listTools = { jsonrpc: "2.0", id: 2, method: "tools/list" };
    for (const bearer of ["made-up", otherToken]) {
      const res = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId,
        },
        ...(method === "POST" ? { body: JSON.stringify(listTools) } : {}),
      });
      await res.body?.cancel();
      expect(res.status).toBe(404);
    }

    const res = await post(token, listTools, sessionId);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"tools"');
  });

  it("answers an unknown token without waiting for the request body", async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = http.request(url, {
        method: "POST",
        headers: {
          authorization: "Bearer made-up",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": "1000000",
        },
      });
      req.setTimeout(1500, () => req.destroy(new Error("server waited for the body")));
      req.on("error", reject);
      req.on("response", (res) => {
        resolve(res.statusCode);
        req.destroy();
      });
      req.write("{");
    });
    expect(status).toBe(401);
  });

  it("answers 503, not 401, when the API cannot check the token", async () => {
    await app.close();
    const res = await post(token, INITIALIZE);
    expect(res.status).toBe(503);
  });

  it("rejects a request body over 1 MiB", async () => {
    const res = await post(token, { ...INITIALIZE, padding: "x".repeat(1024 * 1024) });
    expect(res.status).toBe(413);
  });

  it("rejects a tool call with too many input elements", async () => {
    const sessionId = await openSession();
    const res = await post(
      token,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "log_workout", arguments: { exercises: Array(10_001).fill(0) } },
      },
      sessionId,
    );
    const text = await res.text();
    expect(text).toContain('"isError":true');
    expect(text).toContain("more than the maximum of 10000 elements");
  });
});
