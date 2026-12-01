// Run with `bun test` (no test runner is installed; bun runs node:test files natively).
import { test } from "node:test";
import assert from "node:assert/strict";
import { getNonWorkHoursWarning, nonWorkWarningCopy } from "./non-work-warning";

const EIGHT_HOURS = 8 * 60 * 60;

test("warns when a full 8h day is tracked with a non-work average score", () => {
  assert.deepEqual(
    getNonWorkHoursWarning({ totalWorkSeconds: EIGHT_HOURS + 600, avgProductivityScore: 27.6, screenshotCount: 40 }),
    { trackedSeconds: EIGHT_HOURS + 600, avgProductivityScore: 27.6 }
  );
});

test("warns at exactly 8h tracked", () => {
  assert.notEqual(
    getNonWorkHoursWarning({ totalWorkSeconds: EIGHT_HOURS, avgProductivityScore: 10, screenshotCount: 30 }),
    null
  );
});

test("no warning under 8h, however low the score", () => {
  assert.equal(
    getNonWorkHoursWarning({ totalWorkSeconds: EIGHT_HOURS - 1, avgProductivityScore: 5, screenshotCount: 30 }),
    null
  );
});

test("no warning when the day's activity reads as work (score at or above 40)", () => {
  assert.equal(
    getNonWorkHoursWarning({ totalWorkSeconds: EIGHT_HOURS * 1.2, avgProductivityScore: 40, screenshotCount: 30 }),
    null
  );
  assert.equal(
    getNonWorkHoursWarning({ totalWorkSeconds: EIGHT_HOURS * 1.2, avgProductivityScore: 85, screenshotCount: 30 }),
    null
  );
});

test("no warning without analyzed activity or with too few captures", () => {
  assert.equal(
    getNonWorkHoursWarning({ totalWorkSeconds: EIGHT_HOURS, avgProductivityScore: null, screenshotCount: 30 }),
    null
  );
  assert.equal(
    getNonWorkHoursWarning({ totalWorkSeconds: EIGHT_HOURS, avgProductivityScore: 10, screenshotCount: 2 }),
    null
  );
});

test("warns at exactly the minimum of 3 captures", () => {
  assert.notEqual(
    getNonWorkHoursWarning({ totalWorkSeconds: EIGHT_HOURS, avgProductivityScore: 10, screenshotCount: 3 }),
    null
  );
});

test("copy states hours, score and threshold, and never mentions screenshots or captures", () => {
  const { headline, detail } = nonWorkWarningCopy(
    { trackedSeconds: EIGHT_HOURS + 600, avgProductivityScore: 27.6 },
    "8h 10m"
  );
  assert.equal(headline, "8h 10m tracked, but activity was mostly non-work.");
  assert.match(detail, /27\.6%/);
  assert.match(detail, /below 40%/);
  assert.doesNotMatch(`${headline} ${detail}`, /screenshot|capture|image/i);
});

test("no warning while metrics are not loaded", () => {
  assert.equal(getNonWorkHoursWarning(null), null);
  assert.equal(getNonWorkHoursWarning(undefined), null);
});
