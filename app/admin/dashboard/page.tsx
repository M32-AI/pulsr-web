"use client";

import { useState, useEffect, useCallback, useMemo, useRef, Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useAuthStore } from "../../store/authStore";
import { convertShiftToLocalTime, TIMEZONE_MAP, localDateInShiftTZ } from "../../lib/utils";
import { timezoneToFlag, shiftStartToUTC, TZ_OFFSET_MINUTES } from "../../lib/timezone-flags";
import VAAnalyticsSection from "../../components/VAAnalyticsSection";
import AlertsPanel from "../../components/AlertsPanel";
import BreakAnalyticsPanel from "../../components/BreakAnalyticsPanel";
import VaReportsPanel from "../../components/VaReportsPanel";
import DesktopAlertsPrompt from "../../components/DesktopAlertsPrompt";
import {
  getLive,
  setMonitoring,
  getDailyAttendance,
  getAlerts,
  POACHING_ALERT_TYPES,
  type DailyAttendanceRow,
} from "../../lib/api";
import { useDarkMode } from "../../lib/useDarkMode";
import { canViewScreenshots } from "../../lib/permissions";
import { getNonWorkHoursWarning, nonWorkWarningCopy } from "@/app/lib/non-work-warning";

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8080";

// ── Types ──────────────────────────────────────────────────────────────────

type VAStatus = "active" | "suspended" | "idle";

interface VAMetadata {
  first_name?: string;
  last_name?: string;
  role?: string;
  shift_start_time?: string;
  shift_end_time?: string;
  shift_time_zone?: string;
  country?: string;
  job_description?: string;
  client?: string;
  break_time?: string;
}

interface VASnapshot {
 vaId: string;
  email: string;
  status: VAStatus;
  sessionType: 'work' | 'break';
  sessionId: string | null;
  startTime: string | null;
  elapsedSeconds: number | null;
  todayWorkSeconds: number | null;
  todayBreakSeconds: number | null;
  idleSeconds: number;
  lastSeenAt: string | null;
  monitoringEnabled?: boolean;
  metadata: VAMetadata | null;
  // Set client-side from /admin/reports/daily-attendance (PRODUCT-18698) —
  // true when the VA's shift has started today and they have no tracker
  // session at all. Not on the API response itself.
  isAbsentToday?: boolean;
  // Today's row from the same attendance report (PRODUCT-20332): the VA's
  // actual first start / last end and how they compare with the shift on
  // record. /live only knows about the session running right now, so the
  // roster learns the day's real bounds from this merge.
  attendance?: DailyAttendanceRow | null;
  // Set client-side from /api/alerts (PRODUCT-24383) — true when the VA has an
  // open poaching alert today. Serene asked for poaching to show up as at-risk
  // behaviour, and /live carries no alert data of its own.
  hasPoachingRisk?: boolean;
}

interface LiveResponse {
  generatedAt: string;
  totalVAs: number;
  activeCount: number;
  suspendedCount: number;
  idleCount: number;
  snapshot: VASnapshot[];
}

interface AdminScreenshot {
  id: string;
  sessionId: string;
  vaId: string;
  s3Key: string;
  s3Bucket: string;
  capturedAt: string;
  status: "pending" | "analyzed" | "failed";
  activeApplication: string | null;
  category: string | null;
  productivityScore: number | null;
  summary: string | null;
  presignedUrl: string | null;
}

interface AdminScreenshotsResponse {
  va_id: string;
  date?: string;
  offset: number;
  limit: number;
  hasNext: boolean;
  total: number;
  screenshots: AdminScreenshot[];
}

interface DailySummary {
  va_id: string;
  date: string;
  timezone: string;
  utcStart: string;
  utcEnd: string;
  total: number;
  startTimestamp: string | null;
  endTimestamp: string | null;
  avgProductivityScore: number | null;
}

interface HourSlot {
  startHour: number;
  startLabel: string;
  endLabel: string;
  startISO: string;
  endISO: string;
}

type SlotStatus = "idle" | "loading" | "loaded" | "error";

interface SlotData {
  status: SlotStatus;
  screenshots: AdminScreenshot[];
  avgProductivity: number | null;
  riskLevel: "low" | "moderate" | "critical" | "no-data";
  riskLabel: string;
  summaryText: string;
  error?: string;
}

interface JobDescription {
  id: string;
  vaId: string;
  title: string | null;
  description: string;
  personalizedPrompt: string | null;
  createdBy: string;
  isActive: boolean;
  deactivatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface WeeklyPerformanceMetrics {
  daysLate: number;
  onTime: number;
  early: number;
  avgDelayMinutes: number | null;
  totalHours: number;
  avgProductivityScore: number | null;
}

interface DailyPerformanceMetrics {
  totalWorkSeconds: number;
  totalWorkHours: number;
  completedWorkSeconds: number;
  liveWorkSeconds: number;
  completedBreakSeconds: number;
  avgProductivityScore: number | null;
  screenshotCount: number;
}

interface DailyLiveSession {
  sessionId: string;
  status: string;
  sessionType: string;
  startTime: string;
  currentDurationSeconds: number;
  idleSeconds: number;
}

interface DailyPunctuality {
  status: "on_time" | "late" | "early" | "no_session";
  delayMinutes: number | null;
  firstSessionStart: string | null;
  shiftStart: string | null;
}

interface DailyPerformanceResponse {
  vaId: string;
  date: string;
  metrics: DailyPerformanceMetrics;
  liveSession: DailyLiveSession | null;
  punctuality: DailyPunctuality;
  meta: { timezone: string; shiftAvailable: boolean; generatedAt: string };
}

interface AssignedClient {
  id: string;
  biz_id: string;
  business_name: string;
}

interface OpsDetails {
  user: Record<string, unknown>;
  // Top-level (not user.staff_id): the ops user's own Global View staff_id,
  // resolved server-side. 0/unmapped comes back as null. (PRODUCT-25072)
  staff_id?: string | number | null;
  // The VA's supervisor, resolved by id server-side. null when unmapped.
  // (PRODUCT-25073)
  supervisor?: { name: string; email: string | null } | null;
  assigned_clients: AssignedClient[];
}

// ── Helpers ────────────────────────────────────────────────────────────────

function displayName(email: string, metadata?: VAMetadata | null): string {
  if (metadata?.first_name || metadata?.last_name) {
    return [metadata.first_name, metadata.last_name].filter(Boolean).join(" ");
  }
  return email
    .split("@")[0]
    .replace(/[._-]/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function getInitials(name: string): string {
  return name
    .split(" ")
    .slice(0, 2)
    .map((w) => w[0] ?? "")
    .join("")
    .toUpperCase();
}

function getAvatarColor(name: string): string {
  const colors = [
    "bg-blue-500",
    "bg-purple-500",
    "bg-emerald-500",
    "bg-rose-500",
    "bg-cyan-600",
    "bg-indigo-500",
    "bg-teal-500",
    "bg-pink-500",
  ];
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }
  return colors[Math.abs(hash) % colors.length];
}

function formatSecondsToReadableTimeFormat(seconds: number | null): string {
  if (seconds === null || seconds === 0) return "--";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

function formatTimeHHMM(hour: number): string {
  const h = hour % 24;
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return `${h12}:00 ${ampm}`;
}

function parseShiftHour(timeStr: string | undefined): number {
  if (!timeStr) return 9;
  const [h] = timeStr.split(":").map(Number);
  return h;
}

function getStatusBadge(va: VASnapshot): { label: string; className: string } {
  const productivity = va.sessionType === 'work'
    ? (va.todayWorkSeconds ?? 0 - va.idleSeconds) / (va.todayWorkSeconds ?? 0)
    : (va.todayBreakSeconds ?? 0 - va.idleSeconds) / (va.todayBreakSeconds ?? 0)

  // Poaching outranks every other badge: it is the only "severe" signal here
  // and it needs looking at whether or not the VA is currently productive
  // (PRODUCT-24383). A poaching risk on a high-scoring VA is the dangerous case,
  // and productivity-based badges would hide exactly that one.
  if (va.hasPoachingRisk) {
    return { label: "Poaching Risk", className: "bg-red-700 text-white" };
  }

  // Shift started, zero tracker activity today, and not currently mid-session
  // (that combination can't coexist with isAbsentToday, but check status too
  // for safety against stale attendance-report data on a slower poll cycle).
  if (va.isAbsentToday && va.status !== "active") {
    return { label: "Absent", className: "bg-red-500 text-white" };
  }
  if (va.status === "idle") {
    return { label: "Offline", className: "bg-gray-100 text-gray-500" };
  }
  if (va.status === "suspended") {
    return {
      label: "Attention",
      className: "bg-amber-400 text-white",
    };
  }
  if (productivity < 0.4 && va.todayWorkSeconds && va.todayWorkSeconds > 1800) {
    return { label: "Intervention", className: "bg-red-500 text-white" };
  }
  if (productivity < 0.6 && va.todayWorkSeconds && va.todayWorkSeconds > 1800) {
    return { label: "At Risk", className: "bg-orange-500 text-white" };
  }
  return {
    label: "On Track",
    className: "bg-emerald-100 text-emerald-700 border border-emerald-200",
  };
}

function getRiskScore(va: VASnapshot): number {
  if (!va.todayWorkSeconds || va.todayWorkSeconds === 0) return 0;
  const activeRatio =
    (va.todayWorkSeconds - va.idleSeconds) / va.todayWorkSeconds;
  return Math.round(activeRatio * 10);
}

function getLocalHour(utcISO: string, timezone: string): number {
  // Delegate to evidenceLocalParts so both hour computations always agree AND a
  // GV abbreviation like PHT/PHST resolves through the fixed-offset table first.
  // Passing the raw abbreviation straight to Intl (as this did) throws for PHT,
  // so it silently fell back to the *viewer's* local hour → wrong hour blocks /
  // screenshot buckets for PH VAs (PRODUCT-26051).
  return evidenceLocalParts(utcISO, timezone).hour;
}

// VA-local date (YYYY-MM-DD) and hour of a UTC instant. Prefers the fixed
// offset table the shift helpers use — that matches how the backend
// interprets slot start/end ranges, which is what determines which hour
// block actually contains a screenshot. Falls back to Intl (IANA), then
// browser-local, mirroring getLocalHour.
function evidenceLocalParts(utcISO: string, tzAbbr: string): { date: string; hour: number } {
  const key = tzAbbr?.trim().toUpperCase() ?? "";
  const offset = TZ_OFFSET_MINUTES[key];
  if (offset !== undefined) {
    const shifted = new Date(new Date(utcISO).getTime() + offset * 60_000);
    return { date: shifted.toISOString().slice(0, 10), hour: shifted.getUTCHours() };
  }
  const zone = TIMEZONE_MAP[key] ?? tzAbbr;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hour12: false,
    }).formatToParts(new Date(utcISO));
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    return {
      date: `${get("year")}-${get("month")}-${get("day")}`,
      hour: parseInt(get("hour"), 10) % 24,
    };
  } catch {
    const d = new Date(utcISO);
    return {
      date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
      hour: d.getHours(),
    };
  }
}

function computeSlotRisk(
  slotScreenshots: AdminScreenshot[],
): Pick<SlotData, "avgProductivity" | "riskLevel" | "riskLabel" | "summaryText"> {
  const analyzedScreenshots = slotScreenshots.filter(
    (s) => s.productivityScore !== null,
  );
  const avgProductivity =
    analyzedScreenshots.length > 0
      ? Math.round(
          analyzedScreenshots.reduce(
            (sum, s) => sum + (s.productivityScore ?? 0),
            0,
          ) / analyzedScreenshots.length,
        )
      : null;

  if (slotScreenshots.length === 0) {
    return {
      avgProductivity: null,
      riskLevel: "no-data",
      riskLabel: "No Data",
      summaryText: "No activity recorded for this period.",
    };
  }
  if (avgProductivity === null) {
    return {
      avgProductivity: null,
      riskLevel: "no-data",
      riskLabel: "Pending Analysis",
      summaryText: `${slotScreenshots.length} activity capture(s) recorded, analysis pending.`,
    };
  }
  if (avgProductivity >= 70) {
    return {
      avgProductivity,
      riskLevel: "low",
      riskLabel: "No/Low Risk",
      summaryText:
        analyzedScreenshots[0]?.summary ??
        "The virtual talent did their job as expected; there was no risk identified.",
    };
  }
  if (avgProductivity >= 40) {
    return {
      avgProductivity,
      riskLevel: "moderate",
      riskLabel: "Moderate Risk",
      summaryText:
        analyzedScreenshots[0]?.summary ??
        "Some periods of reduced productivity detected.",
    };
  }
  const lowScoreCount = analyzedScreenshots.filter(
    (s) => (s.productivityScore ?? 0) < 40,
  ).length;
  return {
    avgProductivity,
    riskLevel: "critical",
    riskLabel: "CRITICAL Risk Detected",
    summaryText:
      analyzedScreenshots[0]?.summary ??
      `High period of inactivity detected. ${lowScoreCount} low-productivity capture(s) found.`,
  };
}

function computeHourSlots(
  startTimestamp: string | null,
  endTimestamp: string | null,
  date: string,
  shiftStartHour: number,
  shiftEndHour: number,
  timezone: string,
): HourSlot[] {
  let fromHour: number;
  let toHour: number;

  if (startTimestamp && endTimestamp) {
    fromHour = getLocalHour(startTimestamp, timezone);
    toHour = getLocalHour(endTimestamp, timezone);
  } else {
    fromHour = shiftStartHour;
    toHour = Math.min(shiftEndHour, new Date().getHours());
  }

  if (fromHour > toHour && !startTimestamp) return [];

  const slots: HourSlot[] = [];
  const endInclusive = startTimestamp ? toHour : toHour - 1;

  for (let h = fromHour; h <= endInclusive; h += 1) {
    const hour = h % 24;
    const paddedHour = hour.toString().padStart(2, "0");
    const nextH = h + 1;
    const nextHour = (nextH % 24).toString().padStart(2, "0");
    const endDateStr =
      nextH >= 24
        ? (() => {
            // Parse, advance, and format all in UTC. Doing setDate() on a
            // locally-parsed date and then toISOString() rolls the day BACK for
            // viewers east of UTC, so the 11 PM slot's end lands on the same day
            // as its start → backend 400 "start must be before end"
            // (PRODUCT-25743).
            const d = new Date(`${date}T00:00:00Z`);
            d.setUTCDate(d.getUTCDate() + 1);
            return d.toISOString().split("T")[0];
          })()
        : date;

    slots.push({
      startHour: hour,
      startLabel: formatTimeHHMM(hour),
      endLabel: formatTimeHHMM(nextH),
      startISO: `${date}T${paddedHour}:00:00`,
      endISO: `${endDateStr}T${nextHour}:00:00`,
    });
  }

  return slots;
}

