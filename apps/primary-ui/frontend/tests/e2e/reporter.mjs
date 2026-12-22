/**
 * UX-first E2E Scorecard & Bullshit Reporter.
 *
 * Scores every journey on two primary UX dimensions:
 *   1. Speed    — first meaningful paint, warm-reload instant paint (no spinner flash),
 *                 click-to-response latency, API request efficiency.
 *   2. Easiness — click budget, visible form field load, required typing, absence of jargon/dead-ends.
 *
 * Any violation emits a concrete `bullshit` flag so slow, noisy, or over-complicated UX is
 * highlighted immediately instead of hidden behind green smoke checks.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const SEVERITY_PENALTY = {
  critical: 35,
  high: 20,
  medium: 10,
  low: 4,
};

const SPEED_CODES = new Set([
  "SLOW_LOAD",
  "SLOW_INTERACTION",
  "LAGGY_INTERACTION",
  "SPINNER_FLASH_ON_RELOAD",
  "SLOW_WARM_RELOAD",
  "LONG_SPINNER",
  "REDUNDANT_REQUESTS",
  "WATERFALL_BLOAT",
]);

const EASINESS_CODES = new Set([
  "TOO_MANY_FIELDS",
  "CHOICE_OVERLOAD",
  "DEV_JARGON_IN_COPY",
  "REPETITIVE_COPY",
  "RAW_MARKDOWN_SYNTAX",
  "DISTRACTING_CHROME",
  "BROKEN_IMAGE",
  "UNLABELED_BUTTON",
  "EXCESSIVE_CLICKS",
  "EXCESSIVE_TYPING",
  "JARGON_EXPOSED",
  "EXTRA_GATE_SCREEN",
  "MISSING_CLI_DETECTION",
  "RAW_INPUT_FOR_PICKER",
  "UNLABELED_INPUT",
  "DEAD_END_UI",
  "DEAD_END_EMPTY_STATE",
  "NO_ERROR_RECOVERY",
  "HORIZONTAL_OVERFLOW",
  "MOBILE_OVERFLOW",
  "TINY_TOUCH_TARGET",
  "OFFSCREEN_CTA",
  "NO_PRESET_MATCH_DUMP",
]);

export function gradeFor(score) {
  if (score >= 92) return "A";
  if (score >= 82) return "B";
  if (score >= 70) return "C";
  if (score >= 55) return "D";
  return "F";
}

export function scoreJourney(result) {
  let speed = 100;
  let easiness = 100;

  for (const flag of result.flags) {
    const penalty = SEVERITY_PENALTY[flag.severity] ?? 10;
    if (SPEED_CODES.has(flag.code)) {
      speed -= penalty;
    } else if (EASINESS_CODES.has(flag.code)) {
      easiness -= penalty;
    } else {
      // Errors / runtime failures hurt both UX dimensions.
      speed -= Math.ceil(penalty / 2);
      easiness -= penalty;
    }
  }

  speed = Math.max(0, Math.min(100, speed));
  easiness = Math.max(0, Math.min(100, easiness));
  const overall = Math.round(speed * 0.5 + easiness * 0.5);

  return {
    speed,
    speedGrade: gradeFor(speed),
    easiness,
    easinessGrade: gradeFor(easiness),
    overall,
    overallGrade: gradeFor(overall),
  };
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
};

function colorGrade(grade, useColor) {
  if (!useColor) return grade;
  if (grade === "A") return `${ANSI.green}${ANSI.bold}${grade}${ANSI.reset}`;
  if (grade === "B") return `${ANSI.cyan}${ANSI.bold}${grade}${ANSI.reset}`;
  if (grade === "C") return `${ANSI.yellow}${ANSI.bold}${grade}${ANSI.reset}`;
  return `${ANSI.red}${ANSI.bold}${grade}${ANSI.reset}`;
}

function colorSeverity(severity, useColor) {
  const tag = severity.toUpperCase().padEnd(8);
  if (!useColor) return `[${tag}]`;
  if (severity === "critical") return `${ANSI.red}${ANSI.bold}[${tag}]${ANSI.reset}`;
  if (severity === "high") return `${ANSI.red}[${tag}]${ANSI.reset}`;
  if (severity === "medium") return `${ANSI.yellow}[${tag}]${ANSI.reset}`;
  return `${ANSI.dim}[${tag}]${ANSI.reset}`;
}

function fmtMs(value) {
  if (value === null || value === undefined) return "—";
  return `${Math.round(value)}ms`;
}

export function printScorecard(results, { mode = "fixture", origin = "", color = process.stdout.isTTY } = {}) {
  const scored = results.map((r) => ({ ...r, score: scoreJourney(r) }));
  const totalFlags = scored.reduce((sum, r) => sum + r.flags.length, 0);
  const criticalCount = scored.reduce(
    (sum, r) => sum + r.flags.filter((f) => f.severity === "critical").length,
    0,
  );
  const highCount = scored.reduce(
    (sum, r) => sum + r.flags.filter((f) => f.severity === "high").length,
    0,
  );
  const avgSpeed = scored.length
    ? Math.round(scored.reduce((s, r) => s + r.score.speed, 0) / scored.length)
    : 100;
  const avgEasiness = scored.length
    ? Math.round(scored.reduce((s, r) => s + r.score.easiness, 0) / scored.length)
    : 100;
  const avgOverall = Math.round((avgSpeed + avgEasiness) / 2);

  const b = (text) => (color ? `${ANSI.bold}${text}${ANSI.reset}` : text);
  const dim = (text) => (color ? `${ANSI.dim}${text}${ANSI.reset}` : text);

  console.log("");
  console.log(b("══════════════════════════════════════════════════════════════════════════════"));
  console.log(b(`  ADI WEB PLATFORM — UX E2E SCORECARD & BULLSHIT REPORT  (${mode})`));
  if (origin) console.log(dim(`  Target: ${origin}`));
  console.log(b("══════════════════════════════════════════════════════════════════════════════"));
  console.log(
    `  Overall: ${colorGrade(gradeFor(avgOverall), color)} (${avgOverall}/100)   ` +
      `Speed: ${colorGrade(gradeFor(avgSpeed), color)} (${avgSpeed})   ` +
      `Easiness: ${colorGrade(gradeFor(avgEasiness), color)} (${avgEasiness})   ` +
      `Bullshit flags: ${totalFlags} (${criticalCount} critical, ${highCount} high)`,
  );
  console.log("──────────────────────────────────────────────────────────────────────────────");

  for (const r of scored) {
    const status = r.failed
      ? color
        ? `${ANSI.red}${ANSI.bold}FAIL${ANSI.reset}`
        : "FAIL"
      : r.flags.some((f) => f.severity === "critical" || f.severity === "high")
        ? color
          ? `${ANSI.yellow}${ANSI.bold}WARN${ANSI.reset}`
          : "WARN"
        : color
          ? `${ANSI.green}${ANSI.bold}PASS${ANSI.reset}`
          : "PASS";

    const m = r.metrics;
    const clickText =
      r.budgets.maxClicks !== undefined
        ? `${m.clicks}/${r.budgets.maxClicks} clicks`
        : `${m.clicks} clicks`;
    const fieldText =
      m.maxVisibleFields !== undefined
        ? r.budgets.maxFields !== undefined
          ? `${m.maxVisibleFields}/${r.budgets.maxFields} fields`
          : `${m.maxVisibleFields} fields`
        : "—";
    const reloadText =
      m.warmReloadInstant === true
        ? "warm:instant"
        : m.warmReloadInstant === false
          ? "warm:FLASH!"
          : "";

    console.log(
      `  ${status} ${b(r.name)}  ` +
        `[Speed ${colorGrade(r.score.speedGrade, color)} ${r.score.speed} | ` +
        `Ease ${colorGrade(r.score.easinessGrade, color)} ${r.score.easiness}]`,
    );
    console.log(
      dim(
        `       paint:${fmtMs(m.firstPaintMs)}  maxClick:${fmtMs(m.maxInteractionMs)}  ` +
          `${clickText}  ${fieldText}  typed:${m.typedFields}  reqs:${m.apiRequests}` +
          (reloadText ? `  ${reloadText}` : ""),
      ),
    );
    if (r.error) {
      console.log(`       ${color ? ANSI.red : ""}✖ ${r.error}${color ? ANSI.reset : ""}`);
    }
    for (const flag of r.flags) {
      console.log(
        `       🚩 ${colorSeverity(flag.severity, color)} ${b(flag.code)}: ${flag.message}` +
          (flag.evidence ? dim(` (${flag.evidence})`) : ""),
      );
    }
  }

  // Aggregate top recurring bullshit across all journeys so priorities stand out immediately.
  if (totalFlags > 0) {
    const byCode = new Map();
    for (const r of scored) {
      for (const f of r.flags) {
        const entry = byCode.get(f.code) ?? {
          code: f.code,
          count: 0,
          maxSeverity: f.severity,
          journeys: [],
        };
        entry.count += 1;
        if (
          (SEVERITY_PENALTY[f.severity] ?? 0) > (SEVERITY_PENALTY[entry.maxSeverity] ?? 0)
        ) {
          entry.maxSeverity = f.severity;
        }
        if (!entry.journeys.includes(r.name)) entry.journeys.push(r.name);
        byCode.set(f.code, entry);
      }
    }
    const ranked = [...byCode.values()].sort(
      (a, b) =>
        (SEVERITY_PENALTY[b.maxSeverity] ?? 0) - (SEVERITY_PENALTY[a.maxSeverity] ?? 0) ||
        b.count - a.count,
    );
    console.log("──────────────────────────────────────────────────────────────────────────────");
    console.log(b("  TOP UX BULLSHIT PRIORITIES"));
    for (const item of ranked.slice(0, 8)) {
      console.log(
        `  • ${colorSeverity(item.maxSeverity, color)} ${b(item.code)} (${item.count}x) — ${dim(item.journeys.slice(0, 3).join(", ") + (item.journeys.length > 3 ? `, +${item.journeys.length - 3} more` : ""))}`,
      );
    }
  }

  console.log(b("══════════════════════════════════════════════════════════════════════════════"));
  console.log("");

  return {
    summary: {
      mode,
      origin,
      journeys: scored.length,
      failed: scored.filter((r) => r.failed).length,
      avgSpeed,
      avgEasiness,
      avgOverall,
      grade: gradeFor(avgOverall),
      totalFlags,
      criticalCount,
      highCount,
    },
    journeys: scored,
  };
}

export function renderMarkdownReport(report) {
  const { summary, journeys } = report;
  const lines = [
    `# ADI Web Platform — UX E2E Report`,
    "",
    `- **Mode**: \`${summary.mode}\` (\`${summary.origin}\`)`,
    `- **Overall Grade**: **${summary.grade}** (${summary.avgOverall}/100) — Speed **${summary.avgSpeed}**, Easiness **${summary.avgEasiness}**`,
    `- **Bullshit Flags**: ${summary.totalFlags} total (${summary.criticalCount} critical, ${summary.highCount} high)`,
    "",
    `| Journey | Status | Speed | Easiness | Paint | Max Click | Clicks | Fields | Flags |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
  ];

  for (const r of journeys) {
    const status = r.failed ? "FAIL" : r.flags.length ? "WARN" : "PASS";
    const m = r.metrics;
    lines.push(
      `| ${r.name} | ${status} | ${r.score.speedGrade} (${r.score.speed}) | ${r.score.easinessGrade} (${r.score.easiness}) | ${fmtMs(m.firstPaintMs)} | ${fmtMs(m.maxInteractionMs)} | ${m.clicks}${r.budgets.maxClicks !== undefined ? `/${r.budgets.maxClicks}` : ""} | ${m.maxVisibleFields ?? "—"}${r.budgets.maxFields !== undefined ? `/${r.budgets.maxFields}` : ""} | ${r.flags.length} |`,
    );
  }

  const allFlags = journeys.flatMap((r) => r.flags.map((f) => ({ journey: r.name, ...f })));
  if (allFlags.length > 0) {
    lines.push("", "## Highlighted UX Bullshit", "");
    for (const f of allFlags) {
      lines.push(
        `- **[${f.severity.toUpperCase()}] \`${f.code}\`** (_${f.journey}_): ${f.message}${f.evidence ? ` — \`${f.evidence}\`` : ""}`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

export async function writeReports(reportDir, report) {
  if (!reportDir) return;
  await mkdir(reportDir, { recursive: true });
  await writeFile(resolve(reportDir, "ux-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(resolve(reportDir, "ux-report.md"), renderMarkdownReport(report));
}
