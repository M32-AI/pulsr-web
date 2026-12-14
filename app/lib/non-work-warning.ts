/**
 * Full-day "tracked but not working" warning for the admin dashboard (PRODUCT-18162).
 *
 * The backend already raises rolling 10–30 minute non-work alerts. This covers the
 * whole-day case those miss: a VA tracks a full 8-hour day but the AI-scored
 * activity for that day says it was mostly non-work. It is computed from the
 * same daily metrics the Daily Overview already shows, so there is no extra call.
 */

/** A full working day. */
export const NON_WORK_WARNING_MIN_TRACKED_SECONDS = 8 * 60 * 60;

/**
 * Same cut-off the backend uses for its "likely off track" alert and the
 * dashboard uses for a "critical" hour slot: below 40 reads as non-work.
 */
export const NON_WORK_WARNING_MAX_AVG_SCORE = 40;

/**
 * Too few captures can't support a full-day verdict (the backend's "likely off
 * track" alert also needs ≥3 scored checks). Note: the daily endpoint's
 * screenshotCount counts every capture, including ones still awaiting analysis,
 * while avgProductivityScore averages analyzed ones only. Analysis lags capture
 * by minutes, so after an 8h day nearly all captures are scored.
 */
export const NON_WORK_WARNING_MIN_CAPTURES = 3;

export interface NonWorkWarningInput {
  totalWorkSeconds: number;
  avgProductivityScore: number | null;
  screenshotCount: number;
}

export interface NonWorkWarning {
  trackedSeconds: number;
  avgProductivityScore: number;
}

export function getNonWorkHoursWarning(
  metrics: NonWorkWarningInput | null | undefined
): NonWorkWarning | null {
  if (!metrics) return null;
  const { totalWorkSeconds, avgProductivityScore, screenshotCount } = metrics;
  if (totalWorkSeconds < NON_WORK_WARNING_MIN_TRACKED_SECONDS) return null;
  // No analyzed activity means no evidence either way — never warn on missing data.
  if (avgProductivityScore == null) return null;
  if (screenshotCount < NON_WORK_WARNING_MIN_CAPTURES) return null;
  if (avgProductivityScore >= NON_WORK_WARNING_MAX_AVG_SCORE) return null;
  return { trackedSeconds: totalWorkSeconds, avgProductivityScore };
}

/**
 * Banner copy. Supervisors see this dashboard and must never be shown
 * screenshots or told a signal comes from them (see lib/permissions.ts), so the
 * wording stays on the observation. The score is shown exactly as the
 * PRODUCTIVITY column next to it shows it.
 */
export function nonWorkWarningCopy(
  warning: NonWorkWarning,
  trackedLabel: string
): { headline: string; detail: string } {
  return {
    headline: `${trackedLabel} tracked, but activity was mostly non-work.`,
    detail:
      `Average productivity score for the day is ${warning.avgProductivityScore}% ` +
      `(below ${NON_WORK_WARNING_MAX_AVG_SCORE}%). Review this VA's activity for the day.`,
  };
}
