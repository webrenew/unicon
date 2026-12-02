// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";
import { validateApiToken } from "@/lib/auth/api-token";
import { checkPublicRateLimit } from "@/lib/rate-limit";
import { getTrustedClientIp } from "@/lib/request-ip";

// Protocol-level tests against the real MCP SDK. Only the database, auth and
// rate-limit boundaries are mocked; listing tools never reaches them.
vi.mock("@/lib/queries", () => ({
  getSources: vi.fn().mockResolvedValue([]),
  getCategories: vi.fn().mockResolvedValue([]),
  getTotalIconCount: vi.fn().mockResolvedValue(0),
  searchIcons: vi.fn().mockResolvedValue([]),
  getSearchCount: vi.fn().mockResolvedValue(0),
  getIconById: vi.fn().mockResolvedValue(null),
  getIconsByIds: vi.fn().mockResolvedValue([]),
  getIconsByNames: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(),
}));

vi.mock("@/lib/auth/api-token", () => ({
  validateApiToken: vi.fn(),
}));

vi.mock("@/lib/rate-limit", () => ({
  checkPublicRateLimit: vi.fn(),
  getRateLimitHeaders: vi.fn().mockReturnValue({}),
}));

vi.mock("@/lib/request-ip", () => ({
  getTrustedClientIp: vi.fn(),
}));

// The real handlers plus one probe tool that sends a progress notification
// before its result, which turns a 2026-07-28 response into an SSE stream.
vi.mock("./handlers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./handlers")>();
  return {
    ...actual,
    registerResources: (server: Parameters<typeof actual.registerResources>[0]) => {
      actual.registerResources(server);
      server.registerTool("progress_probe", { description: "Test only" }, async (ctx) => {
        await ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: "probe", progress: 1 } });
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { content: [{ type: "text", text: "probe done" }] };
      });
    },
  };
});

const MODERN_VERSION = "2026-07-28";
const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const CLIENT_INFO = { name: "unicon-protocol-test", version: "1.0.0" };

interface JsonRpcBody {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

/** Builds a POST to /api/mcp the way a Streamable HTTP client sends it. */
function mcpRequest(body: JsonRpcBody, headers: Record<string, string> = {}): Request {
  return new Request("https://unicon.sh/api/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

/** Builds a 2026-07-28 request: version and client info travel on every request. */
function modernRequest(method: string, version: string, params: Record<string, unknown> = {}): Request {
  return mcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
    { "MCP-Protocol-Version": version, "Mcp-Method": method }
  );
}

/** Reads a JSON-RPC response that may arrive as JSON or as a one-message SSE stream. */
async function readJsonRpc(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) return JSON.parse(text) as Record<string, unknown>;

  const dataLines = text.split("\n").filter((line) => line.startsWith("data: "));
  const last = dataLines[dataLines.length - 1];
  if (!last) throw new Error(`No data in SSE response: ${text}`);
  return JSON.parse(last.slice("data: ".length)) as Record<string, unknown>;
}

function toolNames(body: Record<string, unknown>): string[] {
  const result = body.result as { tools?: { name: string }[] } | undefined;
  return (result?.tools ?? []).map((tool) => tool.name);
}

describe("POST /api/mcp protocol versions", () => {
  beforeEach(() => {
    vi.mocked(validateApiToken).mockReset();
    vi.mocked(checkPublicRateLimit).mockResolvedValue({ success: true, limit: 60, remaining: 59, reset: 0 });
    vi.mocked(getTrustedClientIp).mockReturnValue("203.0.113.10");
  });

  it("should list tools when a 2026-07-28 client sends a stateless request", async () => {
    const response = await POST(modernRequest("tools/list", MODERN_VERSION));

    expect(response.status).toBe(200);
    const body = await readJsonRpc(response);
    expect(body.error).toBeUndefined();
    expect(toolNames(body)).toContain("search_icons");
  });

  it("should advertise 2026-07-28 when a client calls server/discover", async () => {
    const response = await POST(modernRequest("server/discover", MODERN_VERSION));

    expect(response.status).toBe(200);
    const body = await readJsonRpc(response);
    const result = body.result as { supportedVersions?: string[] } | undefined;
    expect(result?.supportedVersions).toContain(MODERN_VERSION);
  });

  it("should negotiate a supported version when a client initializes with 2026-07-28", async () => {
    const response = await POST(
      mcpRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: MODERN_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
      })
    );

    expect(response.status).toBe(200);
    const body = await readJsonRpc(response);
    const result = body.result as { protocolVersion?: string } | undefined;
    expect(LEGACY_VERSIONS).toContain(result?.protocolVersion);
  });

