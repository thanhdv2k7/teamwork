import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpHttpServerConfig } from "@getpaseo/protocol/agent-types";

const HOST = "127.0.0.1";

export function dbxBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const path = env.DBX_MCP_BIN || join(homedir(), ".dbx", "bin", process.platform === "win32" ? "dbx-mcp.exe" : "dbx-mcp");
  return existsSync(path) ? path : null;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, HOST, resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("DBX port unavailable");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function accepting(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: HOST, port });
    socket.setTimeout(500);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => { socket.destroy(); resolve(false); });
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
  });
}

/** One read-only DBX HTTP process shared by the plugin's agent sessions. */
export class DbxServer {
  private child: ChildProcess | null = null;
  private endpoint: McpHttpServerConfig | null = null;
  private starting: Promise<McpHttpServerConfig> | null = null;

  constructor(private readonly connectionId?: string, private readonly endpointFile?: string) {}

  async ensure(): Promise<McpHttpServerConfig> {
    if (this.endpointFile) return this.configuredEndpoint();
    if (this.endpoint && this.child?.exitCode === null && this.child?.signalCode === null) return this.endpoint;
    if (this.starting) return this.starting;
    this.starting = this.start();
    try { return await this.starting; } finally { this.starting = null; }
  }

  private async configuredEndpoint(): Promise<McpHttpServerConfig> {
    const raw: unknown = JSON.parse(readFileSync(this.endpointFile!, "utf8"));
    if (!raw || typeof raw !== "object") throw new Error("Invalid DBX MCP endpoint file");
    const { url, headers } = raw as { url?: unknown; headers?: unknown };
    if (typeof url !== "string" || !headers || typeof headers !== "object")
      throw new Error("DBX MCP endpoint file needs url and headers");
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" || parsed.hostname !== HOST || parsed.pathname !== "/mcp")
      throw new Error("DBX MCP endpoint must be a local http://127.0.0.1:<port>/mcp URL");
    const safeHeaders = Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    if (!safeHeaders.Authorization) throw new Error("DBX MCP endpoint file needs Authorization header");
    const response = await fetch(url, {
      method: "POST",
      headers: { ...safeHeaders, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "teamwork", version: "1" },
      } }),
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok || !(await response.text()).includes('"name":"dbx"'))
      throw new Error(`DBX MCP endpoint rejected initialize (${response.status})`);
    return { type: "http", url, headers: safeHeaders };
  }

  private async start(): Promise<McpHttpServerConfig> {
    const binary = dbxBinary();
    if (!binary) throw new Error("DBX MCP binary missing; set DBX_MCP_BIN or install ~/.dbx/bin/dbx-mcp");
    const port = await freePort();
    const token = randomBytes(32).toString("base64");
    const child = spawn(binary, ["--http"], {
      windowsHide: true,
      stdio: "ignore",
      env: {
        ...process.env,
        DBX_MCP_HTTP_HOST: HOST,
        DBX_MCP_HTTP_PORT: String(port),
        DBX_MCP_HTTP_PATH: "/mcp",
        DBX_MCP_HTTP_TOKEN: token,
        DBX_MCP_ALLOW_WRITES: "false",
        ...(this.connectionId ? { DBX_MCP_SCOPE_CONNECTION_ID: this.connectionId } : {}),
      },
    });
    this.child = child;
    const failed = new Promise<never>((_, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`DBX MCP exited (${code})`)));
    });
    try {
      const ready = (async () => {
        const deadline = Date.now() + 12_000;
        while (Date.now() < deadline) {
          if (await accepting(port)) return;
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        throw new Error("DBX MCP HTTP startup timed out");
      })();
      await Promise.race([ready, failed]);
      return this.endpoint = {
        type: "http",
        url: `http://${HOST}:${port}/mcp`,
        headers: { Authorization: `Bearer ${token}` },
      };
    } catch (error) {
      child.kill();
      this.child = null;
      throw error;
    }
  }

  stop(): void {
    this.child?.kill();
    this.child = null;
    this.endpoint = null;
  }
}
