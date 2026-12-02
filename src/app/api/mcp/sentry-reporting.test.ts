// @vitest-environment node
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";
import { getIconById } from "@/lib/queries";
import { checkPublicRateLimit } from "@/lib/rate-limit";
import { getTrustedClientIp } from "@/lib/request-ip";
import { createServerBeforeSend } from "@/lib/sentry-options";

// What reaches Sentry from /api/mcp, end to end: the real route, the real MCP
// SDK, and the real Sentry MCP server instrumentation from the installed
// @sentry/nextjs. Only the database, auth and rate-limit boundaries are mocked.

interface CapturedException {
  type?: string;
  value?: string;
  mechanism?: { type?: string; data?: Record<string, unknown> };
}

interface CapturedEvent {
  exception?: { values?: CapturedException[] };
}

/** Loads the @sentry/node build that @sentry/nextjs runs on the server. */
async function loadSentryNode() {
  const require = createRequire(import.meta.url);
  const nextjsEntry = require.resolve("@sentry/nextjs");
  const nodePackage = require.resolve("@sentry/node/package.json", { paths: [nextjsEntry] });
  return import(pathToFileURL(join(dirname(nodePackage), "build/esm/index.js")).href);
}

const sentry = vi.hoisted(() => ({ wrap: (server: unknown) => server }));

// Production injects this wrap at McpServer construction (Sentry's
// mcpServerIntegration via the bundler); tests get the same wrap here.
vi.mock("@modelcontextprotocol/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/server")>();
  class InstrumentedMcpServer extends actual.McpServer {
    constructor(...args: ConstructorParameters<typeof actual.McpServer>) {
      super(...args);
      sentry.wrap(this);
    }
  }
  return { ...actual, McpServer: InstrumentedMcpServer };
});

vi.mock("@/lib/queries", () => ({
  getSources: vi.fn().mockResolvedValue([]),
  getCategories: vi.fn().mockResolvedValue([]),
  getTotalIconCount: vi.fn().mockResolvedValue(0),
  searchIcons: vi.fn().mockResolvedValue([]),
  getSearchCount: vi.fn().mockResolvedValue(0),
  getIconById: vi.fn(),
  getIconsByIds: vi.fn().mockResolvedValue([]),
  getIconsByNames: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/auth/api-token", () => ({ validateApiToken: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({
  checkPublicRateLimit: vi.fn(),
  getRateLimitHeaders: vi.fn().mockReturnValue({}),
}));
vi.mock("@/lib/request-ip", () => ({ getTrustedClientIp: vi.fn() }));

const captured: CapturedException[] = [];
const reported: CapturedException[] = [];
let flush: () => Promise<unknown> = async () => true;

const LIST_TOOLS = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const LEGACY_HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "MCP-Protocol-Version": "2025-11-25",
};

/** Posts a raw body to /api/mcp and waits for Sentry to process what it captured. */
async function post(body: string, headers: Record<string, string> = LEGACY_HEADERS): Promise<number> {
  const response = await POST(new Request("https://unicon.sh/api/mcp", { method: "POST", headers, body }));
  await response.text();
  await flush();
  return response.status;
}

describe("Sentry reporting for /api/mcp", () => {
  beforeAll(async () => {
    const Sentry = await loadSentryNode();
    const beforeSend = createServerBeforeSend();
    Sentry.init({
      dsn: "https://public@o0.ingest.sentry.io/0",
      defaultIntegrations: false,
      transport: () => ({ send: async () => ({}), flush: async () => true }),
      beforeSend: (event: CapturedEvent) => {
        const last = event.exception?.values?.at(-1);
        if (last) captured.push(last);
        if (last && beforeSend(event)) reported.push(last);
        return null;
      },
    });
    sentry.wrap = Sentry.wrapMcpServerWithSentry;
    flush = () => Sentry.flush(1000);
  });

  beforeEach(() => {
    captured.length = 0;
    reported.length = 0;
    vi.mocked(checkPublicRateLimit).mockResolvedValue({ success: true, limit: 60, remaining: 59, reset: 0 });
    vi.mocked(getTrustedClientIp).mockReturnValue("203.0.113.10");
  });

  it.each([
    ["a body that is not JSON", "{not json", LEGACY_HEADERS, 400, "SyntaxError"],
    ["an empty body", "", LEGACY_HEADERS, 400, "SyntaxError"],
    ["a client that does not accept SSE", LIST_TOOLS, { ...LEGACY_HEADERS, Accept: "application/json" }, 406, "Error"],
    ["a body that is not sent as JSON", LIST_TOOLS, { ...LEGACY_HEADERS, "Content-Type": "text/plain" }, 415, "Error"],
  ])("should not report %s", async (_name, body, headers, status, capturedType) => {
    expect(await post(body, headers)).toBe(status);

    // The SDK still hands the rejection to Sentry; the server beforeSend drops it.
    expect(captured).toEqual([
      expect.objectContaining({
        type: capturedType,
        mechanism: expect.objectContaining({ type: "auto.ai.mcp_server", data: { error_type: "transport" } }),
      }),
    ]);
    expect(reported).toEqual([]);
  });

  it("should not hand invalid JSON-RPC or unknown protocol versions to Sentry at all", async () => {
    expect(await post('{"jsonrpc":"2.0","id":1}')).toBe(400);
    expect(await post(LIST_TOOLS, { ...LEGACY_HEADERS, "MCP-Protocol-Version": "2099-01-01" })).toBe(400);

    expect(captured).toEqual([]);
  });

  it("should still report a tool that fails on the server", async () => {
    vi.mocked(getIconById).mockRejectedValue(new Error("database unavailable"));
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_icon", arguments: { iconId: "lucide:home" } } };

    expect(await post(JSON.stringify(call))).toBe(200);

    expect(reported).toEqual([
      expect.objectContaining({
        value: "database unavailable",
        mechanism: expect.objectContaining({ type: "auto.ai.mcp_server" }),
      }),
    ]);
  });
});
