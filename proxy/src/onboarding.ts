import { z } from "zod";
import { Env } from "./env";

const STEP = z.enum(["install", "open_live", "control_surface", "connected", "account", "plan", "done"]);
const EVENT = z.enum([
  "setup_opened",
  "step_changed",
  "install_ok",
  "install_failed",
  "open_live_failed",
  "setup_finished",
  "listen_primed",
  "listen_on",
  "listen_permission_needed",
  "listen_settings_opened",
  "listen_heard",
]);
const ERROR_KIND = z.enum([
  "library_not_found",
  "permission_denied",
  "port_in_use",
  "live_not_found",
  "other",
]);

export const onboardingEventSchema = z.object({
  install_id: z.uuid(),
  event: EVENT,
  from_step: STEP.optional(),
  to_step: STEP.optional(),
  elapsed_ms: z.number().int().min(0).max(86_400_000).optional(),
  error_kind: ERROR_KIND.optional(),
  app_version: z.string().max(32).optional(),
  os_version: z.string().max(32).optional(),
});

export async function recordOnboardingEvent(
  env: Env,
  input: unknown,
  now = Date.now(),
): Promise<void> {
  const data = onboardingEventSchema.parse(input);
  await env.DB.prepare(
    `INSERT INTO onboarding_events
      (install_id, event, from_step, to_step, elapsed_ms, error_kind, app_version, os_version, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      data.install_id,
      data.event,
      data.from_step ?? null,
      data.to_step ?? null,
      data.elapsed_ms ?? null,
      data.error_kind ?? null,
      data.app_version ?? null,
      data.os_version ?? null,
      now,
    )
    .run();
}

interface EventRow {
  install_id: string;
  event: string;
  to_step: string | null;
  error_kind: string | null;
  app_version: string | null;
  os_version: string | null;
  created_at: number;
}

export async function onboardingSummary(env: Env, since: number) {
  // Compute aggregates directly in SQL so large event windows never truncate
  // counts, then fetch only the 25 most recently active install timelines.
  const [installCount, eventCounts, stepCounts, recentIds] = await Promise.all([
    env.DB.prepare(
      "SELECT COUNT(DISTINCT install_id) AS n FROM onboarding_events WHERE created_at >= ?",
    )
      .bind(since)
      .first<{ n: number }>(),
    env.DB.prepare(
      "SELECT event, COUNT(DISTINCT install_id) AS n FROM onboarding_events WHERE created_at >= ? GROUP BY event",
    )
      .bind(since)
      .all<{ event: string; n: number }>(),
    env.DB.prepare(
      "SELECT to_step, COUNT(DISTINCT install_id) AS n FROM onboarding_events WHERE created_at >= ? AND to_step IS NOT NULL GROUP BY to_step",
    )
      .bind(since)
      .all<{ to_step: string; n: number }>(),
    env.DB.prepare(
      "SELECT install_id FROM onboarding_events WHERE created_at >= ? GROUP BY install_id ORDER BY MAX(created_at) DESC LIMIT 25",
    )
      .bind(since)
      .all<{ install_id: string }>(),
  ]);

  const ids = recentIds.results.map((r) => r.install_id);
  const perInstall = new Map<
    string,
    {
      install_id: string;
      app_version: string | null;
      os_version: string | null;
      last_at: number;
      steps: string[];
      events: string[];
      errors: string[];
    }
  >();

  if (ids.length > 0) {
    const placeholders = ids.map(() => "?").join(", ");
    const { results } = await env.DB.prepare(
      `SELECT install_id, event, to_step, error_kind, app_version, os_version, created_at
       FROM onboarding_events
       WHERE created_at >= ? AND install_id IN (${placeholders})
       ORDER BY created_at ASC`,
    )
      .bind(since, ...ids)
      .all<EventRow>();

    for (const row of results) {
      let timeline = perInstall.get(row.install_id);
      if (!timeline) {
        timeline = {
          install_id: row.install_id,
          app_version: row.app_version,
          os_version: row.os_version,
          last_at: row.created_at,
          steps: [],
          events: [],
          errors: [],
        };
        perInstall.set(row.install_id, timeline);
      }
      if (row.app_version) timeline.app_version = row.app_version;
      if (row.os_version) timeline.os_version = row.os_version;
      timeline.last_at = row.created_at;
      timeline.events.push(row.event);
      if (row.to_step && timeline.steps[timeline.steps.length - 1] !== row.to_step) {
        timeline.steps.push(row.to_step);
      }
      if (row.error_kind) timeline.errors.push(row.error_kind);
    }
  }

  return {
    installs: installCount?.n ?? 0,
    by_event: Object.fromEntries(eventCounts.results.map((r) => [r.event, r.n])),
    reached_steps: Object.fromEntries(stepCounts.results.map((r) => [r.to_step, r.n])),
    recent: ids
      .map((id) => perInstall.get(id))
      .filter((t): t is NonNullable<typeof t> => t !== undefined),
  };
}
