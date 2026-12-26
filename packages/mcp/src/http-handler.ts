import { randomUUID } from "node:crypto";
import type http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { type ApiClient, ApiHttpError } from "./client.js";
import { buildMcpServer, type McpDeps } from "./server.js";

const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

type TokenCheck = "valid" | "invalid" | "unavailable";

async function checkToken(api: ApiClient, bearer: string): Promise<TokenCheck> {
  try {
    await api.request("GET", "/api/v1/auth/whoami", undefined, { bearer });
    return "valid";
  } catch (err) {
    if (err instanceof ApiHttpError && (err.status === 401 || err.status === 403)) return "invalid";
    console.error("Token check failed:", err);
    return "unavailable";
  }
}

// Handler for /mcp requests — shared between OAuth and non-OAuth modes.
// The bearer is captured from the Authorization header (either a PAT or
// an OAuth-issued token) and threaded to the API.
export function createMcpHttpHandler(mcpDeps: McpDeps) {
  const transports = new Map<string, StreamableHTTPServerTransport>();

  return async function handleMcpRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    const authz = req.headers.authorization ?? "";
    const bearer = authz.startsWith("Bearer ") ? authz.slice(7) : "";
    if (!bearer) {
      res.statusCode = 401;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "Missing Authorization: Bearer <token>" }));
      return;
    }

    const sessionId = req.headers["mcp-session-id"];
    if (typeof sessionId === "string") {
      const existing = transports.get(sessionId);
      if (existing) {
        await existing.handleRequest(req, res);
        return;
      }
      // Session ID not recognized (e.g. server restarted, in-memory map
      // wiped). Return 404 per the Streamable HTTP spec — this signals the
      // client to discard the stale session and re-initialize.
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "Session not found" }));
      return;
    }

    // No session yet, so the only thing that can follow is an initialize —
    // which is a POST. Clients that open the SSE stream first (GET) land here;
    // handing that to a fresh transport gets "Server not initialized" (400),
    // which reads as a broken server rather than "initialize first". 405 with
    // Allow tells the client to POST instead.
    if (req.method !== "POST") {
      res.statusCode = 405;
      res.setHeader("content-type", "application/json");
      res.setHeader("allow", "POST");
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Method Not Allowed: initialize with POST first" },
          id: null,
        }),
      );
      return;
    }

    // Must run before the transport handles the request, which reads the body.
    const tokenCheck = await checkToken(mcpDeps.api, bearer);
    if (tokenCheck !== "valid") {
      // 401 makes clients discard their token, so an API outage must not use it.
      res.statusCode = tokenCheck === "invalid" ? 401 : 503;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: tokenCheck === "invalid" ? "Invalid or revoked token" : "Cannot check the token",
        }),
      );
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        transports.set(sid, transport);
      },
    });

    const perConnectionServer = buildMcpServer(mcpDeps, () => bearer);
    await perConnectionServer.connect(transport);

    transport.onclose = () => {
      if (transport.sessionId) transports.delete(transport.sessionId);
    };

    await transport.handleRequest(req, res);
  };
}
