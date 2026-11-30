import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RateLimitResult } from "@/lib/rate-limit";

const originalKvRestApiUrl = process.env.KV_REST_API_URL;
const originalKvRestApiToken = process.env.KV_REST_API_TOKEN;

describe("rate-limit helpers", () => {
  beforeEach(() => {
    vi.resetModules();
    delete process.env.KV_REST_API_URL;
    delete process.env.KV_REST_API_TOKEN;
  });

  afterEach(() => {
    if (typeof originalKvRestApiUrl === "string") {
      process.env.KV_REST_API_URL = originalKvRestApiUrl;
    } else {
      delete process.env.KV_REST_API_URL;
    }

    if (typeof originalKvRestApiToken === "string") {
      process.env.KV_REST_API_TOKEN = originalKvRestApiToken;
    } else {
      delete process.env.KV_REST_API_TOKEN;
    }

    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /**
   * Point the module at a fake Upstash endpoint and answer every REST call.
   * `evalshaResult` is what the sliding-window script returns: [remaining, limit].
   */
  function stubUpstash(evalshaResult: [number, number]): unknown[][] {
    // Fake only Date so the window in the Redis keys is deterministic. Real timers
    // keep the SDK's async requests and vi.waitFor polling working.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-02-18T12:00:30.000Z"));
    process.env.KV_REST_API_URL = "https://example-kv.upstash.io";
    process.env.KV_REST_API_TOKEN = "test-token";

    const commands: unknown[][] = [];
    const respond = (command: unknown[]) =>
      command[0] === "evalsha" ? { result: evalshaResult } : { result: 1 };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const body: unknown = JSON.parse(String(init?.body));
        const isPipeline = String(url).endsWith("/pipeline");
        const batch = isPipeline ? (body as unknown[][]) : [body as unknown[]];
        commands.push(...batch);
        const payload = isPipeline ? batch.map(respond) : respond(body as unknown[]);
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      })
    );

    return commands;
  }

  it("should keep raw IPv6 identifiers in Redis keys and analytics when Upstash is configured", async () => {
    const commands = stubUpstash([59, 60]);

    const { checkPublicRateLimit } = await import("@/lib/rate-limit");
    const result = await checkPublicRateLimit("2001:db8::1");

    const currentWindow = Math.floor(Date.now() / 60_000);
    expect(result).toMatchObject({ success: true, limit: 60, remaining: 59, policy: "upstash" });
    expect(commands).toContainEqual(
      expect.arrayContaining([
        "evalsha",
        `ratelimit:public:2001:db8::1:${currentWindow}`,
        `ratelimit:public:2001:db8::1:${currentWindow - 1}`,
      ])
    );
    await vi.waitFor(() => {
      const analyticsWrite = commands.find((command) => command[0] === "zincrby");
      expect(analyticsWrite).toEqual([
        "zincrby",
        expect.stringMatching(/^ratelimit:public:events:\d+$/),
        1,
        expect.any(String),
      ]);
      expect(JSON.parse(String(analyticsWrite?.[3]))).toMatchObject({
        identifier: "2001:db8::1",
        success: true,
      });
    });
  });

  it("should block with Upstash policy when the sliding window is exhausted", async () => {
    stubUpstash([-1, 60]);

    const { checkPublicRateLimit, getRateLimitHeaders } = await import("@/lib/rate-limit");
    const result = await checkPublicRateLimit("2001:db8::1");

    expect(result).toMatchObject({
      success: false,
      limit: 60,
      remaining: 0,
      policy: "upstash",
      status: "normal",
    });
    const headers = getRateLimitHeaders(result);
    expect(headers["X-RateLimit-Remaining"]).toBe("0");
    expect(headers["Retry-After"]).toBe("30");
  });

  it("returns all rate-limit headers with policy/status metadata", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-18T12:00:00.000Z"));

    const { getRateLimitHeaders } = await import("@/lib/rate-limit");

    const result: RateLimitResult = {
      success: false,
      limit: 60,
      remaining: 0,
      reset: Date.now() + 60_000,
      policy: "fail-closed",
      status: "degraded",
    };

    const headers = getRateLimitHeaders(result);

    expect(headers["X-RateLimit-Limit"]).toBe("60");
    expect(headers["X-RateLimit-Remaining"]).toBe("0");
    expect(headers["X-RateLimit-Policy"]).toBe("fail-closed");
    expect(headers["X-RateLimit-Status"]).toBe("degraded");
    expect(headers["Retry-After"]).toBe("60");
  });

  it("defaults policy/status headers for normal Upstash responses", async () => {
    const { getRateLimitHeaders } = await import("@/lib/rate-limit");

    const result: RateLimitResult = {
      success: true,
      limit: 100,
      remaining: 95,
      reset: 1700000000,
    };

    const headers = getRateLimitHeaders(result);

    expect(headers["X-RateLimit-Policy"]).toBe("upstash");
    expect(headers["X-RateLimit-Status"]).toBe("normal");
  });

  it("fails closed for public and authenticated limit checks when KV is unavailable", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const {
      checkPublicRateLimit,
      checkRateLimit,
      checkDeviceCodeRateLimit,
      checkDeviceTokenRateLimit,
    } = await import("@/lib/rate-limit");

    await expect(checkPublicRateLimit("203.0.113.10")).resolves.toMatchObject({
      success: false,
      limit: 60,
      remaining: 0,
      policy: "fail-closed",
      status: "degraded",
    });

    await expect(checkRateLimit("user_free")).resolves.toMatchObject({
      success: false,
      limit: 100,
      remaining: 0,
      policy: "fail-closed",
      status: "degraded",
    });

    await expect(checkDeviceCodeRateLimit("203.0.113.11")).resolves.toMatchObject({
      success: false,
      limit: 10,
      remaining: 0,
      policy: "fail-closed",
      status: "degraded",
    });

    await expect(checkDeviceTokenRateLimit("203.0.113.12")).resolves.toMatchObject({
      success: false,
      limit: 30,
      remaining: 0,
      policy: "fail-closed",
      status: "degraded",
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});
