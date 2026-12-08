/**
 * Pause switch for the weekly LLM citation audit (scripts/audit-auto.ts).
 *
 * While this is set, the audit script exits before any paid query, and the
 * health surfaces (/health, /api/health, the daily summary) say "측정 중단"
 * instead of treating the missing run as a failed cron. Earlier results and
 * the last attempt's heartbeat are left exactly as they were.
 *
 * To resume: set this to null and deploy.
 */
export type AuditPause = {
  /** KST date the pause took effect (YYYY-MM-DD). */
  since: string;
};

export const AUDIT_PAUSE: AuditPause | null = { since: "2026-12-08" };
