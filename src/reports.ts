/**
 * Find a change's coverage and SARIF reports, import them into rql, and say what the review stands on.
 *
 * A report is a fact about one tree's lines, so only the run for the head under review is ever read. A report that
 * cannot be had never stops a review: the review goes on without it and says so.
 */

import { globSync } from "node:fs";
import { resolve } from "node:path";

import type { GitHub } from "./github-client.js";

export type ReportKind = "coverage" | "sarif";

export interface ReportEntry {
  kind: ReportKind;
  /** The report, relative to where it was found. */
  file: string;
  status: "imported" | "unresolved" | "failed";
  /** rql's own one-line summary, or why it failed. */
  summary: string;
}

export interface Reports {
  /** Where the reports came from, for a reader. */
  source: string;
  entries: ReportEntry[];
  /** Why reports that were asked for are not here, or null. */
  missing: string | null;
}

interface Run {
  id: number;
  status: string;
  conclusion: string | null;
  created_at: string;
}

interface Artifact {
  id: number;
  name: string;
  expired: boolean;
}

export interface Found {
  runId: number;
  artifactId: number;
}

export interface Waiter {
  now: () => number;
  sleep: (milliseconds: number) => Promise<unknown>;
  log: (line: string) => void;
}

const POLL_MS = 30_000;

/**
 * Wait, up to a deadline, for the named workflow's newest run on this head to hold the artifact. An artifact can be
 * read as soon as it is uploaded, so the run need not have finished; a failed run can still hold its reports.
 */
export async function waitForArtifact(
  github: GitHub,
  repo: string,
  workflow: string,
  head: string,
  artifact: string,
  waitMinutes: number,
  waiter: Waiter,
): Promise<Found | { missing: string }> {
  const deadline = waiter.now() + waitMinutes * 60_000;
  const path = `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?head_sha=${head}&per_page=20`;
  for (;;) {
    const response = await github.request("GET", path);
    if (response.status === 404) return { missing: `there is no workflow named ${workflow}` };
    const runs = response.ok ? ((response.data as { workflow_runs?: Run[] }).workflow_runs ?? []) : [];
    const newest = [...runs].sort((a, b) => a.created_at.localeCompare(b.created_at)).pop();
    if (newest) {
      const listed = (await github.paginate(`repos/${repo}/actions/runs/${newest.id}/artifacts?per_page=100`, "artifacts")) as Artifact[];
      const held = listed.find((candidate) => candidate.name === artifact && !candidate.expired);
      if (held) return { runId: newest.id, artifactId: held.id };
      if (newest.status === "completed") {
        return { missing: `${workflow} finished (${newest.conclusion ?? "no conclusion"}) on this commit without an artifact named ${artifact}` };
      }
    }
    if (waiter.now() >= deadline) {
      return {
        missing: newest
          ? `${workflow} had not produced ${artifact} after ${waitMinutes} minutes`
          : `${workflow} had not started on this commit after ${waitMinutes} minutes`,
      };
    }
    waiter.log(newest ? `Waiting for ${artifact} from ${workflow} run ${newest.id}.` : `Waiting for ${workflow} to start on this commit.`);
    await waiter.sleep(POLL_MS);
  }
}

/** The files under base that match the patterns, sorted, one pattern per line. A dependency's reports are not the change's. */
export function matchReports(base: string, patterns: string): string[] {
  const lines = patterns.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const files = lines.flatMap((pattern) => globSync(pattern, { cwd: base }).map(String));
  return [...new Set(files)].filter((file) => !file.split(/[\\/]/).includes("node_modules")).sort();
}

/**
 * The URI that imports a report. rql replaces a source's earlier findings when it is imported again, so when one
 * suite would hold several coverage files, each is named apart or the last would erase the rest.
 */
export function importUri(kind: ReportKind, absolute: string, suite: string, index: number, count: number): string {
  const path = encodeURI(absolute);
  if (kind === "sarif") return `sarif://${path}`;
  const name = count > 1 ? `${suite}-${index + 1}` : suite;
  return `coverage://${path}?suite=${encodeURIComponent(name)}`;
}

/** Every report source in the index, as `rql query --jsonl` answers it. */
export const EARLIER_REPORTS_SQL =
  "SELECT DISTINCT kind, source FROM Annotations WHERE kind IN ('coverage', 'lint') ORDER BY kind, source";

export interface EarlierReport {
  kind: ReportKind;
  /** The coverage suite, or the SARIF tool. */
  name: string;
}

export function earlierReports(jsonl: string): EarlierReport[] {
  const earlier: EarlierReport[] = [];
  for (const line of jsonl.split(/\r?\n/)) {
    let row: { kind?: unknown; source?: unknown };
    try {
      row = JSON.parse(line) as typeof row;
    } catch {
      continue;
    }
    if (typeof row?.source !== "string" || !row.source) continue;
    if (row.kind === "coverage") earlier.push({ kind: "coverage", name: row.source.replace(/^coverage:/, "") });
    else if (row.kind === "lint") earlier.push({ kind: "sarif", name: row.source });
  }
  return earlier;
}

/**
 * A report that replaces an earlier one and says nothing of any real file. rql has no way to remove a report, and
 * importing a source again replaces it: a scan with no results expires a tool's findings, and coverage, which refuses
 * an empty report, is replaced by one line of a file that does not exist.
 */