function scoreBarColor(score: number | null): string {
  if (score === null) return "bg-gray-300";
  if (score >= 80) return "bg-emerald-500";
  if (score >= 50) return "bg-amber-400";
  return "bg-red-400";
}

function formatISOTime(isoStr: string | null | undefined): string {
  if (!isoStr) return "--";
  return new Date(isoStr).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

// Gate for "Absent" (PRODUCT-18698): the attendance report judges a whole
// calendar date and doesn't know what time it is right now, so a VA whose
// shift hasn't started yet would otherwise show absent from midnight.
//
// shiftStartToUTC silently treats an unrecognized tz abbreviation as UTC+0,
// which would compute a wrong (but plausible-looking) start time — verified
// against real GV data that this happens (PRODUCT-18698: "CDMX" was missing
// from TZ_OFFSET_MINUTES until this ticket). Fail closed instead: an
// unmapped zone never flags absent rather than risking a wrong flag on a
// real person.
function shiftHasStarted(va: VASnapshot): boolean {
  if (!va.metadata?.shift_start_time) return false;
  const tzAbbr = va.metadata.shift_time_zone?.trim().toUpperCase() ?? "";
  if (!(tzAbbr in TZ_OFFSET_MINUTES)) return false;
  return shiftStartToUTC(va.metadata.shift_start_time, tzAbbr).getTime() <= Date.now();
}


/**
 * A timestamp as the viewer's local wall clock, in the same 24h format
 * `convertShiftToLocalTime` renders scheduled times in — the actual and the
 * scheduled time sit next to each other, so they must be in one zone and one
 * format or the comparison reads as wrong (PRODUCT-20332).
 */
function formatLocalClock(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function isNeedsAttention(badge: { label: string }): boolean {
  return ["Poaching Risk", "Intervention", "At Risk", "Attention", "Absent"].includes(badge.label);
}

const STATUS_ORDER: Record<VAStatus, number> = {
  active: 0,
  suspended: 1,
  idle: 2,
};

const REFRESH_INTERVAL = 30_000;

/**
 * How long a poaching alert keeps the VA badged on the roster (PRODUCT-24383).
 * Reading the alert clears the badge, so this is only the ceiling for one that
 * nobody has opened yet.
 */
const POACHING_BADGE_WINDOW_MS = 24 * 60 * 60 * 1000;
const DAY_ABBR = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

// ── Slot fetch limiter (PRODUCT-24410) ──────────────────────────────────────
// The activity log fired every hour block's fetch simultaneously — 11+
// parallel request chains per VA click on top of the panel's other calls.
// Bursts that outrun the backend's shared DB connection headroom get rejected
// at the pooler in one instant (verified against prod: 8 of 17 parallel
// requests 500'd in one trial, every one of them 200s when re-hit alone), and
// a failed block stayed red forever because nothing ever retried it. Cap the
// fan-out; transient failures are retried once in fetchSlotData below.
const SLOT_FETCH_CONCURRENCY = 4;
let activeSlotFetches = 0;
const slotFetchWaiters: (() => void)[] = [];
async function acquireSlotFetchToken(): Promise<void> {
  if (activeSlotFetches < SLOT_FETCH_CONCURRENCY) {
    activeSlotFetches++;
    return;
  }
  await new Promise<void>((resolve) => slotFetchWaiters.push(resolve));
  activeSlotFetches++;
}
function releaseSlotFetchToken(): void {
  activeSlotFetches--;
  slotFetchWaiters.shift()?.();
}

// ── Week Date Picker ────────────────────────────────────────────────────────

function getWeekDays(dateStr: string): string[] {
  const date = new Date(`${dateStr}T12:00:00`);
  const day = date.getDay();
  const diffToMonday = day === 0 ? -6 : 1 - day;
  const monday = new Date(date);
  monday.setDate(date.getDate() + diffToMonday);
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    return d.toISOString().split("T")[0];
  });
}

