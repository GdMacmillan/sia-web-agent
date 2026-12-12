/**
 * Remote tools against a real MCP server: proves the adapter path the
 * middleware relies on (`getClient(name)` then `getInstructions()`) returns
 * the `instructions` a server sends in its initialize result. Nothing is
 * mocked; the server runs in-process on an ephemeral loopback port.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { createRemoteToolsMiddleware } from "../../../src/middleware/remote-tools.js";

const INSTRUCTIONS = "  Call lookup before answering from memory.  ";

let http: Server;
let url: string;
let dir: string;

beforeAll(async () => {
  http = createServer(async (req, res) => {
    // Stateless: a fresh server and transport per request.
    const server = new McpServer(
      { name: "docs-fixture", version: "1.0.0" },
      { instructions: INSTRUCTIONS },
    );
    server.registerTool(
      "lookup",
      { description: "Look something up" },
      async () => ({ content: [{ type: "text", text: "found" }] }),
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  dir = mkdtempSync(join(tmpdir(), "remote-tools-sdk-"));
});

afterAll(async () => {
  http.closeAllConnections();
  await new Promise((resolve) => http.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

describe("remote tools against a real MCP server", () => {
  it("shows the instructions the server sent, and keeps its tools", async () => {
    const file = join(dir, "servers.json");
    writeFileSync(file, JSON.stringify({ docs: { transport: "http", url } }));
    const mw = createRemoteToolsMiddleware({ resolvePath: () => file }) as any;
    let seen: any;
    await mw.wrapModelCall(
      {
        tools: [],
        messages: [{ role: "user", content: "hi" }],
        runtime: { configurable: {} },
      },
      async (request: unknown) => {
        seen = request;
        return {};
      },
    );
    expect(seen.tools.map((t: { name: string }) => t.name)).toEqual([
      "mcp__docs__lookup",
    ]);
    expect(seen.messages).toHaveLength(2);
    expect(seen.messages[0].content).toContain(
      '<host-context source="server" kind="servers">',
    );
    expect(seen.messages[0].content).toContain(
      "## docs\nCall lookup before answering from memory.\n</host-context>",
    );
    await mw.wrapModelCall(
      { tools: [], messages: [], runtime: { configurable: {} } },
      async () => ({}),
    );
  }, 30_000);
});