export function clearingReport(earlier: EarlierReport): string {
  if (earlier.kind === "coverage") return "SF:.review-agent/no-report\nDA:1,0\nend_of_record\n";
  return JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: earlier.name } }, results: [] }] });
}

/**
 * Whether a path a report names may be one of the changed files. A report may hold a build machine's absolute path,
 * or a path relative to a source root, so a path counts when it ends with a changed file or a changed file ends with
 * it. A file kept wrongly costs little, and a changed file cut wrongly loses what the review came for.
 */
export function isChanged(reported: string, changed: ReadonlySet<string>): boolean {
  const path = reported.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!path) return false;
  if (changed.has(path)) return true;
  for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
    if (changed.has(path.slice(slash + 1))) return true;
  }
  for (const file of changed) if (file.endsWith(`/${path}`)) return true;
  return false;
}

/**
 * Keep only the changed files of a coverage report: a review reads coverage on the lines it changes, and a whole
 * repository's report is slow to import, or too large to. Cobertura and LCOV can be cut; another format comes back
 * as null and is imported whole.
 */
export function changedCoverage(text: string, changed: ReadonlySet<string>): { text: string; kept: number } | null {
  let kept = 0;
  if (/<coverage[\s>]/.test(text) && /<class[\s>]/.test(text)) {
    const cut = text.replace(/<class\b[^>]*?\bfilename="([^"]*)"[^>]*?(?:\/>|>[\s\S]*?<\/class>)\s*/g, (whole, file: string) => {
      if (!isChanged(file, changed)) return "";
      kept += 1;
      return whole;
    });
    return { text: cut, kept };
  }
  if (/^SF:/m.test(text) && /^end_of_record/m.test(text)) {
    const records = text.split(/^end_of_record[ \t]*\r?\n?/m).filter((record) => record.trim());
    const held = records.filter((record) => {
      const file = /^SF:(.*)$/m.exec(record)?.[1]?.trim();
      return file !== undefined && isChanged(file, changed);
    });
    kept = held.length;
    return { text: held.map((record) => `${record}end_of_record\n`).join(""), kept };
  }
  return null;
}

/** Read one `rql import`: a report that resolved to no file of this checkout does not describe it. */
export function importEntry(kind: ReportKind, file: string, code: number, output: string): ReportEntry {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const first = (lines[0] ?? "").replace(/^Imported /, "");
  // The first line is rql's refusal; a database error goes on to suggest settings and a link.
  if (code !== 0) return { kind, file, status: "failed", summary: lines[0] ?? `rql import exited ${code}` };
  let resolved = 0;
  let unresolved = 0;
  for (const line of lines) {
    const counts = /(\d+) resolved to indexed files, (\d+) unresolved/.exec(line);
    if (counts) {
      resolved += Number(counts[1]);
      unresolved += Number(counts[2]);
    }
  }
  if (resolved === 0 && unresolved > 0) return { kind, file, status: "unresolved", summary: "none of its paths are in this checkout" };
  return { kind, file, status: "imported", summary: first };
}

export function absoluteIn(base: string, file: string): string {
  return resolve(base, file);
}

const usable = (reports: Reports) => reports.entries.filter((entry) => entry.status === "imported");

/** What the reviewer is told about the reports, or nothing when none were asked for. */
export function reportsPrompt(reports: Reports | null): string {
  if (!reports) return "";
  const parts: string[] = [];
  const imported = usable(reports);
  if (imported.length) {
    parts.push(`Reports for this change, from ${reports.source}, are imported into RepoQL:`);
    for (const entry of imported) parts.push(`  ${entry.kind}: ${entry.summary}`);
    parts.push("They describe this change, and may have been produced on it merged with its base.");
  }
  if (imported.some((entry) => entry.kind === "coverage")) {
    parts.push(
      "",
      "Coverage is imported for the files this change touches. Read it line by line on each one with",
      "`read(<file> => coverage: content)`: a plain",
      "`=> coverage` answers per symbol, and calls a symbol covered when any line of it ran. Hold new or changed",
      "lines that no test ran against what the change claims. A file with no coverage data is unknown, not",
      "uncovered, because a run may have covered only part of the repository.",
    );
  }
  if (imported.some((entry) => entry.kind === "sarif")) {
    parts.push(
      "",
      "Read scanner findings on the changed files with `read(<file> => lint)`. A finding is a lead, not proof:",
      "establish it against the code before you raise it, and leave findings the change did not touch alone.",
    );
  }
  const gaps = [...(reports.missing ? [reports.missing] : []), ...reports.entries.filter((entry) => entry.status !== "imported").map(gap)];
  if (gaps.length) {
    parts.push("", "Reports that were asked for are not available, so list them under what you did not check:");
    for (const text of gaps) parts.push(`  ${text}`);
  }
  return parts.join("\n").trim();
}

function gap(entry: ReportEntry): string {
  return `${entry.file}: ${entry.summary}`;
}

/** What the review says it stood on: one short line per report, and why any is absent. */
export function reportsSight(reports: Reports | null): string[] {
  if (!reports) return [];
  return [
    ...usable(reports).map((entry) => entry.summary),
    ...reports.entries.filter((entry) => entry.status !== "imported").map((entry) => `no report from ${gap(entry)}`),
    ...(reports.missing ? [`no reports: ${reports.missing}`] : []),
  ];
}