function WeekDatePicker({
  selectedDate,
  onChange,
}: {
  selectedDate: string;
  onChange: (date: string) => void;
}) {
  const todayStr = new Date().toISOString().split("T")[0];
  const weekDays = getWeekDays(selectedDate);

  function shiftWeek(dir: -1 | 1) {
    const newMonday = new Date(`${weekDays[0]}T12:00:00`);
    newMonday.setDate(newMonday.getDate() + dir * 7);
    const newStr = newMonday.toISOString().split("T")[0];
    if (dir === 1 && newStr > todayStr) return;
    onChange(newStr);
  }

  const monthLabel = new Date(`${selectedDate}T12:00:00`).toLocaleDateString(
    "en-US",
    { month: "short", day: "numeric", year: "numeric" },
  );

  return (
    <div className="flex items-center justify-between px-6 py-3 border-b border-gray-100 bg-white">
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => shiftWeek(-1)}
          className="w-6 h-6 flex items-center justify-center rounded text-gray-400 hover:bg-gray-100 transition-colors"
          aria-label="Previous week"
        >
          <svg
            className="w-3.5 h-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
          >
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <div className="flex items-center">
          {weekDays.map((day, i) => {
            const d = new Date(`${day}T12:00:00`);
            const dayNum = d.getDate();
            const isSelected = day === selectedDate;
            const isToday = day === todayStr;
            const isFuture = day > todayStr;
            return (
              <button
                key={day}
                type="button"
                onClick={() => !isFuture && onChange(day)}
                disabled={isFuture}
                className={`flex flex-col items-center gap-0.5 w-11 py-1.5 rounded-xl transition-colors ${
                  isSelected
                    ? "bg-blue-600"
                    : isFuture
                      ? "opacity-30 cursor-not-allowed"
                      : "hover:bg-gray-100 cursor-pointer"
                }`}
              >
                <span
                  className={`text-[10px] font-medium ${isSelected ? "text-blue-200" : "text-gray-400"}`}
                >
                  {DAY_ABBR[i]}
                </span>
                <span
                  className={`text-sm font-semibold ${isSelected ? "text-white" : "text-gray-800"}`}
                >
                  {dayNum}
                </span>
                <span
                  className={`w-1 h-1 rounded-full ${
                    isToday
                      ? isSelected
                        ? "bg-blue-300"
                        : "bg-blue-500"
                      : "bg-transparent"
                  }`}
                />
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={() => shiftWeek(1)}
          disabled={weekDays[6] >= todayStr}
          className="w-6 h-6 flex items-center justify-center rounded text-gray-400 hover:bg-gray-100 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
          aria-label="Next week"
        >
          <svg
            className="w-3.5 h-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
          >
            <path d="M9 18l6-6-6-6" />
          </svg>
        </button>
      </div>
      <span className="text-xs font-medium text-gray-500">{monthLabel}</span>
    </div>
  );
}

// ── Performance Overview ────────────────────────────────────────────────────

function PerformanceOverview({
  weeklyMetrics,
  loading,
}: {
  weeklyMetrics: WeeklyPerformanceMetrics | null;
  loading: boolean;
}) {
  const [expanded, setExpanded] = useState(true);

  const fmt = (n: number | null, suffix = "") =>
    n !== null ? `${n}${suffix}` : null;

  const metrics: Array<{
    value: string | null;
    label: string;
    valueClass: string;
  }> = [
    { value: fmt(weeklyMetrics?.daysLate ?? null), label: "DAYS LATE", valueClass: "text-red-500" },
    { value: fmt(weeklyMetrics?.onTime ?? null), label: "ON TIME", valueClass: "text-emerald-500" },
    { value: fmt(weeklyMetrics?.early ?? null), label: "EARLY", valueClass: "text-gray-800" },
    {
      value: weeklyMetrics?.avgDelayMinutes != null ? `${weeklyMetrics.avgDelayMinutes}m` : null,
      label: "AVG DELAY",
      valueClass: "text-gray-800",
    },
    {
      value: weeklyMetrics?.totalHours != null ? `${weeklyMetrics.totalHours}h` : null,
      label: "TOTAL HOURS",
      valueClass: "text-gray-800",
    },
    {
      value: weeklyMetrics?.avgProductivityScore != null ? `${weeklyMetrics.avgProductivityScore}%` : null,
      label: "PRODUCTIVITY",
      valueClass: "text-blue-600",
    },
  ];

  return (
    <div className="mx-6 my-4 border border-gray-200 rounded-xl overflow-hidden bg-white">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between px-5 py-3 hover:bg-gray-50 transition-colors"
      >
        <div className="flex items-center gap-2">
          <svg
            className="w-4 h-4 text-gray-500"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
            <polyline points="16 7 22 7 22 13" />
          </svg>
          <span className="text-sm font-semibold text-gray-800">
            Performance Overview
          </span>
        </div>
        <svg
          className={`w-4 h-4 text-gray-400 transition-transform ${expanded ? "" : "rotate-180"}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        >
          <path d="M18 15l-6-6-6 6" />
        </svg>
      </button>
      {expanded && (
        <div className="grid grid-cols-6 border-t border-gray-100">
          {metrics.map((m, i) => (
            <div
              key={m.label}
              className={`flex flex-col items-center justify-center py-5 px-2 ${i > 0 ? "border-l border-gray-100" : ""}`}
            >
              {loading ? (
                <div className="h-7 w-10 bg-gray-100 rounded animate-pulse mb-1" />
              ) : (
                <span className={`text-2xl font-bold ${m.value ? m.valueClass : "text-gray-300"}`}>
                  {m.value ?? "--"}
                </span>
              )}
              <span className="text-[10px] text-gray-400 uppercase font-medium mt-1 text-center leading-tight">
                {m.label}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Daily Performance Overview ──────────────────────────────────────────────

function DailyPerformanceOverview({
  metrics,
  punctuality,
  liveSession,
  loading,
  date,
  isTodayView,
}: {
  metrics: DailyPerformanceMetrics | null;
  punctuality: DailyPunctuality | null;
  liveSession: DailyLiveSession | null;
  loading: boolean;
  date: string;
  isTodayView: boolean;
}) {
  const [expanded, setExpanded] = useState(true);

  // Provided by the parent from the VA's LOCAL today (not a UTC comparison), so
  // the LIVE badge shows for VAs ahead of UTC in their morning (PRODUCT-26048).
  const isToday = isTodayView;
  const isLive = liveSession?.status === "active";

  const punctualityDisplay = () => {
    if (!punctuality || punctuality.status === "no_session") return null;
    if (punctuality.status === "late" && punctuality.delayMinutes !== null)
      return `+${punctuality.delayMinutes}m`;
    if (punctuality.status === "early" && punctuality.delayMinutes !== null)
      return `${punctuality.delayMinutes}m`;
    return "On Time";
  };

  const punctualityClass = () => {
    if (!punctuality || punctuality.status === "no_session") return "text-gray-300";
    if (punctuality.status === "late") return "text-red-500";
    if (punctuality.status === "early") return "text-blue-500";
    return "text-emerald-500";
  };

  const cols: Array<{
    value: string | null;
    label: string;
    valueClass: string;
    dot?: string;
  }> = [
    {
      value: metrics?.totalWorkHours != null ? `${metrics.totalWorkHours}h` : null,
      label: "HOURS TODAY",
      valueClass: "text-gray-800",
    },
    {
      value: metrics ? formatSecondsToReadableTimeFormat(metrics.completedBreakSeconds) : null,
      label: "BREAK TIME",
      valueClass: "text-gray-800",
    },
    {
      value: isLive && liveSession
        ? formatSecondsToReadableTimeFormat(liveSession.currentDurationSeconds)
        : metrics?.liveWorkSeconds
          ? formatSecondsToReadableTimeFormat(metrics.liveWorkSeconds)
          : null,
      label: isLive ? "LIVE NOW" : "LIVE SESSION",
      valueClass: isLive ? "text-emerald-500" : "text-gray-400",
      dot: isLive ? "emerald" : undefined,
    },
    {
      value: metrics?.screenshotCount != null ? String(metrics.screenshotCount) : null,
      label: "CAPTURES",
      valueClass: "text-gray-800",
    },
    {
      value: punctualityDisplay(),
      label: "PUNCTUALITY",
      valueClass: punctualityClass(),
    },
    {
      value: metrics?.avgProductivityScore != null ? `${metrics.avgProductivityScore}%` : null,
      label: "PRODUCTIVITY",
      valueClass: "text-blue-600",
    },
  ];

  const dateLabel = new Date(`${date}T12:00:00`).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });

  const nonWorkWarning = loading ? null : getNonWorkHoursWarning(metrics);
  const nonWorkCopy = nonWorkWarning
    ? nonWorkWarningCopy(nonWorkWarning, formatSecondsToReadableTimeFormat(nonWorkWarning.trackedSeconds))
    : null;

  return (
    <div className="mx-6 mb-4 border border-gray-200 rounded-xl overflow-hidden bg-white">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between px-5 py-3 hover:bg-gray-50 transition-colors"
      >
        <div className="flex items-center gap-2">
          <svg
            className="w-4 h-4 text-gray-500"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <rect x="3" y="4" width="18" height="18" rx="2" />
            <line x1="16" y1="2" x2="16" y2="6" />
            <line x1="8" y1="2" x2="8" y2="6" />
            <line x1="3" y1="10" x2="21" y2="10" />
          </svg>
          <span className="text-sm font-semibold text-gray-800">
            Daily Overview
          </span>
          <span className="text-xs text-gray-400 font-normal">— {dateLabel}</span>
          {isToday && isLive && (
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-semibold text-emerald-600">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
              LIVE
            </span>
          )}
          {nonWorkWarning && (
            <span className="inline-flex items-center rounded-full bg-amber-50 border border-amber-200 px-2 py-0.5 text-[10px] font-semibold text-amber-700">
              NON-WORK WARNING
            </span>
          )}
        </div>
        <svg
          className={`w-4 h-4 text-gray-400 transition-transform ${expanded ? "" : "rotate-180"}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        >
          <path d="M18 15l-6-6-6 6" />
        </svg>
      </button>

      {expanded && nonWorkCopy && (
        // Full-day non-work warning (PRODUCT-18162); copy lives in lib/non-work-warning.ts.
        <div
          role="status"
          className="flex items-start gap-2 border-t border-amber-200 bg-amber-50 px-5 py-3 text-sm text-amber-800"
        >
          <svg
            className="w-4 h-4 mt-0.5 shrink-0 text-amber-500"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <span>
            <span className="font-semibold">{nonWorkCopy.headline}</span> {nonWorkCopy.detail}
          </span>
        </div>
      )}

      {expanded && (
        <div className="grid grid-cols-6 border-t border-gray-100">
          {cols.map((m, i) => (
            <div
              key={m.label}
              className={`flex flex-col items-center justify-center py-5 px-2 ${i > 0 ? "border-l border-gray-100" : ""}`}
            >
              {loading ? (
                <div className="h-7 w-10 bg-gray-100 rounded animate-pulse mb-1" />
              ) : (
                <div className="flex items-center gap-1">
                  {m.dot === "emerald" && (
                    <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
                  )}
                  <span className={`text-2xl font-bold ${m.value ? m.valueClass : "text-gray-300"}`}>
                    {m.value ?? "--"}
                  </span>
                </div>
              )}
              <span className="text-[10px] text-gray-400 uppercase font-medium mt-1 text-center leading-tight">
                {m.label}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Invite Modal ────────────────────────────────────────────────────────────

function InviteModal({ accessToken, onClose }: { accessToken: string | null; onClose: () => void }) {
  const [emails, setEmails] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [fetching, setFetching] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [results, setResults] = useState<InviteResult[] | null>(null);

  const fetchUnregistered = useCallback(async () => {
    setFetching(true);
    setFetchError(null);
    try {
      const res = await fetch(`${API_BASE_URL}/api/invite/unregistered`, {
        headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
      });
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      const json: { data: { unregistered: string[] } } = await res.json();
      setEmails(json.data.unregistered);
    } catch (e) {
      setFetchError(e instanceof Error ? e.message : "Failed to fetch");
    } finally {
      setFetching(false);
    }
  }, [accessToken]);

  useEffect(() => { fetchUnregistered(); }, [fetchUnregistered]);

  const toggleAll = () => {
    setSelected(selected.size === emails.length ? new Set() : new Set(emails));
  };

  const toggleOne = (email: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(email)) next.delete(email); else next.add(email);
      return next;
    });
  };

  const handleSend = async () => {
    if (selected.size === 0) return;
    setSending(true);
    setResults(null);
    try {
      const res = await fetch(`${API_BASE_URL}/api/invite/send`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify({ emails: Array.from(selected) }),
      });
      const json: { data: { results: InviteResult[] } } = await res.json();
      setResults(json.data.results);
      const succeeded = new Set(json.data.results.filter((r) => r.success).map((r) => r.email));
      setEmails((prev) => prev.filter((e) => !succeeded.has(e)));
      setSelected((prev) => { const next = new Set(prev); succeeded.forEach((e) => next.delete(e)); return next; });
    } catch (e) {
      setFetchError(e instanceof Error ? e.message : "Failed to send invites");
    } finally {
      setSending(false);
    }
  };

  const allSelected = emails.length > 0 && selected.size === emails.length;
  const someSelected = selected.size > 0 && selected.size < emails.length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-md flex flex-col max-h-[80vh]" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100 shrink-0">
          <div>
            <h2 className="text-sm font-semibold text-gray-900">Invite Team Members</h2>
            <p className="text-xs text-gray-400 mt-0.5">Assistants assigned to you who haven&apos;t joined yet</p>
          </div>
          <button type="button" onClick={onClose} className="w-7 h-7 flex items-center justify-center rounded-md text-gray-400 hover:bg-gray-100">
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {fetchError && (
            <div className="flex items-center gap-2 rounded-lg bg-red-50 border border-red-200 px-3 py-2 mb-3">
              <svg className="w-3.5 h-3.5 text-red-500 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10" /><path d="M12 8v4M12 16h.01" /></svg>
              <p className="text-xs text-red-600 flex-1">{fetchError}</p>
              <button type="button" onClick={fetchUnregistered} className="text-xs text-red-500 hover:text-red-600 underline shrink-0">Retry</button>
            </div>
          )}

          {results && (
            <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2 mb-3">
              <p className="text-xs text-emerald-700 font-medium">
                {results.filter((r) => r.success).length} invite(s) sent successfully
                {results.filter((r) => !r.success).length > 0 && (
                  <span className="text-red-600 ml-1">· {results.filter((r) => !r.success).length} failed</span>
                )}
              </p>
            </div>
          )}

          {fetching ? (
            <div className="flex items-center justify-center py-10">
              <div className="w-5 h-5 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
            </div>
          ) : emails.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-10 text-center">
              <svg className="w-8 h-8 text-gray-200 mb-2" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" />
                <path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
              </svg>
              <p className="text-sm text-gray-400">All team members have joined</p>
            </div>
          ) : (
            <div className="rounded-lg border border-gray-200 overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-100 bg-gray-50/50">
                    <th className="px-3 py-2.5 w-10">
                      <input type="checkbox" checked={allSelected} ref={(el) => { if (el) el.indeterminate = someSelected; }} onChange={toggleAll} className="rounded border-gray-300 text-blue-600 focus:ring-blue-500" />
                    </th>
                    <th className="px-3 py-2.5 text-left text-xs font-semibold text-gray-400 uppercase tracking-wide">Email</th>
                    <th className="px-3 py-2.5 text-left text-xs font-semibold text-gray-400 uppercase tracking-wide">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-50">
                  {emails.map((email) => {
                    const result = results?.find((r) => r.email === email);
                    return (
                      <tr key={email} className={`cursor-pointer hover:bg-gray-50/60 transition-colors ${selected.has(email) ? "bg-blue-50/40" : ""}`} onClick={() => toggleOne(email)}>
                        <td className="px-3 py-2.5">
                          <span onClick={(e) => e.stopPropagation()}>
                            <input type="checkbox" checked={selected.has(email)} onChange={() => toggleOne(email)} className="rounded border-gray-300 text-blue-600 focus:ring-blue-500" />
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-gray-700">{email}</td>
                        <td className="px-3 py-2.5">
                          {result ? (
                            result.success
                              ? <span className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-emerald-100 text-emerald-700">Invited</span>
                              : <span className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-red-100 text-red-600">Failed</span>
                          ) : (
                            <span className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-gray-100 text-gray-500">Not joined</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Footer */}
        {!fetching && emails.length > 0 && (
          <div className="flex items-center justify-between px-5 py-3 border-t border-gray-100 shrink-0">
            <p className="text-xs text-gray-400">
              {selected.size > 0 ? `${selected.size} of ${emails.length} selected` : `${emails.length} not yet joined`}
            </p>
            <div className="flex items-center gap-2">
              {selected.size > 0 && (
                <button type="button" onClick={() => setSelected(new Set())} className="text-xs text-gray-400 hover:text-gray-600">Clear</button>
              )}
              <button
                type="button"
                onClick={handleSend}
                disabled={selected.size === 0 || sending}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {sending ? (
                  <><span className="w-3 h-3 border border-white border-t-transparent rounded-full animate-spin" />Sending…</>
                ) : (
                  <><svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M22 2L11 13" /><path d="M22 2L15 22l-4-9-9-4 20-7z" /></svg>Send Invite{selected.size > 1 ? "s" : ""}{selected.size > 0 ? ` (${selected.size})` : ""}</>
                )}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ── Invite New User Modal ───────────────────────────────────────────────────

function InviteNewUserModal({ accessToken, onClose }: { accessToken: string | null; onClose: () => void }) {
  const [email, setEmail] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState<{ email: string; emailSent: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    setSubmitting(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await fetch(`${API_BASE_URL}/api/invite/create-user`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify({
          email: email.trim(),
          ...(firstName.trim() ? { firstName: firstName.trim() } : {}),
          ...(lastName.trim() ? { lastName: lastName.trim() } : {}),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error ?? `Server returned ${res.status}`);
      }
      setSuccess({ email: email.trim(), emailSent: json.data?.emailSent === true });
      setEmail("");
      setFirstName("");
      setLastName("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to create user");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-2xl w-full max-w-md flex flex-col" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
          <div>
            <h2 className="text-sm font-semibold text-gray-900">Invite New User to Pulsr</h2>
            <p className="text-xs text-gray-400 mt-0.5">Creates their account and sends login credentials by email</p>
          </div>
          <button type="button" onClick={onClose} className="w-7 h-7 flex items-center justify-center rounded-md text-gray-400 hover:bg-gray-100">
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="px-5 py-4 space-y-4">
          {error && (
            <div className="flex items-center gap-2 rounded-lg bg-red-50 border border-red-200 px-3 py-2">
              <svg className="w-3.5 h-3.5 text-red-500 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10" /><path d="M12 8v4M12 16h.01" /></svg>
              <p className="text-xs text-red-600">{error}</p>
            </div>
          )}

          {success?.emailSent && (
            <div className="flex items-center gap-2 rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2">
              <svg className="w-3.5 h-3.5 text-emerald-500 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M20 6 9 17l-5-5" /></svg>
              <p className="text-xs text-emerald-700">
                Account created and invite sent to <span className="font-semibold">{success.email}</span>. They can log in with password <span className="font-mono font-semibold">#Wing@1234</span>.
              </p>
            </div>
          )}

          {success && !success.emailSent && (
            <div role="alert" className="flex items-center gap-2 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2">
              <svg className="w-3.5 h-3.5 text-amber-500 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10" /><path d="M12 8v4M12 16h.01" /></svg>
              <p className="text-xs text-amber-700">
                Account created for <span className="font-semibold">{success.email}</span>, but the invite email did not send. Tell them yourself: log in with this email and password <span className="font-mono font-semibold">#Wing@1234</span>.
              </p>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1" htmlFor="inv-first">
                First Name <span className="text-gray-400 font-normal">(optional)</span>
              </label>
              <input
                id="inv-first"
                type="text"
                value={firstName}
                onChange={(e) => setFirstName(e.target.value)}
                placeholder="Jane"
                className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-1 focus:ring-blue-400 focus:border-blue-400 placeholder:text-gray-300 text-gray-900"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1" htmlFor="inv-last">
                Last Name <span className="text-gray-400 font-normal">(optional)</span>
              </label>
              <input
                id="inv-last"
                type="text"
                value={lastName}
                onChange={(e) => setLastName(e.target.value)}
                placeholder="Doe"
                className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-1 focus:ring-blue-400 focus:border-blue-400 placeholder:text-gray-300 text-gray-900"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1" htmlFor="inv-email">
              Email <span className="text-red-400">*</span>
            </label>
            <input
              id="inv-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="jane@example.com"
              className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-1 focus:ring-blue-400 focus:border-blue-400 placeholder:text-gray-300 text-gray-900"
            />
          </div>

          <div className="rounded-lg bg-gray-50 border border-gray-200 px-3 py-2.5 text-xs text-gray-500 space-y-1">
            <p>Their account will be created with the default password:</p>
            <p className="font-mono font-semibold text-gray-700">#Wing@1234</p>
            <p className="text-gray-400">They will receive an email with the Pulsr app download link and their login credentials.</p>
          </div>

          {/* Footer */}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} className="px-3 py-1.5 text-xs font-medium text-gray-600 rounded-lg border border-gray-200 hover:bg-gray-50">
              Cancel
            </button>
            <button
              type="submit"
              disabled={!email.trim() || submitting}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {submitting ? (
                <><span className="w-3 h-3 border border-white border-t-transparent rounded-full animate-spin" />Creating…</>
              ) : (
                <><svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><line x1="19" y1="8" x2="19" y2="14" /><line x1="22" y1="11" x2="16" y2="11" /></svg>Create & Invite</>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── Invite Section ──────────────────────────────────────────────────────────

interface InviteResult {
  email: string;
  success: boolean;
  error?: string;
}

function InviteSection({ accessToken }: { accessToken: string | null }) {
  const [open, setOpen] = useState(false);
  const [emails, setEmails] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [results, setResults] = useState<InviteResult[] | null>(null);
  const hasFetched = useRef(false);

  const fetchUnregistered = useCallback(async () => {
    setFetching(true);
    setFetchError(null);
    try {
      const res = await fetch(`${API_BASE_URL}/api/invite/unregistered`, {
        headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
      });
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      const json: { data: { unregistered: string[] } } = await res.json();
      setEmails(json.data.unregistered);
    } catch (e) {
      setFetchError(e instanceof Error ? e.message : "Failed to fetch");
    } finally {
      setFetching(false);
    }
  }, [accessToken]);

  const handleToggle = () => {
    setOpen((prev) => {
      if (!prev && !hasFetched.current) {
        hasFetched.current = true;
        fetchUnregistered();
      }
      return !prev;
    });
  };

  const toggleAll = () => {
    if (selected.size === emails.length) {
      setSelected(new Set());
    } else {
      setSelected(new Set(emails));
    }
  };

  const toggleOne = (email: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(email)) next.delete(email);
      else next.add(email);
      return next;
    });
  };

  const handleSendInvites = async () => {
    if (selected.size === 0) return;
    setSending(true);
    setResults(null);
    try {
      const res = await fetch(`${API_BASE_URL}/api/invite/send`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify({ emails: Array.from(selected) }),
      });
      const json: { data: { results: InviteResult[] } } = await res.json();
      setResults(json.data.results);
      const succeeded = new Set(
        json.data.results.filter((r) => r.success).map((r) => r.email),
      );
      setEmails((prev) => prev.filter((e) => !succeeded.has(e)));
      setSelected((prev) => {
        const next = new Set(prev);
        succeeded.forEach((e) => next.delete(e));
        return next;
      });
    } catch (e) {
      setFetchError(e instanceof Error ? e.message : "Failed to send invites");
    } finally {
      setSending(false);
    }
  };

  const allSelected = emails.length > 0 && selected.size === emails.length;
  const someSelected = selected.size > 0 && selected.size < emails.length;

  return (
    <div className="border-t border-gray-100 bg-white shrink-0">
      <button
        type="button"
        onClick={handleToggle}
        className="w-full px-4 py-3 flex items-center justify-between text-left hover:bg-gray-50/50 transition-colors"
      >
        <div>
          <h2 className="text-xs font-semibold text-gray-800">
            Invite Team Members
          </h2>
          <p className="text-[11px] text-gray-400 mt-0.5">
            Assistants who haven&apos;t joined yet
          </p>
        </div>
        <svg
          className={`w-4 h-4 text-gray-400 transition-transform ${open ? "rotate-180" : ""}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>

      {open && (
        <div className="px-3 pb-3">
          {fetchError && (
            <div className="flex items-center gap-2 rounded-lg bg-red-50 border border-red-200 px-3 py-2 mb-3">
              <svg
                className="w-3.5 h-3.5 text-red-500 shrink-0"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <circle cx="12" cy="12" r="10" />
                <path d="M12 8v4M12 16h.01" />
              </svg>
              <p className="text-xs text-red-600 flex-1">{fetchError}</p>
              <button
                type="button"
                onClick={fetchUnregistered}
                className="text-xs text-red-500 hover:text-red-600 underline shrink-0"
              >
                Retry
              </button>
            </div>
          )}

          {results && (
            <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2 mb-3">
              <p className="text-xs text-emerald-700 font-medium">
                {results.filter((r) => r.success).length} invite(s) sent
                successfully
                {results.filter((r) => !r.success).length > 0 && (
                  <span className="text-red-600 ml-1">
                    · {results.filter((r) => !r.success).length} failed
                  </span>
                )}
              </p>
            </div>
          )}

          {fetching ? (
            <div className="flex items-center justify-center py-6">
              <div className="w-5 h-5 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
            </div>
          ) : emails.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-6 text-center">
              <svg
                className="w-7 h-7 text-gray-200 mb-1.5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
              >
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
              </svg>
              <p className="text-xs text-gray-400">All team members have joined</p>
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between mb-2">
                <p className="text-[11px] text-gray-400">
                  {selected.size > 0
                    ? `${selected.size} of ${emails.length} selected`
                    : `${emails.length} not yet joined`}
                </p>
                <div className="flex items-center gap-2">
                  {selected.size > 0 && (
                    <button
                      type="button"
                      onClick={() => setSelected(new Set())}
                      className="text-[11px] text-gray-400 hover:text-gray-600"
                    >
                      Clear
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleSendInvites}
                    disabled={selected.size === 0 || sending}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {sending ? (
                      <>
                        <span className="w-2.5 h-2.5 border border-white border-t-transparent rounded-full animate-spin" />
                        Sending…
                      </>
                    ) : (
                      <>
                        <svg
                          className="w-3 h-3"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                        >
                          <path d="M22 2L11 13" />
                          <path d="M22 2L15 22l-4-9-9-4 20-7z" />
                        </svg>
                        Send{selected.size > 0 ? ` (${selected.size})` : ""}
                      </>
                    )}
                  </button>
                </div>
              </div>

              <div className="rounded-lg border border-gray-200 overflow-hidden">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-gray-100 bg-gray-50/50">
                      <th className="px-2.5 py-2 w-8">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          ref={(el) => {
                            if (el) el.indeterminate = someSelected;
                          }}
                          onChange={toggleAll}
                          className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                        />
                      </th>
                      <th className="px-2.5 py-2 text-left font-semibold text-gray-400 uppercase tracking-wide">
                        Email
                      </th>
                      <th className="px-2.5 py-2 text-left font-semibold text-gray-400 uppercase tracking-wide">
                        Status
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {emails.map((email) => {
                      const result = results?.find((r) => r.email === email);
                      return (
                        <tr
                          key={email}
                          className={`cursor-pointer hover:bg-gray-50/60 transition-colors ${
                            selected.has(email) ? "bg-blue-50/40" : ""
                          }`}
                          onClick={() => toggleOne(email)}
                        >
                          <td className="px-2.5 py-2">
                            <span onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                checked={selected.has(email)}
                                onChange={() => toggleOne(email)}
                                className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                              />
                            </span>
                          </td>
                          <td className="px-2.5 py-2 text-gray-700 truncate max-w-[140px]">
                            {email}
                          </td>
                          <td className="px-2.5 py-2">
                            {result ? (
                              result.success ? (
                                <span className="inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium bg-emerald-100 text-emerald-700">
                                  Invited
                                </span>
                              ) : (
                                <span className="inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium bg-red-100 text-red-600">
                                  Failed
                                </span>
                              )
                            ) : (
                              <span className="inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium bg-gray-100 text-gray-500">
                                Pending
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ── Top Header ──────────────────────────────────────────────────────────────

function TopHeader({
  supervisorName,
  role,
  activeCount,
  flaggedCount,
  offlineCount,
  onSignOut,
  onSendInvitations,
  onInviteNewUser,
  dark,
  onToggleDark,
}: {
  supervisorName: string;
  role: string | undefined;
  activeCount: number;
  flaggedCount: number;
  offlineCount: number;
  onSignOut: () => void;
  onSendInvitations: () => void;
  onInviteNewUser: () => void;
  dark: boolean;
  onToggleDark: () => void;
}) {
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);

  return (
    <div className="h-12 bg-white border-b border-gray-200 flex items-center justify-between px-5 shrink-0 z-10">
      <div className="flex items-center gap-3">
        <span className="text-base font-bold text-gray-900 tracking-tight">
          WingWatch
        </span>
        <span className="text-sm text-gray-400">
          {role ? role.charAt(0).toUpperCase() + role.slice(1) : "User"}: {supervisorName}
        </span>
      </div>

      <div className="flex items-center gap-3">
        {/* Status pills */}
        <div className="flex items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-gray-700">
            <span className="w-2 h-2 rounded-full bg-emerald-500" />
            {activeCount} Active
          </span>
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-gray-700 border border-gray-200 rounded-full px-2.5 py-0.5">
            <svg
              className="w-3 h-3 text-amber-500"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
            </svg>
            {flaggedCount} Flagged
          </span>
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-gray-500">
            <span className="w-2 h-2 rounded-full bg-gray-300" />
            {offlineCount} Offline
          </span>
        </div>

        <div className="w-px h-4 bg-gray-200" />

        {/* Alerts */}
        <AlertsPanel />

        <div className="w-px h-4 bg-gray-200" />

        {/* Invite New User */}
        <button
          type="button"
          onClick={onInviteNewUser}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-blue-200 bg-blue-50 text-xs font-medium text-blue-700 hover:bg-blue-100 transition-colors"
        >
          <svg
            className="w-3.5 h-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
            <circle cx="9" cy="7" r="4" />
            <line x1="19" y1="8" x2="19" y2="14" />
            <line x1="22" y1="11" x2="16" y2="11" />
          </svg>
          Invite New User
        </button>

        {/* Send Invitations */}
        <button
          type="button"
          onClick={onSendInvitations}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-medium text-gray-700 hover:bg-gray-50 transition-colors"
        >
          <svg
            className="w-3.5 h-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z" />
            <polyline points="22,6 12,13 2,6" />
          </svg>
          Send Invitation Emails
        </button>

        {/* Dark mode toggle */}
        <button
          type="button"
          onClick={onToggleDark}
          className="w-7 h-7 flex items-center justify-center rounded-md text-gray-400 hover:bg-gray-100 transition-colors"
          title={dark ? "Switch to light mode" : "Switch to dark mode"}
          aria-label="Toggle dark mode"
        >
          {dark ? (
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="12" cy="12" r="5" />
              <line x1="12" y1="1" x2="12" y2="3" /><line x1="12" y1="21" x2="12" y2="23" />
              <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" /><line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
              <line x1="1" y1="12" x2="3" y2="12" /><line x1="21" y1="12" x2="23" y2="12" />
              <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" /><line x1="18.36" y1="5.64" x2="19.78" y2="4.22" />
            </svg>
          ) : (
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z" />
            </svg>
          )}
        </button>

        {/* Sign Out */}
        <button
          type="button"
          onClick={() => setConfirmingSignOut(true)}
          className="w-7 h-7 flex items-center justify-center rounded-md text-gray-400 hover:bg-red-50 hover:text-red-500 transition-colors"
          title="Sign Out"
          aria-label="Sign Out"
        >
          <svg
            className="w-4 h-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4" />
            <polyline points="16 17 21 12 16 7" />
            <line x1="21" y1="12" x2="9" y2="12" />
          </svg>
        </button>
      </div>

      {/* Sign-out confirmation dialog */}
      {confirmingSignOut && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setConfirmingSignOut(false)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-6" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-sm font-semibold text-gray-900 mb-1">Sign out?</h2>
            <p className="text-xs text-gray-400 mb-5">You will be returned to the login screen.</p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmingSignOut(false)}
                className="px-3 py-1.5 text-xs font-medium text-gray-600 rounded-lg border border-gray-200 hover:bg-gray-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => { setConfirmingSignOut(false); onSignOut(); }}
                className="px-3 py-1.5 text-xs font-medium text-white bg-red-500 rounded-lg hover:bg-red-600"
              >
                Sign out
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ── VA Sidebar Card ─────────────────────────────────────────────────────────

function VACard({
  va,
  isSelected,
  onClick,
}: {
  va: VASnapshot;
  isSelected: boolean;
  onClick: () => void;
}) {
  const meta = va.metadata;
  const name = displayName(va.email, meta);
  const badge = getStatusBadge(va);
  const score = getRiskScore(va);
  const avatarBg = getAvatarColor(name);
  const initials = getInitials(name);
  const needsAttn = isNeedsAttention(badge);

  const shiftStart = meta?.shift_start_time ?? "";
  const shiftEnd = meta?.shift_end_time ?? "";
  const shiftTZ = meta?.shift_time_zone ?? "";

  // PRODUCT-20332: show what actually happened today against what was
  // scheduled. The actual bounds are the whole day's first start and last end
  // (from the attendance report) — `va.startTime` is only the session running
  // right now, which is not the same thing after a break.
  //
  // Nothing is flagged before it can be judged: a shift that has not ended yet
  // cannot be an early finish, and a VA still working past their end time is
  // in overtime, not leaving early.
  const attendance = va.attendance;
  const actualStart = formatLocalClock(
    attendance?.compliance?.actualStart ?? attendance?.firstSessionStart,
  );
  const startIsLate = Boolean(actualStart) && (attendance?.flags.includes("late_start") ?? false);

  // PRODUCT-20332 follow-up: this used to also require shiftHasEnded(va) —
  // the SCHEDULED end time having passed. That's wrong for any VA missing
  // shift metadata (shift_start_time/shift_end_time/a recognized timezone):
  // shiftHasEnded can never become true without a schedule, so ENDS showed
  // "--" forever even for a VA who had genuinely clocked out and had a real
  // lastSessionEnd sitting in the data — the same class of gap PRODUCT-26995
  // already found for a meaningful slice of the roster. actualStart above
  // has never had this problem, since it was never schedule-gated to begin
  // with; actualEnd now matches it. `attendance?.lastSessionEnd` is already
  // scoped server-side to today's real sessions (routes/performance.ts), so
  // it needs no schedule to be trustworthy — the schedule is only needed to
  // judge EARLY-ness (endIsEarly below), never to decide whether to show the
  // time at all. `status !== "active"` stays: a VA still mid-session right
  // now should show "--", not their most recently closed session's end.
  const actualEnd = va.status !== "active"
    ? formatLocalClock(attendance?.compliance?.actualEnd ?? attendance?.lastSessionEnd)
    : null;
  const endIsEarly = Boolean(actualEnd) && (attendance?.flags.includes("early_end") ?? false);

  // The scheduled shift, "HH:MM". Primary source is /live's shift metadata
  // (rendered in the viewer's timezone by convertShiftToLocalTime, which
  // returns "" for an unrecognised tz). The attendance report carries its own
  // shift boundaries as ISO instants and its own IANA timezone — use those as
  // the fallback, since /live and the report read the same Wing MySQL seconds
  // apart and can disagree during one of its blips (PRODUCT-20332).
  let scheduledStart = "--";
  let scheduledEnd = "--";
  if (shiftStart && shiftEnd && shiftTZ) {
    const local = convertShiftToLocalTime({
      shift_start_time: shiftStart,
      shift_end_time: shiftEnd,
      shift_time_zone: shiftTZ,
    });
    scheduledStart = local.localStartTime || "--";
    scheduledEnd = local.localEndTime || "--";
  }
  if ((scheduledStart === "--" || scheduledEnd === "--") && attendance?.compliance) {
    const zone = attendance.timezone || "UTC";
    const clock = (iso: string) => {
      try {
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return "--";
        // `zone` is a validated IANA zone or "UTC" from the backend today, but
        // the response type doesn't guarantee it — a bad zone would throw a
        // RangeError here and take the whole card down.
        return d.toLocaleTimeString("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hour12: false });
      } catch {
        return "--";
      }
    };
    if (scheduledStart === "--") scheduledStart = clock(attendance.compliance.shiftStart);
    if (scheduledEnd === "--") scheduledEnd = clock(attendance.compliance.shiftEnd);
  }

  // PRODUCT-20332: the actual times don't exist until the VA has started
  // (START) or finished (ENDS) their shift for the day. For a VA who has a
  // real shift on record, a bare "--" in the meantime reads as broken data
  // when the shift simply hasn't happened yet — so fall back to the scheduled
  // time itself, muted. START and ENDS are symmetric; only a VA with no shift
  // at all shows "--".
  const hasShift = scheduledStart !== "--" && scheduledEnd !== "--";
  const startIsScheduled = !actualStart && hasShift;
  const endIsScheduled = !actualEnd && hasShift;
  const startDisplay = actualStart ?? (hasShift ? scheduledStart : "--");
  const endDisplay = actualEnd ?? (hasShift ? scheduledEnd : "--");

  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full text-left px-3 py-3 transition-colors border-b border-gray-100 ${
        isSelected
          ? "bg-blue-50 border-l-2 border-l-blue-500"
          : "hover:bg-gray-50 border-l-2 border-l-transparent"
      }`}
    >
      {/* Row 1: Avatar + Name + Badge */}
      <div className="flex items-start justify-between gap-2 mb-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="relative shrink-0">
            <div
              className={`w-9 h-9 rounded-full ${avatarBg} flex items-center justify-center`}
            >
              <span className="text-xs font-bold text-white">{initials}</span>
            </div>
            <span
              className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-white ${
                va.status === "active"
                  ? "bg-emerald-500"
                  : va.status === "suspended"
                    ? "bg-amber-400"
                    : "bg-gray-300"
              }`}
            />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1">
              <span className="text-sm font-semibold text-gray-900 truncate">
                {name}
              </span>
              {timezoneToFlag(shiftTZ) && (
                <span className="text-sm shrink-0" title={shiftTZ}>{timezoneToFlag(shiftTZ)}</span>
              )}
              {needsAttn && (
                <svg
                  className="w-3 h-3 text-amber-500 shrink-0"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
                  <line x1="12" y1="9" x2="12" y2="13" />
                  <line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
              )}
            </div>
            <p className="text-[11px] text-gray-400 truncate">
              {meta?.role ?? va.email}
            </p>
          </div>
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <span
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold ${badge.className}`}
          >
            {badge.label}
          </span>
          <span className="text-[11px] font-semibold text-gray-500">
            {score}/10
          </span>
        </div>
      </div>

      {/* Row 2: CLIENT / START / BREAK / ENDS */}
      <div className="grid grid-cols-4 gap-1 text-[10px]">
        <div>
          <p className="text-gray-400 uppercase font-medium mb-0.5">Client</p>
          <p className="text-gray-700 font-medium truncate">
            {meta?.client ?? "--"}
          </p>
        </div>
        <div>
          <p className="text-gray-400 uppercase font-medium mb-0.5">Start</p>
          <p
            className={`font-medium ${startIsLate ? "text-red-500" : startIsScheduled ? "text-gray-400" : "text-gray-700"}`}
            title={startIsLate ? "Started after the scheduled shift start" : startIsScheduled ? "Scheduled start — shift hasn't begun" : undefined}
          >
            {startDisplay}
            {startIsLate && " ⚠️"}
          </p>
          {!startIsScheduled && scheduledStart !== "--" && scheduledStart !== startDisplay && (
            <p className="text-[9px] text-gray-400">Sched {scheduledStart}</p>
          )}
        </div>
        <div>
          <p className="text-gray-400 uppercase font-medium mb-0.5">Break</p>
          <p className="text-gray-700 font-medium">
            {formatSecondsToReadableTimeFormat(va.todayBreakSeconds)}
          </p>
        </div>
        <div>
          <p className="text-gray-400 uppercase font-medium mb-0.5">Ends</p>
          <p
            className={`font-medium ${endIsEarly ? "text-red-500" : endIsScheduled ? "text-gray-400" : "text-gray-700"}`}
            title={endIsEarly ? "Stopped before the scheduled shift end" : endIsScheduled ? "Scheduled end — shift hasn't finished yet" : undefined}
          >
            {endDisplay}
            {endIsEarly && " ⚠️"}
          </p>
          {!endIsScheduled && scheduledEnd !== "--" && scheduledEnd !== endDisplay && (
            <p className="text-[9px] text-gray-400">Sched {scheduledEnd}</p>
          )}
        </div>
      </div>
    </button>
  );
}

// ── Hour Activity Card ──────────────────────────────────────────────────────

function HourActivityCard({
  slot,
  slotData,
  isExpanded,
  onToggle,
  highlightScreenshotId = null,
}: {
  slot: HourSlot;
  slotData: SlotData | undefined;
  isExpanded: boolean;
  onToggle: () => void;
  highlightScreenshotId?: string | null;
}) {
  const [lightbox, setLightbox] = useState<AdminScreenshot | null>(null);
  const autoOpenedRef = useRef<string | null>(null);
  // Supervisors get the activity signal for this hour (score, categories) but
  // never the screenshots themselves (PRODUCT-25750). The API refuses them too.
  const showScreenshots = canViewScreenshots(useAuthStore((s) => s.user?.role));

  // Deep-linked evidence: once this slot's screenshots load and contain the
  // highlighted one, open it in the lightbox (once per screenshot id).
  useEffect(() => {
    // Never CREATE lightbox state for a role that may not view screenshots —
    // guarding only the JSX would leave a screenshot sitting in state. Anything
    // opened before a role change is dropped by the derived value below rather
    // than by clearing state here (setState in an effect cascades renders).
    if (!showScreenshots) return;
    if (!highlightScreenshotId || !isExpanded) return;
    if (autoOpenedRef.current === highlightScreenshotId) return;
    const match = slotData?.status === "loaded"
      ? slotData.screenshots.find((s) => s.id === highlightScreenshotId)
      : undefined;
    if (!match) return;
    autoOpenedRef.current = highlightScreenshotId;
    setLightbox(match);
  }, [highlightScreenshotId, isExpanded, slotData, showScreenshots]);

  const riskLevel =
    slotData?.status === "loaded" ? slotData.riskLevel : "no-data";

  const riskStyles: Record<
    SlotData["riskLevel"],
    {
      border: string;
      bg: string;
      icon: string;
      badgeBg: string;
      badgeText: string;
      dot: string;
    }
  > = {
    low: {
      border: "border-emerald-200",
      bg: "bg-white",
      icon: "text-emerald-500",
      badgeBg: "bg-emerald-100",
      badgeText: "text-emerald-700",
      dot: "border-emerald-400 bg-emerald-100",
    },
    moderate: {
      border: "border-amber-200",
      bg: "bg-amber-50/30",
      icon: "text-amber-500",
      badgeBg: "bg-amber-100",
      badgeText: "text-amber-700",
      dot: "border-amber-400 bg-amber-100",
    },
    critical: {
      border: "border-red-200",
      bg: "bg-red-50/30",
      icon: "text-red-500",
      badgeBg: "bg-red-100",
      badgeText: "text-red-700",
      dot: "border-red-400 bg-red-100",
    },
    "no-data": {
      border: "border-gray-200",
      bg: "bg-gray-50/30",
      icon: "text-gray-400",
      badgeBg: "bg-gray-100",
      badgeText: "text-gray-500",
      dot: "border-gray-300 bg-gray-100",
    },
  };

  const style = riskStyles[riskLevel];

  useEffect(() => {
    if (!lightbox) return undefined;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightbox(null);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [lightbox]);

  const isLoading = slotData?.status === "loading";
  const isLoaded = slotData?.status === "loaded";
  const isError = slotData?.status === "error";
  const screenshots = slotData?.screenshots ?? [];

  return (
    <>
      <div className="flex gap-3" id={`hour-slot-${slot.startHour}`}>
        <div className="flex flex-col items-center pt-1">
          <div className={`w-2.5 h-2.5 rounded-full border-2 ${style.dot}`} />
          <div className="w-px flex-1 bg-gray-200 mt-1" />
        </div>

        <div
          className={`flex-1 mb-4 rounded-lg border ${style.border} ${style.bg} overflow-hidden`}
        >
          <div className="px-4 py-3">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2">
                {isLoading ? (
                  <div className="w-4 h-4 border-2 border-blue-400 border-t-transparent rounded-full animate-spin shrink-0" />
                ) : riskLevel === "low" ? (
                  <svg
                    className={`w-4 h-4 ${style.icon}`}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                  >
                    <path d="M20 6 9 17l-5-5" />
                  </svg>
                ) : (
                  <svg
                    className={`w-4 h-4 ${style.icon}`}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <circle cx="12" cy="12" r="10" />
                    <line x1="12" y1="8" x2="12" y2="12" />
                    <line x1="12" y1="16" x2="12.01" y2="16" />
                  </svg>
                )}
                <div>
                  <span className="text-sm font-semibold text-gray-900">
                    {slot.startLabel} – {slot.endLabel}
                  </span>
                  {isLoaded && (
                    <span
                      className={`ml-2 inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold ${style.badgeBg} ${style.badgeText}`}
                    >
                      {slotData!.riskLabel}
                    </span>
                  )}
                </div>
              </div>
              {isLoaded && screenshots.length > 0 && (
                <button
                  type="button"
                  onClick={onToggle}
                  className="text-xs font-semibold text-blue-600 hover:text-blue-700 flex items-center gap-0.5 shrink-0"
                >
                  {isExpanded ? "HIDE" : "DETAILS"}
                  <svg
                    className={`w-3 h-3 transition-transform ${isExpanded ? "rotate-180" : ""}`}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                  >
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </button>
              )}
            </div>

            <p className="text-xs text-gray-500 mt-1 ml-6">
              {isLoaded
                ? slotData!.summaryText
                : isLoading
                  ? "Loading activity…"
                  : isError
                    ? (slotData!.error ?? "Failed to load activity.")
                    : "Loading activity data…"}
            </p>
          </div>

          {isLoading && (
            <div className="border-t border-gray-100 px-4 py-8 flex items-center justify-center gap-2">
              <div className="w-4 h-4 border-2 border-blue-400 border-t-transparent rounded-full animate-spin" />
              <p className="text-xs text-gray-400">Fetching activity…</p>
            </div>
          )}

          {isError && (
            <div className="border-t border-gray-100 px-4 py-6 flex flex-col items-center justify-center gap-1">
              <p className="text-xs text-red-500 font-medium">Failed to load</p>
              <p className="text-xs text-gray-400">{slotData!.error}</p>
            </div>
          )}

          {isExpanded && isLoaded && screenshots.length > 0 && (
            <div className="border-t border-gray-100 px-4 py-3">
              <div className="flex items-center justify-between mb-2">
                <p className="text-xs font-medium text-gray-500">
                  {screenshots.length} activity capture(s) recorded
                </p>
                {slotData!.avgProductivity !== null && (
                  <span className="text-xs text-gray-400">
                    Avg productivity:{" "}
                    <span
                      className={`font-semibold ${
                        slotData!.avgProductivity >= 70
                          ? "text-emerald-600"
                          : slotData!.avgProductivity >= 40
                            ? "text-amber-600"
                            : "text-red-600"
                      }`}
                    >
                      {slotData!.avgProductivity}%
                    </span>
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {screenshots.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => setLightbox(s)}
                    className={`group relative rounded-lg overflow-hidden bg-gray-100 aspect-video transition-all ${
                      s.id === highlightScreenshotId
                        ? "ring-2 ring-red-500 ring-offset-2"
                        : "hover:ring-2 hover:ring-blue-400"
                    }`}
                  >
                    {s.presignedUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={s.presignedUrl}
                        alt="Activity capture"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center">
                        <svg
                          className="w-6 h-6 text-gray-400"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                        >
                          <rect x="3" y="3" width="18" height="18" rx="2" />
                          <circle cx="8.5" cy="8.5" r="1.5" />
                          <path d="m21 15-5-5L5 21" />
                        </svg>
                      </div>
                    )}
                    {s.productivityScore !== null && (
                      <div
                        className={`absolute bottom-1 right-1 rounded px-1.5 py-0.5 text-[10px] font-bold ${
                          s.productivityScore >= 70
                            ? "bg-emerald-500 text-white"
                            : s.productivityScore >= 40
                              ? "bg-amber-400 text-white"
                              : "bg-red-500 text-white"
                        }`}
                      >
                        {s.productivityScore}
                      </div>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

        </div>
      </div>

      {showScreenshots && lightbox && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          onClick={() => setLightbox(null)}
        >
          <div
            className="relative w-full max-w-4xl max-h-[90vh] flex flex-col bg-gray-950 rounded-2xl overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              aria-label="Close"
              type="button"
              onClick={() => setLightbox(null)}
              className="absolute top-3 right-3 z-10 w-8 h-8 flex items-center justify-center bg-black/60 backdrop-blur-sm rounded-full text-white hover:bg-black/80 transition-colors"
            >
              <svg
                className="w-4 h-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
              >
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>

            <div className="flex-1 overflow-hidden bg-black min-h-0">
              {lightbox.presignedUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={lightbox.presignedUrl}
                  alt="Activity capture"
                  className="w-full h-full object-contain max-h-[60vh]"
                />
              ) : (
                <div className="w-full h-48 flex flex-col items-center justify-center text-gray-600">
                  <svg
                    className="w-10 h-10 mb-2"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                  >
                    <rect x="3" y="3" width="18" height="18" rx="2" />
                    <circle cx="8.5" cy="8.5" r="1.5" />
                    <path d="m21 15-5-5L5 21" />
                  </svg>
                  <p className="text-sm">Image not available</p>
                </div>
              )}
            </div>

            <div className="bg-gray-900 px-5 py-4 shrink-0">
              <div className="flex items-start justify-between gap-4 mb-3">
                <div>
                  <p className="text-white font-semibold text-sm">
                    {lightbox.activeApplication ?? "Unknown Application"}
                  </p>
                  <p className="text-gray-400 text-xs mt-0.5">
                    {new Date(lightbox.capturedAt).toLocaleString("en-US", {
                      month: "short",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                      second: "2-digit",
                      hour12: true,
                    })}
                    {lightbox.category && (
                      <span className="ml-2 text-gray-500">
                        &middot; {lightbox.category}
                      </span>
                    )}
                  </p>
                </div>
                <span
                  className={`shrink-0 inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium ${
                    lightbox.status === "analyzed"
                      ? "bg-emerald-900/60 text-emerald-400"
                      : lightbox.status === "failed"
                        ? "bg-red-900/60 text-red-400"
                        : "bg-gray-800 text-gray-400"
                  }`}
                >
                  {lightbox.status}
                </span>
              </div>

              {lightbox.productivityScore !== null && (
                <div className="mb-3">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs text-gray-400">
                      Productivity Score
                    </span>
                    <span
                      className={`text-xs font-bold ${
                        lightbox.productivityScore >= 80
                          ? "text-emerald-400"
                          : lightbox.productivityScore >= 50
                            ? "text-amber-400"
                            : "text-red-400"
                      }`}
                    >
                      {lightbox.productivityScore}/100
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-gray-800 overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all ${scoreBarColor(lightbox.productivityScore)}`}
                      style={{ width: `${lightbox.productivityScore}%` }}
                    />
                  </div>
                </div>
              )}

              {lightbox.summary && (
                <p className="text-gray-300 text-xs leading-relaxed">
                  {lightbox.summary}
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// ── Role Responsibilities Modal ─────────────────────────────────────────────

function RoleResponsibilitiesModal({
  va,
  accessToken,
  onClose,
  onSaved,
}: {
  va: VASnapshot;
  accessToken: string | null;
  onClose: () => void;
  onSaved: (description: string) => void;
}) {
  const [history, setHistory] = useState<JobDescription[]>([]);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  useEffect(() => {
    const load = async () => {
      setLoadingHistory(true);
      try {
        const res = await fetch(
          `${API_BASE_URL}/api/job-descriptions?va_id=${va.vaId}`,
          {
            headers: accessToken
              ? { Authorization: `Bearer ${accessToken}` }
              : {},
          },
        );
        if (!res.ok) throw new Error(`Server returned ${res.status}`);
        const data = await res.json();
        const jds: JobDescription[] = data.jobDescriptions ?? [];
        setHistory(jds);
        const active = jds.find((j) => j.isActive);
        if (active) {
          setTitle(active.title ?? "");
          setDescription(active.description);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to load history");
      } finally {
        setLoadingHistory(false);
      }
    };
    load();
  }, [va.vaId, accessToken]);

  const handleSave = async () => {
    if (description.trim().length < 10) {
      setError("Description must be at least 10 characters.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`${API_BASE_URL}/api/job-descriptions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify({
          vaId: va.vaId,
          title: title.trim() || undefined,
          description: description.trim(),
        }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error ?? `Server returned ${res.status}`);
      }
      onSaved(description.trim());
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      const res = await fetch(`${API_BASE_URL}/api/job-descriptions/${id}`, {
        method: "DELETE",
        headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error ?? `Server returned ${res.status}`);
      }
      setHistory((prev) =>
        prev.map((j) => (j.id === id ? { ...j, isActive: false } : j)),
      );
      setTitle("");
      setDescription("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to delete");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-xl shadow-2xl w-full max-w-lg flex flex-col max-h-[90vh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200">
          <h2 className="text-sm font-semibold text-gray-900">
            Role Responsibilities —{" "}
            {va.metadata?.first_name ?? va.email.split("@")[0]}
          </h2>
          <button
            aria-label="Close"
            type="button"
            onClick={onClose}
            className="w-7 h-7 flex items-center justify-center rounded-md text-gray-400 hover:bg-gray-100"
          >
            <svg
              className="w-4 h-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
            >
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {loadingHistory ? (
            <div className="flex items-center justify-center py-8">
              <div className="w-5 h-5 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
            </div>
          ) : (
            <>
              {error && (
                <p className="text-xs text-red-500 bg-red-50 rounded-md px-3 py-2">
                  {error}
                </p>
              )}

              <div className="space-y-3">
                <div>
                  <label
                    className="block text-xs font-medium text-gray-600 mb-1"
                    htmlFor="jd-title"
                  >
                    Title{" "}
                    <span className="text-gray-400 font-normal">(optional)</span>
                  </label>
                  <input
                    id="jd-title"
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    maxLength={200}
                    placeholder="e.g. Customer Support Specialist"
                    className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-1 focus:ring-blue-400 focus:border-blue-400 placeholder:text-gray-300 text-gray-900"
                  />
                </div>
                <div>
                  <label
                    className="block text-xs font-medium text-gray-600 mb-1"
                    htmlFor="jd-description"
                  >
                    Description <span className="text-gray-400 font-normal">(min 10 characters)</span><span className="text-red-400">{" "}*</span>
                  </label>
                  <textarea
                    id="jd-description"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    rows={6}
                    maxLength={5000}
                    placeholder="Describe the VA's responsibilities, tools used, and what productive work looks like…"
                    className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-1 focus:ring-blue-400 focus:border-blue-400 placeholder:text-gray-300 resize-none text-gray-900"
                  />
                  <p className="text-[10px] text-gray-400 mt-0.5 text-right">
                    {description.length}/5000
                  </p>
                </div>
              </div>

              {history.length > 0 && (
                <div>
                  <button
                    type="button"
                    onClick={() => setShowHistory((v) => !v)}
                    className="flex items-center gap-1 text-xs text-gray-500 hover:text-gray-700"
                  >
                    <svg
                      className={`w-3 h-3 transition-transform ${showHistory ? "rotate-90" : ""}`}
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.5"
                    >
                      <path d="M9 18l6-6-6-6" />
                    </svg>
                    Version history ({history.length})
                  </button>

                  {showHistory && (
                    <div className="mt-2 space-y-2">
                      {history.map((jd) => (
                        <div
                          key={jd.id}
                          className="border border-gray-100 rounded-lg px-3 py-2.5 bg-gray-50"
                        >
                          <div className="flex items-center justify-between mb-1">
                            <div className="flex items-center gap-2">
                              {jd.title && (
                                <span className="text-xs font-medium text-gray-700">
                                  {jd.title}
                                </span>
                              )}
                              {jd.isActive && (
                                <span className="inline-flex items-center rounded-full bg-emerald-100 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-700">
                                  ACTIVE
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] text-gray-400">
                                {new Date(jd.createdAt).toLocaleDateString()}
                              </span>
                              {jd.isActive && (
                                <button
                                  type="button"
                                  onClick={() => handleDelete(jd.id)}
                                  className="text-[10px] text-red-400 hover:text-red-600"
                                >
                                  Remove
                                </button>
                              )}
                            </div>
                          </div>
                          <p className="text-xs text-gray-500 line-clamp-2">
                            {jd.description}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-gray-100">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 text-xs font-medium text-gray-600 rounded-lg border border-gray-200 hover:bg-gray-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || description.trim().length < 10}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {saving && (
              <div className="w-3 h-3 border border-white border-t-transparent rounded-full animate-spin" />
            )}
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Right Panel: VA Detail ──────────────────────────────────────────────────

function VADetailPanel({
  va,
  accessToken,
  date,
  role,
  onDateChange,
  evidence = null,
}: {
  va: VASnapshot;
  accessToken: string | null;
  date: string;
  role: string | undefined;
  onDateChange: (date: string) => void;
  evidence?: { ts: string; screenshotId: string | null } | null;
}) {
  const [dailySummary, setDailySummary] = useState<DailySummary | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(true);
  const [weeklyMetrics, setWeeklyMetrics] = useState<WeeklyPerformanceMetrics | null>(null);
  const [loadingMetrics, setLoadingMetrics] = useState(true);
  const [dailyPerfData, setDailyPerfData] = useState<DailyPerformanceResponse | null>(null);
  const [loadingDailyMetrics, setLoadingDailyMetrics] = useState(true);
  const [slotData, setSlotData] = useState<Record<number, SlotData>>({});
  const [expandedSlot, setExpandedSlot] = useState<number | null>(null);
  const [showFullDescription, setShowFullDescription] = useState(false);
  const [showRoleModal, setShowRoleModal] = useState(false);
  const [localJobDescription, setLocalJobDescription] = useState<string | null>(null);
  const [opsDetails, setOpsDetails] = useState<OpsDetails | null>(null);
  const [monitoringEnabled, setMonitoringEnabled] = useState(va.monitoringEnabled !== false);
  const [togglingMonitoring, setTogglingMonitoring] = useState(false);
  const [monitoringError, setMonitoringError] = useState(false);

  useEffect(() => {
    if (!va.email || !accessToken) return;
    fetch(`${API_BASE_URL}/api/users/ops-details?email=${encodeURIComponent(va.email)}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => setOpsDetails(data?.data ?? null))
      .catch(() => {});
  }, [va.email, accessToken]);

  const meta = va.metadata;
  const name = displayName(va.email, meta);
  const badge = getStatusBadge(va);
  const score = getRiskScore(va);
  const timezone = meta?.shift_time_zone ?? "UTC";
  // When the shared date selector is on "today" (which defaults to the UTC
  // calendar day), resolve it to the VA's LOCAL today so a session running on
  // their local day isn't dropped by a UTC/local mismatch — the "0 hours today
  // during an active session" bug for VAs ahead of UTC (PRODUCT-26048). A
  // specific picked date passes through unchanged. Drives every per-VA fetch
  // below (hours, screenshots, activity), so the whole panel stays on one day.
  const today =
    date === new Date().toISOString().split("T")[0]
      ? localDateInShiftTZ(timezone)
      : date;
  // True when the panel is showing the VA's CURRENT local day. Drives the LIVE
  // badge — must be derived from the VA's local today, not the UTC date, or a VA
  // ahead of UTC loses the badge in their morning (PRODUCT-26048).
  const isTodayView = today === localDateInShiftTZ(timezone);
  const avatarBg = getAvatarColor(name);
  const initials = getInitials(name);
  const needsAttn = isNeedsAttention(badge);

  const now = new Date();
  const localTime = now.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  const estTime = now.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: "America/New_York",
  });
  const pstTime = now.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: "America/Los_Angeles",
  });

  // Client schedule pill
  let clientSchedule: { name: string; start: string; end: string } | null = null;
  if (meta?.client && meta?.shift_start_time && meta?.shift_end_time) {
    clientSchedule = {
      name: meta.client,
      start: meta.shift_start_time,
      end: meta.shift_end_time,
    };
  }

  // Deep-linked evidence: the hour block to auto-expand, valid only while the
  // panel shows the evidence's date. Held in a ref so fetchDailySummary can
  // apply it when it (re)initializes slot state — applying from a separate
  // effect races with that reset (StrictMode's double fetch clobbers it).
  const evidenceLocal = evidence ? evidenceLocalParts(evidence.ts, timezone) : null;
  const evidenceHour = evidenceLocal && evidenceLocal.date === date ? evidenceLocal.hour : null;
  const evidenceHourRef = useRef<number | null>(null);
  evidenceHourRef.current = evidenceHour;

  const handleToggleMonitoring = async () => {
    if (togglingMonitoring) return;
    const next = !monitoringEnabled;
    setTogglingMonitoring(true);
    setMonitoringError(false);
    try {
      await setMonitoring(va.vaId, next);
      setMonitoringEnabled(next);
    } catch {
      setMonitoringError(true);
      setTimeout(() => setMonitoringError(false), 3000);
    } finally {
      setTogglingMonitoring(false);
    }
  };

  const fetchDailySummary = useCallback(async (silent = false) => {
    if (!silent) setLoadingSummary(true);
    try {
      const url = `${API_BASE_URL}/admin/screenshots/daily-summary?va_id=${va.vaId}&date=${today}&timezone=${encodeURIComponent(timezone)}`;
      const res = await fetch(url, {
        headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
      });
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      const json: DailySummary = await res.json();
      setDailySummary(json);
      if (!silent) {
        setSlotData({});
        setExpandedSlot(evidenceHourRef.current);
      }
    } catch {
      if (!silent) setDailySummary(null);
    } finally {
      if (!silent) setLoadingSummary(false);
    }
  }, [va.vaId, today, accessToken, timezone]);

  useEffect(() => {
    fetchDailySummary(false);
    const id = setInterval(() => fetchDailySummary(true), REFRESH_INTERVAL);
    return () => clearInterval(id);
  }, [fetchDailySummary]);

  const weekStart = getWeekDays(today)[0];

  const fetchWeeklyMetrics = useCallback(async (silent = false) => {
    if (!va.vaId || !accessToken) return;
    if (!silent) setLoadingMetrics(true);
    try {
      const r = await fetch(`${API_BASE_URL}/admin/performance?vaId=${va.vaId}&weekStart=${weekStart}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const data = r.ok ? await r.json() : null;
      setWeeklyMetrics(data?.metrics ?? null);
    } catch {
      if (!silent) setWeeklyMetrics(null);
    } finally {
      if (!silent) setLoadingMetrics(false);
    }
  }, [va.vaId, weekStart, accessToken]);

  useEffect(() => {
    fetchWeeklyMetrics(false);
    const id = setInterval(() => fetchWeeklyMetrics(true), REFRESH_INTERVAL);
    return () => clearInterval(id);
  }, [fetchWeeklyMetrics]);

  const fetchDailyMetrics = useCallback(async (silent = false) => {
    if (!va.vaId || !accessToken) return;
    if (!silent) setLoadingDailyMetrics(true);
    try {
      const r = await fetch(`${API_BASE_URL}/admin/performance/daily?vaId=${va.vaId}&date=${today}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      const data: DailyPerformanceResponse | null = r.ok ? await r.json() : null;
      setDailyPerfData(data);
    } catch {
      if (!silent) setDailyPerfData(null);
    } finally {
      if (!silent) setLoadingDailyMetrics(false);
    }
  }, [va.vaId, today, accessToken]);

  useEffect(() => {
    fetchDailyMetrics(false);
    const id = setInterval(() => fetchDailyMetrics(true), REFRESH_INTERVAL);
    return () => clearInterval(id);
  }, [fetchDailyMetrics]);

  // Identity of the (VA, date, timezone) the panel is currently showing.
  // Slot fetches can sit in the limiter queue for a while; a fetch dispatched
  // for the PREVIOUS VA/date must not write its result into the CURRENT
  // panel's slot state (slotData is keyed only by hour). The pre-limiter code
  // had this race too — queueing just widens the window, so guard it.
  const slotEpochRef = useRef("");
  // Key the staleness epoch on the RESOLVED `today` (the date the fetches
  // actually use), not the shared UTC `date` — otherwise a slot request from
  // before local midnight could be accepted into the new day (PRODUCT-26048).
  slotEpochRef.current = `${va.vaId}|${today}|${timezone}`;

  const fetchSlotData = useCallback(
    async (slot: HourSlot) => {
      const epoch = slotEpochRef.current;
      setSlotData((prev) => ({
        ...prev,
        [slot.startHour]: {
          status: "loading",
          screenshots: [],
          avgProductivity: null,
          riskLevel: "no-data",
          riskLabel: "Loading…",
          summaryText: "",
        },
      }));
      await acquireSlotFetchToken();
      try {
        // Dequeued after the panel moved on (VA/date switch): don't waste the
        // request, and definitely don't write stale rows into the new view.
        if (slotEpochRef.current !== epoch) return;
        // One retry: the dominant failure mode is a transient burst-overload
        // rejection (PRODUCT-24410), which succeeds moments later.
        for (let attempt = 0; ; attempt++) {
          try {
            const params = new URLSearchParams({
              va_id: va.vaId,
              start: slot.startISO,
              end: slot.endISO,
              timezone,
              limit: "100",
            });
            const allScreenshots: AdminScreenshot[] = [];
            let offset = 0;
            let hasMore = true;
            while (hasMore) {
              params.set("offset", offset.toString());
              const res = await fetch(
                `${API_BASE_URL}/admin/screenshots?${params}`,
                {
                  headers: accessToken
                    ? { Authorization: `Bearer ${accessToken}` }
                    : {},
                },
              );
              if (!res.ok) throw new Error(`Server returned ${res.status}`);
              const json: AdminScreenshotsResponse = await res.json();
              allScreenshots.push(...json.screenshots);
              hasMore = json.hasNext;
              offset += json.screenshots.length;
            }
            const risk = computeSlotRisk(allScreenshots);
            if (slotEpochRef.current !== epoch) return;
            setSlotData((prev) => ({
              ...prev,
              [slot.startHour]: {
                status: "loaded",
                screenshots: allScreenshots,
                ...risk,
              },
            }));
            break;
          } catch (e) {
            if (slotEpochRef.current !== epoch) return;
            if (attempt === 0) {
              await new Promise((r) => setTimeout(r, 600));
              continue;
            }
            setSlotData((prev) => ({
              ...prev,
              [slot.startHour]: {
                status: "error",
                screenshots: [],
                avgProductivity: null,
                riskLevel: "no-data",
                riskLabel: "Error",
                summaryText: "",
                error: e instanceof Error ? e.message : "Unknown error",
              },
            }));
            break;
          }
        }
      } finally {
        releaseSlotFetchToken();
      }
    },
    [va.vaId, timezone, accessToken],
  );

  const shiftStartHour = parseShiftHour(meta?.shift_start_time);
  const shiftEndHour = parseShiftHour(meta?.shift_end_time);
  const hourSlots = useMemo(
    () =>
      computeHourSlots(
        dailySummary?.startTimestamp ?? null,
        dailySummary?.endTimestamp ?? null,
        today,
        shiftStartHour,
        shiftEndHour,
        timezone,
      ),
    [dailySummary, today, shiftStartHour, shiftEndHour, timezone],
  );

  useEffect(() => {
    hourSlots.forEach((slot) => {
      setSlotData((prev) => {
        const existing = prev[slot.startHour];
        if (existing && existing.status !== "idle") return prev;
        fetchSlotData(slot);
        return prev;
      });
    });
  }, [hourSlots, fetchSlotData]);

  // Scroll to the deep-linked hour block once it exists (expansion itself is
  // applied by fetchDailySummary via evidenceHourRef).
  const scrolledEvidenceRef = useRef<string | null>(null);
  useEffect(() => {
    if (evidenceHour === null || !evidence || loadingSummary) return;
    const key = `${va.vaId}|${evidence.ts}|${evidence.screenshotId ?? ""}`;
    if (scrolledEvidenceRef.current === key) return;
    if (!hourSlots.some((s) => s.startHour === evidenceHour)) return;
    scrolledEvidenceRef.current = key;
    setTimeout(() => {
      document
        .getElementById(`hour-slot-${evidenceHour}`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 300);
  }, [evidenceHour, evidence, loadingSummary, hourSlots, va.vaId]);

  const activityLogLabel = new Date(`${today}T12:00:00`)
    .toLocaleDateString("en-US", {
      weekday: "long",
      month: "short",
      day: "numeric",
    })
    .toUpperCase();

  return (
    <div className="flex-1 min-w-0 overflow-y-auto bg-gray-50">
      {/* ── Header ──────────────────────────────────────────────────── */}
      <div className="bg-white border-b border-gray-200 px-6 py-4">
        <div className="flex items-start justify-between gap-4">
          {/* Left: Avatar + Name + Badges */}
          <div className="flex items-start gap-3 min-w-0">
            <div className="relative shrink-0">
              <div
                className={`w-12 h-12 rounded-full ${avatarBg} flex items-center justify-center`}
              >
                <span className="text-base font-bold text-white">
                  {initials}
                </span>
              </div>
              {va.status === "active" && (
                <div className="absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full bg-emerald-500 border-2 border-white" />
              )}
            </div>

            <div className="min-w-0">
              <div className="flex items-center gap-1.5 mb-1.5">
                <h1 className="text-xl font-bold text-gray-900">{name}</h1>
                {timezoneToFlag(timezone) && (
                  <span className="text-base" title={timezone}>{timezoneToFlag(timezone)}</span>
                )}
                {needsAttn && (
                  <svg
                    className="w-4 h-4 text-amber-500 shrink-0"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
                    <line x1="12" y1="9" x2="12" y2="13" />
                    <line x1="12" y1="17" x2="12.01" y2="17" />
                  </svg>
                )}
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                {meta?.role && (
                  <span className="inline-flex items-center rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-600">
                    {meta.role}
                  </span>
                )}
                <span
                  className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${
                    va.status === "active"
                      ? "bg-emerald-100 text-emerald-700"
                      : va.status === "suspended"
                        ? "bg-amber-100 text-amber-700"
                        : "bg-gray-100 text-gray-500"
                  }`}
                >
                  {va.status === "active"
                    ? "Active"
                    : va.status === "suspended"
                      ? "Suspended"
                      : "Offline"}
                </span>
                {opsDetails?.supervisor?.name && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-600"
                    title={opsDetails.supervisor.email ?? undefined}
                  >
                    <svg
                      className="w-3 h-3"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                    >
                      <path d="M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2" />
                      <circle cx="12" cy="7" r="4" />
                    </svg>
                    {opsDetails.supervisor.name}
                  </span>
                )}
                {needsAttn && (
                  <span
                    className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${badge.className}`}
                  >
                    {badge.label}
                  </span>
                )}
                <span className="text-sm font-bold text-gray-700">
                  {score}/10
                </span>
                <span className="text-gray-200 mx-0.5">·</span>
                <span className="text-xs text-gray-400">{localTime} Local</span>
                <span className="text-xs text-gray-400">{estTime} EST</span>
                <span className="text-xs text-gray-400">{pstTime} PST</span>
              </div>
            </div>
          </div>

          {/* Right: Buttons + Client Schedule */}
          <div className="flex flex-col items-end gap-2 shrink-0">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  window.open("https://tickets.wingcsm.com/", "_blank")
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-medium text-gray-600 hover:bg-gray-50 transition-colors"
              >
                <svg
                  className="w-3.5 h-3.5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6" />
                  <polyline points="15 3 21 3 21 9" />
                  <line x1="10" y1="14" x2="21" y2="3" />
                </svg>
                Create Hubspot Ticket
              </button>
              {opsDetails?.staff_id ? (
                <Link
                  href={`https://employee.getwingapp.com/staffing-resource/viewprofile/${opsDetails.staff_id}`}
                  target="_blank"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-medium text-gray-600 hover:bg-gray-50 transition-colors"
                >
                  <svg
                    className="w-3.5 h-3.5"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                  Global View
                </Link>
              ) : (
                // No Global View profile is linked to this VA (no staff_id from
                // ops-details). Render a disabled control instead of a <Link> to
                // `/viewprofile/` with an empty id, which navigated nowhere
                // (PRODUCT-25072).
                <button
                  type="button"
                  disabled
                  title="No Global View profile is linked to this VA"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-medium text-gray-300 cursor-not-allowed"
                >
                  <svg
                    className="w-3.5 h-3.5"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                  Global View
                </button>
              )}
            </div>

            {clientSchedule && (
              <div className="inline-flex items-center gap-1.5 rounded-full border border-blue-200 bg-blue-50 px-3 py-1 text-xs font-medium text-blue-700">
                <span className="w-1.5 h-1.5 rounded-full bg-blue-500 shrink-0" />
                {clientSchedule.name}
                <span className="text-blue-400 font-normal ml-1">
                  {clientSchedule.start} – {clientSchedule.end}
                </span>
              </div>
            )}
            {opsDetails && opsDetails.assigned_clients.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap">
                {opsDetails.assigned_clients.map((c) => (
                  <span
                    key={c.id}
                    className="inline-flex items-center gap-1 rounded-full border border-violet-200 bg-violet-50 px-2.5 py-0.5 text-xs font-medium text-violet-700"
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-violet-400 shrink-0" />
                    {c.business_name}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ── Week Date Picker ─────────────────────────────────────────── */}
      <WeekDatePicker selectedDate={date} onChange={onDateChange} />

      {/* ── Performance Overview ─────────────────────────────────────── */}
      <PerformanceOverview weeklyMetrics={weeklyMetrics} loading={loadingMetrics} />

      {/* ── Daily Performance Overview ───────────────────────────────── */}
      <DailyPerformanceOverview
        metrics={dailyPerfData?.metrics ?? null}
        punctuality={dailyPerfData?.punctuality ?? null}
        liveSession={dailyPerfData?.liveSession ?? null}
        loading={loadingDailyMetrics}
        date={today}
        isTodayView={isTodayView}
      />

      {/* ── Break Analytics (PRODUCT-25702) ──────────────────────────── */}
      <BreakAnalyticsPanel vaId={va.vaId} />

      {/* ── VA Reports — 3-dot menu submissions (PRODUCT-27087) ──────── */}
      <VaReportsPanel vaId={va.vaId} />

      {/* ── Role Responsibilities ────────────────────────────────────── */}
      <div className="mx-6 mb-4 border border-gray-200 rounded-xl overflow-hidden bg-white">
        <div className="flex items-center justify-between px-5 py-3">
          <div className="flex items-center gap-2">
            <svg
              className="w-4 h-4 text-gray-400"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <rect x="2" y="7" width="20" height="14" rx="2" />
              <path d="M16 21V5a2 2 0 00-2-2h-4a2 2 0 00-2 2v16" />
            </svg>
            <span className="text-xs font-semibold text-gray-700 uppercase tracking-wide">
              Role Responsibilities
            </span>
            <svg
              className="w-3.5 h-3.5 text-gray-300"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M6 9l6 6 6-6" />
            </svg>
          </div>
          <div className="flex items-center gap-2">
            {(role === "admin" || role === "manager") && (
              <div className="flex items-center gap-2">
                <span className={`text-[11px] font-medium ${monitoringEnabled ? "text-emerald-600" : "text-gray-400"}`}>
                  {togglingMonitoring ? "Saving…" : monitoringError ? "Failed — retry" : monitoringEnabled ? "Monitoring ON" : "Monitoring OFF"}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={monitoringEnabled}
                  onClick={handleToggleMonitoring}
                  disabled={togglingMonitoring}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none ${
                    togglingMonitoring ? "opacity-50 cursor-not-allowed" : ""
                  } ${monitoringError ? "bg-red-400" : monitoringEnabled ? "bg-emerald-500" : "bg-gray-300"}`}
                >
                  <span
                    className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow-sm transform transition-transform duration-200 ${
                      monitoringEnabled ? "translate-x-4" : "translate-x-0"
                    }`}
                  />
                </button>
              </div>
            )}
            {(role === "admin" || role === "manager" || role === "supervisor") && (
              <button
                type="button"
                onClick={() => setShowRoleModal(true)}
                className="w-7 h-7 flex items-center justify-center rounded-md text-gray-400 hover:bg-gray-100 transition-colors"
                title="Edit role responsibilities"
              >
                <svg
                  className="w-3.5 h-3.5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7" />
                  <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z" />
                </svg>
              </button>
            )}
          </div>
        </div>
        <div className="px-5 pb-4">
          <p
            className={`text-sm text-gray-600 leading-relaxed ${
              !showFullDescription ? "line-clamp-2" : ""
            }`}
          >
            {localJobDescription ??
              meta?.job_description ??
              "No role responsibilities defined."}
          </p>
          {(localJobDescription ?? meta?.job_description) &&
            (localJobDescription ?? meta?.job_description ?? "").length >
              120 && (
              <button
                type="button"
                onClick={() => setShowFullDescription(!showFullDescription)}
                className="text-xs text-blue-500 hover:text-blue-600 mt-1"
              >
                {showFullDescription ? "Show Less" : "Show More"}
              </button>
            )}
        </div>
      </div>

      {showRoleModal && (
        <RoleResponsibilitiesModal
          va={va}
          accessToken={accessToken}
          onClose={() => setShowRoleModal(false)}
          onSaved={(desc) => {
            setLocalJobDescription(desc);
            setShowRoleModal(false);
          }}
        />
      )}

      {/* ── Activity Log ─────────────────────────────────────────────── */}
      {role === "admin" && (
        <div className="px-6 pb-6">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-xs font-semibold text-gray-400 uppercase tracking-wide">
              Activity Log — {activityLogLabel}
            </h2>
            <button
              type="button"
              onClick={() => fetchDailySummary(false)}
              disabled={loadingSummary}
              className="text-xs text-blue-500 hover:text-blue-600 flex items-center gap-1 transition-colors"
            >
              <svg
                className={`w-3 h-3 ${loadingSummary ? "animate-spin" : ""}`}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
              >
                <path d="M21 12a9 9 0 11-6.219-8.56" />
              </svg>
              Refresh
            </button>
          </div>

          {loadingSummary ? (
            <div className="flex items-center justify-center py-16">
              <div className="w-5 h-5 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
            </div>
          ) : hourSlots.length === 0 ? (
            <div className="flex items-center justify-center py-16">
              <p className="text-sm text-gray-400">
                No activity data available yet
              </p>
            </div>
          ) : (
            <div>
              {hourSlots.map((slot) => (
                <HourActivityCard
                  key={slot.startHour}
                  slot={slot}
                  slotData={slotData[slot.startHour]}
                  isExpanded={expandedSlot === slot.startHour}
                  onToggle={() => setExpandedSlot((prev) => prev === slot.startHour ? null : slot.startHour)}
                  highlightScreenshotId={evidence?.screenshotId ?? null}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── Work Category Analytics ──────────────────────────────────── */}
      <VAAnalyticsSection
        vaId={va.vaId}
        date={today}
        accessToken={accessToken}
        totalWorkSeconds={dailyPerfData?.metrics.totalWorkSeconds ?? null}
      />
    </div>
  );
}

// ── Main Component ──────────────────────────────────────────────────────────

const ALLOWED_ROLES = new Set(["admin", "supervisor", "manager"]);

function VAMonitorView() {
  const { dark, toggle: toggleDark } = useDarkMode();
  const { accessToken, user, signOut, isLoading } = useAuthStore();
  const role = user?.role;
  const [data, setData] = useState<LiveResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedVaId, setSelectedVaId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [selectedDate, setSelectedDate] = useState<string>(
    () => new Date().toISOString().split("T")[0],
  );
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [showInviteNewUserModal, setShowInviteNewUserModal] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<"all" | "online" | "offline" | "at-risk">("all");

  // ── Alert evidence deep-link (?va=&ts=&screenshot=) ─────────────────────
  const searchParams = useSearchParams();
  const evidenceParams = useMemo(() => {
    const va = searchParams.get("va");
    const ts = searchParams.get("ts");
    if (!va || !ts) return null;
    return { va, ts, screenshotId: searchParams.get("screenshot") };
  }, [searchParams]);
  const [rosterNotice, setRosterNotice] = useState(false);
  const appliedDeepLinkRef = useRef<string | null>(null);

  // Today's fleet attendance report keyed by lower-cased email, merged onto the
  // snapshot rows client-side. It carries the "absent" verdict the At Risk tab
  // surfaces (PRODUCT-18698) and the day's real first-start / last-end the
  // roster cards show against the shift on record (PRODUCT-20332). Emails come
  // from two databases, so the key is always lower-cased.
  const [attendanceByEmail, setAttendanceByEmail] = useState<
    Map<string, DailyAttendanceRow>
  >(new Map());

  // VA ids with an unread poaching alert in the last 24h (PRODUCT-24383). /live
  // has no alert data, so the roster learns about poaching the same way it
  // learns about absences: a separate poll merged onto the snapshot rows.
  const [poachingVaIds, setPoachingVaIds] = useState<Set<string>>(new Set());

  const fetchLive = useCallback(async () => {
    try {
      const json: LiveResponse = await getLive();
      setData(json);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to fetch");
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchAttendance = useCallback(async () => {
    try {
      const report = await getDailyAttendance();
      setAttendanceByEmail(
        new Map(report.vas.map((r) => [r.email.toLowerCase(), r])),
      );
    } catch {
      // Non-critical for the live roster view — leave the previous report in
      // place rather than blanking the At Risk tab on a transient failure.
    }
  }, []);

  const fetchPoachingRisk = useCallback(async () => {
    try {
      // Ask the server for unread poaching alerts specifically. Scanning a page
      // of ALL alerts would miss them: prod writes thousands of productivity
      // alerts, so the newest 100 can span only a few hours and a poaching
      // alert older than that would silently never badge the VA.
      const { alerts } = await getAlerts(true, 100, 0, POACHING_ALERT_TYPES);
      const cutoff = Date.now() - POACHING_BADGE_WINDOW_MS;
      setPoachingVaIds(
        new Set(
          alerts
            .filter((a) => new Date(a.createdAt).getTime() >= cutoff)
            .map((a) => a.vaId),
        ),
      );
    } catch {
      // Non-critical for the roster — keep the previous set rather than
      // dropping the badge on a transient failure.
    }
  }, []);

  useEffect(() => {
    fetchAttendance();
    const id = setInterval(fetchAttendance, REFRESH_INTERVAL);
    return () => clearInterval(id);
  }, [fetchAttendance]);

  useEffect(() => {
    fetchPoachingRisk();
    const id = setInterval(fetchPoachingRisk, REFRESH_INTERVAL);
    return () => clearInterval(id);
  }, [fetchPoachingRisk]);

  useEffect(() => {
    fetchLive();
    const id = setInterval(fetchLive, REFRESH_INTERVAL);
    return () => clearInterval(id);
  }, [fetchLive]);

  // Apply the deep-link once per unique alert target: select the VA and jump
  // to the evidence date (in the VA's timezone). The detail panel handles
  // hour-block expansion and screenshot highlighting from `evidence`.
  useEffect(() => {
    if (!evidenceParams || !data) return;
    const key = `${evidenceParams.va}|${evidenceParams.ts}|${evidenceParams.screenshotId ?? ""}`;
    if (appliedDeepLinkRef.current === key) return;
    const target = (data.snapshot ?? []).find((v) => v.vaId === evidenceParams.va);
    if (!target) {
      // Don't mark applied — the VA may appear in a later /live refresh.
      setRosterNotice(true);
      return;
    }
    appliedDeepLinkRef.current = key;
    setRosterNotice(false);
    setSelectedVaId(target.vaId);
    setSelectedDate(
      evidenceLocalParts(evidenceParams.ts, target.metadata?.shift_time_zone ?? "UTC").date,
    );
  }, [evidenceParams, data]);

  const sortedVAs = useMemo(() => {
    // /live is already filtered server-side per caller role (fresh on every
    // request) — re-filtering with the localStorage copy of assistantEmails
    // can only hide VAs the server intentionally returned.
    const rawSnapshots = data?.snapshot ?? [];
    const allSnapshots: VASnapshot[] = rawSnapshots.map((va) => {
      const attendance = attendanceByEmail.get(va.email.toLowerCase()) ?? null;
      const isAbsentToday =
        (attendance?.flags.includes("absent") ?? false) && shiftHasStarted(va);
      const merged: VASnapshot = {
        ...va,
        attendance,
        ...(isAbsentToday ? { isAbsentToday: true } : {}),
      };
      return poachingVaIds.has(va.vaId) ? { ...merged, hasPoachingRisk: true } : merged;
    });
    const q = search.trim().toLowerCase();
    return allSnapshots
      .filter((va) => {
        if (!q) return true;
        const name = displayName(va.email, va.metadata).toLowerCase();
        return (
          name.includes(q) ||
          va.email.toLowerCase().includes(q) ||
          (va.metadata?.client?.toLowerCase().includes(q) ?? false)
        );
      })
      .sort((a, b) => {
        const statusDiff = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
        if (statusDiff !== 0) return statusDiff;
        return displayName(a.email, a.metadata).localeCompare(
          displayName(b.email, b.metadata),
        );
      });
  }, [data, search, attendanceByEmail, poachingVaIds]);

  const needsAttentionVAs = sortedVAs.filter((va) =>
    isNeedsAttention(getStatusBadge(va)),
  );
  const onTrackVAs = sortedVAs.filter(
    (va) => !isNeedsAttention(getStatusBadge(va)),
  );

  // Tab filtering
  const onlineVAs   = sortedVAs.filter((va) => va.status === "active");
  const offlineVAs  = sortedVAs.filter((va) => va.status === "idle" || va.status === "suspended");
  const atRiskVAs   = sortedVAs.filter((va) => isNeedsAttention(getStatusBadge(va)));

  const tabVAs =
    sidebarTab === "online"   ? onlineVAs  :
    sidebarTab === "offline"  ? offlineVAs :
    sidebarTab === "at-risk"  ? atRiskVAs  :
    sortedVAs;

  const tabNeedsAttention = tabVAs.filter((va) => isNeedsAttention(getStatusBadge(va)));
  const tabOnTrack        = tabVAs.filter((va) => !isNeedsAttention(getStatusBadge(va)));

  const selectedVa = sortedVAs.find((va) => va.vaId === selectedVaId) ?? null;
  const supervisorName =
    user?.user_metadata?.name ?? user?.name ?? user?.email ?? "Admin";
  const activeCount = data?.activeCount ?? 0;
  const offlineCount = data?.idleCount ?? 0;

  if (isLoading) {
    return (
      <div className="flex h-screen items-center justify-center bg-gray-50">
        <div className="w-6 h-6 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!role || !ALLOWED_ROLES.has(role)) {
    return (
      <div className="flex h-screen flex-col items-center justify-center bg-gray-50 gap-3">
        <svg
          className="w-12 h-12 text-gray-300"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
        >
          <circle cx="12" cy="12" r="10" />
          <path d="M12 8v4M12 16h.01" />
        </svg>
        <p className="text-sm font-semibold text-gray-700">Access Denied</p>
        <p className="text-xs text-gray-400">
          This dashboard is only available to admins, supervisors, and managers.
        </p>
        <button
          type="button"
          onClick={signOut}
          className="mt-2 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700"
        >
          Sign out
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-screen bg-gray-50 overflow-hidden">
      {/* ── Top Header ──────────────────────────────────────────────── */}
      <TopHeader
        supervisorName={supervisorName}
        role={role}
        activeCount={activeCount}
        flaggedCount={needsAttentionVAs.length}
        offlineCount={offlineCount}
        onSignOut={signOut}
        onSendInvitations={() => setShowInviteModal(true)}
        onInviteNewUser={() => setShowInviteNewUserModal(true)}
        dark={dark}
        onToggleDark={toggleDark}
      />

      {showInviteModal && (
        <InviteModal accessToken={accessToken} onClose={() => setShowInviteModal(false)} />
      )}
      {showInviteNewUserModal && (
        <InviteNewUserModal accessToken={accessToken} onClose={() => setShowInviteNewUserModal(false)} />
      )}

      <DesktopAlertsPrompt />

      {rosterNotice && (
        <div className="bg-amber-50 border-b border-amber-200 px-6 py-2 flex items-center justify-between gap-3">
          <p className="text-xs text-amber-700">
            The VA referenced by this alert is not in your current roster — they may have been
            reassigned. Ask an admin if you need access.
          </p>
          <button
            type="button"
            onClick={() => setRosterNotice(false)}
            className="text-xs font-medium text-amber-500 hover:text-amber-700 shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="flex flex-1 overflow-hidden">
        {/* ── Left Sidebar ──────────────────────────────────────────── */}
        <div className="w-[400px] shrink-0 bg-white border-r border-gray-200 flex flex-col h-full overflow-hidden">
          {/* Search */}
          <div className="px-3 pt-3 pb-2 border-b border-gray-100">
            <div className="relative">
              <svg
                className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <circle cx="11" cy="11" r="8" />
                <path d="m21 21-4.35-4.35" />
              </svg>
              <input
                type="text"
                placeholder="Search..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full pl-8 pr-3 py-2 text-sm rounded-lg border border-gray-200 bg-white text-gray-700 placeholder:text-gray-400 focus:outline-none focus:ring-1 focus:ring-blue-400 focus:border-blue-400"
              />
            </div>
          </div>

          {/* Tabs */}
          <div className="flex border-b border-gray-100 shrink-0">
            {(
              [
                { key: "all",      label: "All",      count: sortedVAs.length },
                { key: "online",   label: "Online",   count: onlineVAs.length },
                { key: "offline",  label: "Offline",  count: offlineVAs.length },
                { key: "at-risk",  label: "At Risk",  count: atRiskVAs.length },
              ] as const
            ).map(({ key, label, count }) => (
              <button
                key={key}
                type="button"
                onClick={() => setSidebarTab(key)}
                className={`flex-1 flex items-center justify-center gap-1 py-2 text-[11px] font-medium border-b-2 transition-colors ${
                  sidebarTab === key
                    ? "border-blue-500 text-blue-600"
                    : "border-transparent text-gray-400 hover:text-gray-600"
                }`}
              >
                {label}
                <span
                  className={`inline-flex items-center justify-center rounded-full px-1.5 min-w-[18px] h-[18px] text-[10px] font-semibold ${
                    sidebarTab === key
                      ? key === "at-risk"
                        ? "bg-red-100 text-red-600"
                        : "bg-blue-100 text-blue-600"
                      : "bg-gray-100 text-gray-400"
                  }`}
                >
                  {count}
                </span>
              </button>
            ))}
          </div>

          {/* VA List */}
          <div className="flex-1 overflow-y-auto">
            {loading ? (
              <div className="flex items-center justify-center py-16">
                <div className="w-5 h-5 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
              </div>
            ) : error ? (
              <div className="flex flex-col items-center justify-center py-16 px-4 text-center">
                <p className="text-sm text-red-500 font-medium">Failed to load</p>
                <p className="text-xs text-gray-400 mt-1">{error}</p>
                <button
                  type="button"
                  onClick={fetchLive}
                  className="mt-2 text-xs text-blue-500 hover:text-blue-600 underline"
                >
                  Retry
                </button>
              </div>
            ) : tabVAs.length === 0 ? (
              <div className="flex items-center justify-center py-16">
                <p className="text-sm text-gray-400 text-center px-4">
                  {search
                    ? "No matching VAs found"
                    : sidebarTab !== "all"
                      ? `No ${sidebarTab} VAs`
                      : role === "admin"
                        ? "No VAs"
                        : "No VAs are assigned to your account"}
                </p>
              </div>
            ) : (
              <>
                {tabNeedsAttention.length > 0 && (
                  <div>
                    <div className="px-3 py-2 bg-gray-50 border-b border-gray-100">
                      <div className="flex items-center gap-1.5">
                        <svg
                          className="w-3.5 h-3.5 text-amber-500"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                        >
                          <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
                          <line x1="12" y1="9" x2="12" y2="13" />
                          <line x1="12" y1="17" x2="12.01" y2="17" />
                        </svg>
                        <span className="text-[11px] font-semibold text-amber-600 uppercase tracking-wide">
                          Needs Attention ({tabNeedsAttention.length})
                        </span>
                      </div>
                    </div>
                    {tabNeedsAttention.map((va) => (
                      <VACard
                        key={va.vaId}
                        va={va}
                        isSelected={selectedVaId === va.vaId}
                        onClick={() => setSelectedVaId(va.vaId)}
                      />
                    ))}
                  </div>
                )}

                {tabOnTrack.length > 0 && (
                  <div>
                    <div className="px-3 py-2 bg-gray-50 border-b border-gray-100">
                      <div className="flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
                        <span className="text-[11px] font-semibold text-emerald-600 uppercase tracking-wide">
                          On Track ({tabOnTrack.length})
                        </span>
                      </div>
                    </div>
                    {tabOnTrack.map((va) => (
                      <VACard
                        key={va.vaId}
                        va={va}
                        isSelected={selectedVaId === va.vaId}
                        onClick={() => setSelectedVaId(va.vaId)}
                      />
                    ))}
                  </div>
                )}
              </>
            )}
          </div>

          {/* Invite Section */}
          <InviteSection accessToken={accessToken} />
        </div>

        {/* ── Right Panel ───────────────────────────────────────────── */}
        {selectedVa ? (
          <VADetailPanel
            va={selectedVa}
            accessToken={accessToken}
            date={selectedDate}
            role={role}
            onDateChange={setSelectedDate}
            evidence={
              evidenceParams && selectedVa.vaId === evidenceParams.va
                ? { ts: evidenceParams.ts, screenshotId: evidenceParams.screenshotId }
                : null
            }
          />
        ) : (
          <div className="flex-1 flex items-center justify-center bg-gray-50">
            <div className="text-center">
              <svg
                className="w-12 h-12 text-gray-200 mx-auto mb-3"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
              >
                <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M23 21v-2a4 4 0 00-3-3.87" />
                <path d="M16 3.13a4 4 0 010 7.75" />
              </svg>
              <p className="text-sm text-gray-400 font-medium">
                Select a VA from the sidebar
              </p>
              <p className="text-xs text-gray-300 mt-1">
                to view real-time activity details
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// useSearchParams (alert evidence deep-links) requires a Suspense boundary
// so Next.js can prerender the route shell.
export default function DashboardPage() {
  return (
    <Suspense
      fallback={
        <div className="flex h-screen items-center justify-center bg-gray-50">
          <div className="w-6 h-6 border-2 border-blue-500 border-t-transparent rounded-full animate-spin" />
        </div>
      }
    >
      <VAMonitorView />
    </Suspense>
  );
}
