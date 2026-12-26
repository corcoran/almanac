import { readFileSync } from "node:fs";
import http from "node:http";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import express from "express";
import { ApiClient } from "./client.js";
import { loadConfig } from "./config.js";
import { createMcpHttpHandler } from "./http-handler.js";
import { AlmanacOAuthProvider } from "./oauth-provider.js";
import { createOidcClient } from "./oidc.js";
import { buildMcpServer } from "./server.js";

const cfg = loadConfig();
const api = new ApiClient({ baseUrl: cfg.ALMANAC_API_URL });
const mcpDeps = { api };

if (cfg.ALMANAC_MCP_TRANSPORT === "stdio") {
  // stdio: parent process is the trust boundary. No HTTP, no auth.
  // CRITICAL: anything written to stdout (console.log) corrupts the protocol
  // stream. Logs MUST go to stderr.
  //
  // The bearer threaded through to the API is captured from
  // ALMANAC_MCP_CLIENT_TOKEN at process start. In local dev this is a PAT
  // minted off the operator's user; in v1 stdio there's only one identity
  // per process lifetime.
  const token = cfg.ALMANAC_MCP_CLIENT_TOKEN ?? "";
  if (!token) {
    console.error("WARNING: ALMANAC_MCP_CLIENT_TOKEN is empty; API calls will fail with 401.");
  }
  const server = buildMcpServer(mcpDeps, () => token);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("almanac-mcp connected via stdio");
} else if (cfg.ALMANAC_MCP_TRANSPORT === "sse") {
  // sse: HTTP listener. Deprecated per the 2025-03-26 MCP spec rev — kept
  // here for backward compat with existing .env files. Operators should
  // migrate to ALMANAC_MCP_TRANSPORT=http (Streamable HTTP). The SSE branch
  // is slated for removal in a later cleanup pass.
  console.error(
    "WARNING: ALMANAC_MCP_TRANSPORT=sse is deprecated. Set ALMANAC_MCP_TRANSPORT=http to use Streamable HTTP.",
  );
  // SSE is a two-endpoint dance: client opens GET /sse to receive server→client
  // events, and POSTs JSON-RPC requests to /messages?sessionId=<id>. We track
  // live transports by sessionId so POSTs can be routed to the right stream.
  // Each connection gets its OWN Server instance — Server.connect() stores the
  // transport in a singleton field, so a shared Server would route replies to
  // whichever connection most recently called connect(), even for requests
  // that arrived on an older connection. mcp-remote reconnects routinely.
  const transports = new Map<string, SSEServerTransport>();
  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/sse") {
      // Per-connection bearer capture: extract Authorization header from the
      // incoming HTTP request, close over it for the connection lifetime, and
      // thread to API calls via `currentToken`. No static gate-check — the
      // API validates each PAT against `personal_access_tokens` table. The
      // sanity check below rejects requests with no Authorization header at
      // all, since a session without a bearer will 401 on every tool call.
      const authz = req.headers.authorization ?? "";
      if (!authz.startsWith("Bearer ")) {
        res.statusCode = 401;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: "Missing Authorization: Bearer <token>" }));
        return;
      }
      const bearer = authz.slice(7);

      const transport = new SSEServerTransport("/messages", res);
      transports.set(transport.sessionId, transport);
      res.on("close", () => transports.delete(transport.sessionId));
      const perConnectionServer = buildMcpServer(mcpDeps, () => bearer);
      await perConnectionServer.connect(transport);
      return;
    }
    if (req.method === "POST" && url.pathname === "/messages") {
      const sessionId = url.searchParams.get("sessionId");
      const transport = sessionId ? transports.get(sessionId) : undefined;
      if (!transport) {
        res.statusCode = 404;
        res.end("unknown session");
        return;
      }
      await transport.handlePostMessage(req, res);
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  httpServer.listen(cfg.ALMANAC_MCP_PORT, cfg.ALMANAC_MCP_HOST, () => {
    console.error(`almanac-mcp listening on ${cfg.ALMANAC_MCP_HOST}:${cfg.ALMANAC_MCP_PORT} (sse)`);
  });
  // Graceful shutdown for Docker `restart: unless-stopped` — SIGTERM gives us
  // ~10s before SIGKILL; close the HTTP server so in-flight SSE streams flush.
  // The stdio branch doesn't need this — stdin closure handles parent death.
  process.on("SIGTERM", () => {
    httpServer.close(() => process.exit(0));
  });
  process.on("SIGINT", () => {
    httpServer.close(() => process.exit(0));
  });
} else {
  // Streamable HTTP with optional OAuth 2.1.
  //
  // When ALMANAC_MCP_OAUTH_CLIENT_ID is set, the server mounts the SDK's
  // mcpAuthRouter which serves the .well-known discovery endpoints,
  // /authorize, /token, and /register — letting Claude mobile and ChatGPT
  // connect via the standard MCP OAuth flow. The upstream IdP is whichever
  // OIDC provider is configured via ALMANAC_MCP_OIDC_ISSUER.
  //
  // When the OAuth vars are NOT set, the server falls back to the previous
  // behavior: raw Bearer token (PAT) validation only.
  //
  // In both modes, PATs continue to work — the /mcp handler accepts any
  // Bearer token and threads it to the API for validation.

  // Load allowed emails for the OAuth allowlist.
  function loadAllowedEmails(): Set<string> {
    const raw = cfg.ALMANAC_ALLOWED_EMAILS ?? cfg.ALMANAC_MCP_ALLOWED_EMAILS ?? "";
    if (!raw) return new Set();
    // If it looks like a file path, read it
    if (raw.startsWith("/") || raw.startsWith("./")) {
      try {
        const content = readFileSync(raw, "utf-8");
        return new Set(
          content
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l && !l.startsWith("#")),
        );
      } catch (err) {
        console.error(`WARNING: Could not read allowed-emails file ${raw}:`, err);
        return new Set();
      }
    }
    // Otherwise treat as comma-separated list
    return new Set(
      raw
        .split(",")
        .map((e) => e.trim())
        .filter(Boolean),
    );
  }

  // Bind the four OAuth env vars to consts and gate on explicit
  // `!== undefined` checks so control-flow analysis narrows each to `string`
  // inside the `if (oauthEnabled)` block — no non-null assertions needed.
  const oauthClientId = cfg.ALMANAC_MCP_OAUTH_CLIENT_ID;
  const oauthClientSecret = cfg.ALMANAC_MCP_OAUTH_CLIENT_SECRET;
  const oauthPublicUrl = cfg.ALMANAC_MCP_PUBLIC_URL;
  const oauthIssuer = cfg.ALMANAC_MCP_OIDC_ISSUER;
  const oauthEnabled =
    oauthClientId !== undefined &&
    oauthClientSecret !== undefined &&
    oauthPublicUrl !== undefined &&
    oauthIssuer !== undefined;

  const handleMcpRequest = createMcpHttpHandler(mcpDeps);

  if (oauthEnabled) {
    // ─── OAuth 2.1 mode ───────────────────────────────────────────
    const publicUrl = oauthPublicUrl;
    const allowedEmails = loadAllowedEmails();

    const oidc = createOidcClient({
      issuer: oauthIssuer,
      clientId: oauthClientId,
      clientSecret: oauthClientSecret,
    });

    const oauthProvider = new AlmanacOAuthProvider({
      publicBaseUrl: publicUrl,
      callbackPath: cfg.ALMANAC_MCP_OAUTH_CALLBACK_PATH,
      allowedEmails,
      apiUrl: cfg.ALMANAC_API_URL,
      oidc,
    });

    const app = express();

    // The SDK's auth router must be mounted at / — it serves
    // /.well-known/*, /authorize, /token, /register.
    app.use(
      mcpAuthRouter({
        provider: oauthProvider,
        issuerUrl: new URL(publicUrl),
        baseUrl: new URL(publicUrl),
        resourceServerUrl: new URL("/mcp", publicUrl),
        resourceName: "Almanac MCP",
        scopesSupported: ["mcp:tools"],
      }),
    );

    // OAuth callback — outside the SDK's router.
    app.get(cfg.ALMANAC_MCP_OAUTH_CALLBACK_PATH, async (req, res) => {
      await oauthProvider.handleCallback(
        req.query as { code?: string; state?: string; error?: string },
        res,
      );
    });

    app.all("/mcp", handleMcpRequest);

    const httpServer = app.listen(cfg.ALMANAC_MCP_PORT, cfg.ALMANAC_MCP_HOST, () => {
      console.error(
        `almanac-mcp listening on ${cfg.ALMANAC_MCP_HOST}:${cfg.ALMANAC_MCP_PORT} (http, Streamable HTTP + OAuth 2.1)`,
      );
      console.error(`  OAuth issuer: ${oauthIssuer}`);
      console.error(`  OAuth callback: ${publicUrl}${cfg.ALMANAC_MCP_OAUTH_CALLBACK_PATH}`);
    });

    process.on("SIGTERM", () => {
      httpServer.close(() => process.exit(0));
    });
    process.on("SIGINT", () => {
      httpServer.close(() => process.exit(0));
    });
  } else {
    // ─── PAT-only mode (no OAuth) ─────────────────────────────────
    // Original behavior: raw http.createServer, Bearer PAT only.
    const httpServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/mcp") {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      await handleMcpRequest(req, res);
    });

    httpServer.listen(cfg.ALMANAC_MCP_PORT, cfg.ALMANAC_MCP_HOST, () => {
      console.error(
        `almanac-mcp listening on ${cfg.ALMANAC_MCP_HOST}:${cfg.ALMANAC_MCP_PORT} (http, Streamable HTTP, PAT-only)`,
      );
    });

    process.on("SIGTERM", () => {
      httpServer.close(() => process.exit(0));
    });
    process.on("SIGINT", () => {
      httpServer.close(() => process.exit(0));
    });
  }
}