  it.each(LEGACY_VERSIONS)("should keep serving a legacy %s client through initialize", async (version) => {
    const init = await POST(
      mcpRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: version, capabilities: {}, clientInfo: CLIENT_INFO },
      })
    );
    expect(init.status).toBe(200);
    const initBody = await readJsonRpc(init);
    const initResult = initBody.result as {
      protocolVersion?: string;
      capabilities?: { tools?: { listChanged?: boolean }; resources?: { listChanged?: boolean } };
    };
    expect(initResult.protocolVersion).toBe(version);
    // A stateless server cannot send list-changed notifications, so it must not advertise them.
    expect(initResult.capabilities?.tools?.listChanged).toBe(false);
    expect(initResult.capabilities?.resources?.listChanged).toBe(false);

    // 2024-11-05 and 2025-03-26 predate the MCP-Protocol-Version header.
    const versionHeader: Record<string, string> =
      version >= "2025-06-18" ? { "MCP-Protocol-Version": version } : {};
    const list = await POST(mcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, versionHeader));

    expect(list.status).toBe(200);
    // Legacy clients keep getting plain JSON bodies, not SSE streams.
    expect(list.headers.get("content-type")).toContain("application/json");
    expect(toolNames(await readJsonRpc(list))).toContain("search_icons");
  });

  it("should run a tool when a 2026-07-28 client calls it", async () => {
    const request = modernRequest("tools/call", MODERN_VERSION, { name: "search_icons", arguments: { query: "arrow" } });
    request.headers.set("Mcp-Name", "search_icons");

    const response = await POST(request);

    expect(response.status).toBe(200);
    const body = await readJsonRpc(response);
    const result = body.result as { isError?: boolean; structuredContent?: { query?: string } } | undefined;
    expect(result?.isError).not.toBe(true);
    expect(result?.structuredContent?.query).toBe("arrow");
  });

  it("should deliver the final result when a 2026-07-28 tool streams a notification first", async () => {
    const request = modernRequest("tools/call", MODERN_VERSION, { name: "progress_probe", arguments: {} });
    request.headers.set("Mcp-Name", "progress_probe");
    const body = JSON.parse(await request.clone().text()) as { params: { _meta: Record<string, unknown> } };
    body.params._meta.progressToken = "probe";

    const response = await POST(new Request(request, { body: JSON.stringify(body) }));

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("notifications/progress");
    expect(text).toContain("probe done");
  });

  it("should list bundle tools when a 2026-07-28 client sends a valid API token", async () => {
    vi.mocked(validateApiToken).mockResolvedValue({ valid: true, userId: "user_1", scope: "bundles:read" });
    const request = modernRequest("tools/list", MODERN_VERSION);
    request.headers.set("Authorization", "Bearer uni_test_token");

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(toolNames(await readJsonRpc(response))).toContain("list_my_bundles");
  });

  it("should hide bundle tools when a 2026-07-28 client sends an API token that does not validate", async () => {
    vi.mocked(validateApiToken).mockResolvedValue({ valid: false });
    const request = modernRequest("tools/list", MODERN_VERSION);
    request.headers.set("Authorization", "Bearer uni_revoked_token");

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(toolNames(await readJsonRpc(response))).not.toContain("list_my_bundles");
  });

  it("should hide bundle tools when a 2026-07-28 client sends no API token", async () => {
    const response = await POST(modernRequest("tools/list", MODERN_VERSION));

    expect(toolNames(await readJsonRpc(response))).not.toContain("list_my_bundles");
  });

  it("should list bundle tools when a legacy client sends a valid API token", async () => {
    vi.mocked(validateApiToken).mockResolvedValue({ valid: true, userId: "user_1", scope: "bundles:read" });
    const auth = { Authorization: "Bearer uni_test_token", "MCP-Protocol-Version": "2025-11-25" };

    const response = await POST(mcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, auth));

    expect(response.status).toBe(200);
    expect(toolNames(await readJsonRpc(response))).toContain("list_my_bundles");
  });

  it("should answer 400 with a parse error when the body is not JSON", async () => {
    const response = await POST(
      new Request("https://unicon.sh/api/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: "{not json",
      })
    );

    expect(response.status).toBe(400);
    expect((await readJsonRpc(response)).error).toMatchObject({ code: -32700 });
  });

  it("should answer with UnsupportedProtocolVersionError when a client asks for an unknown version", async () => {
    const response = await POST(modernRequest("tools/list", "2099-01-01"));

    expect(response.status).toBe(400);
    const body = await readJsonRpc(response);
    const error = body.error as { code?: number; data?: { supported?: string[]; requested?: string } };
    expect(error.code).toBe(-32022);
    expect(error.data?.requested).toBe("2099-01-01");
    expect(error.data?.supported).toContain(MODERN_VERSION);
  });
});
