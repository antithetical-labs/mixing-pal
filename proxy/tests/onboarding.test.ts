import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";
import { maintain } from "../src/maintenance";
import { DAY } from "../src/env";

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const req = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`https://api.mixingpal.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("onboarding funnel telemetry", () => {
  it("records anonymous pre-sign-in setup events, rejects bad payloads, and reports timelines in stats", async () => {
    const installId = crypto.randomUUID();

    const ok1 = await worker.fetch(
      req("/v1/telemetry/onboarding", {
        install_id: installId,
        event: "setup_opened",
        to_step: "install",
        app_version: "0.2.17",
        os_version: "macOS 15.3",
      }),
      env,
      ctx,
    );
    expect(ok1.status).toBe(200);

    const ok2 = await worker.fetch(
      req("/v1/telemetry/onboarding", {
        install_id: installId,
        event: "install_failed",
        error_kind: "library_not_found",
      }),
      env,
      ctx,
    );
    expect(ok2.status).toBe(200);

    const ok3 = await worker.fetch(
      req("/v1/telemetry/onboarding", {
        install_id: installId,
        event: "step_changed",
        from_step: "install",
        to_step: "connected",
        elapsed_ms: 14_200,
      }),
      env,
      ctx,
    );
    expect(ok3.status).toBe(200);

    // Reject unknown event names or raw paths stuffed into error_kind.
    const bad = await worker.fetch(
      req("/v1/telemetry/onboarding", {
        install_id: installId,
        event: "install_failed",
        error_kind: "/Users/alice/Music/Secret Track.als",
      }),
      env,
      ctx,
    );
    expect(bad.status).toBe(400);

    // Operator stats exposes the funnel summary and recent timeline.
    const statsRes = await worker.fetch(
      req("/operator", { action: "stats", days: 7 }, { Authorization: `Bearer ${env.ADMIN_TOKEN}` }),
      env,
      ctx,
    );
    expect(statsRes.status).toBe(200);
    const stats = (await statsRes.json()) as {
      onboarding: {
        installs: number;
        by_event: Record<string, number>;
        reached_steps: Record<string, number>;
        recent: Array<{ install_id: string; steps: string[]; errors: string[]; os_version: string | null }>;
      };
    };
    expect(stats.onboarding.installs).toBeGreaterThanOrEqual(1);
    expect(stats.onboarding.by_event.setup_opened).toBeGreaterThanOrEqual(1);
    expect(stats.onboarding.reached_steps.connected).toBeGreaterThanOrEqual(1);
    const mine = stats.onboarding.recent.find((r) => r.install_id === installId);
    expect(mine).toBeDefined();
    expect(mine?.steps).toEqual(["install", "connected"]);
    expect(mine?.errors).toEqual(["library_not_found"]);
    expect(mine?.os_version).toBe("macOS 15.3");
  });

  it("prunes onboarding events older than 90 days during maintenance", async () => {
    const oldId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO onboarding_events (install_id, event, created_at) VALUES (?, 'setup_opened', ?)`,
    )
      .bind(oldId, Date.now() - 95 * DAY)
      .run();

    await maintain(env);

    const remaining = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM onboarding_events WHERE install_id = ?",
    )
      .bind(oldId)
      .first<{ n: number }>();
    expect(remaining?.n).toBe(0);
  });

  it("ignores Authorization headers and keeps telemetry pseudonymous", async () => {
    const installId = crypto.randomUUID();
    const res = await worker.fetch(
      req(
        "/v1/telemetry/onboarding",
        { install_id: installId, event: "setup_finished", elapsed_ms: 42_000 },
        { Authorization: "Bearer invalid-or-real-token" },
      ),
      env,
      ctx,
    );
    expect(res.status).toBe(200);

    const statsRes = await worker.fetch(
      req("/operator", { action: "stats", days: 7 }, { Authorization: `Bearer ${env.ADMIN_TOKEN}` }),
      env,
      ctx,
    );
    const stats = (await statsRes.json()) as {
      onboarding: { recent: Array<Record<string, unknown>> };
    };
    const mine = stats.onboarding.recent.find((r) => r.install_id === installId);
    expect(mine).toBeDefined();
    expect(mine).not.toHaveProperty("member_id");
  });

  it("rate-limits telemetry per IP in its own bucket without exhausting general routes", async () => {
    const ip = "203.0.113.77";
    const installId = crypto.randomUUID();
    for (let i = 0; i < 60; i++) {
      const ok = await worker.fetch(
        req("/v1/telemetry/onboarding", { install_id: installId, event: "setup_opened" }, { "cf-connecting-ip": ip }),
        env,
        ctx,
      );
      expect(ok.status).toBe(200);
    }

    const limited = await worker.fetch(
      req("/v1/telemetry/onboarding", { install_id: installId, event: "setup_opened" }, { "cf-connecting-ip": ip }),
      env,
      ctx,
    );
    expect(limited.status).toBe(429);

    // Separate bucket: general IP-limited routes from the same IP are still open.
    const general = await worker.fetch(
      new Request("https://api.mixingpal.test/billing/done", {
        method: "GET",
        headers: { "cf-connecting-ip": ip },
      }),
      env,
      ctx,
    );
    expect(general.status).toBe(200);
  });
});
