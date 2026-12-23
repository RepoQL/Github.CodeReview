/**
 * The reports action: bring a change's coverage and SARIF reports to the rql the setup action serves, from a
 * workflow's artifact for the same head or from files in this job. It never stops the review over a report.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { DefaultArtifactClient } from "@actions/artifact";
import * as core from "@actions/core";

import { githubFromEnvironment } from "../github-client.js";
import {
  type ReportEntry,
  type ReportKind,
  type Reports,
  EARLIER_REPORTS_SQL,
  absoluteIn,
  changedCoverage,
  clearingReport,
  earlierReports,
  importEntry,
  importUri,
  matchReports,
  waitForArtifact,
} from "../reports.js";
import { repository, run, sleep } from "./common.js";

/** Fetch the artifact for the head under review; return where it landed, or why it did not. */
async function fetchArtifact(
  environ: NodeJS.ProcessEnv,
  token: string,
  workflow: string,
  artifact: string,
  waitMinutes: number,
): Promise<{ base: string } | { missing: string }> {
  const repo = repository(environ);
  const found = await waitForArtifact(githubFromEnvironment(environ, token), repo.full, workflow, environ.REVIEW_HEAD_SHA ?? "", artifact, waitMinutes, {
    now: () => Date.now(),
    sleep,
    log: (line) => core.info(line),
  });
  if ("missing" in found) return found;
  // Beside the review's folder, not in it: only the reports are read, and the rest of the artifact is not published.
  const base = join(environ.RUNNER_TEMP ?? "/tmp", "review-reports");
  rmSync(base, { recursive: true, force: true });
  mkdirSync(base, { recursive: true });
  await new DefaultArtifactClient().downloadArtifact(found.artifactId, {
    path: base,
    findBy: { token, workflowRunId: found.runId, repositoryOwner: repo.owner, repositoryName: repo.name },
  });
  return { base };
}

/**
 * Clear the reports an earlier review left in a kept index, so nothing stale can overrule this commit's, or stand
 * when this commit has none. Done first, so every way this action can end leaves only this commit's reports.
 */
async function clearEarlier(rql: string, workspace: string, temp: string): Promise<ReportEntry[]> {
  const listed = await run(rql, ["query", EARLIER_REPORTS_SQL, "--jsonl"], { cwd: workspace });
  const failure = (kind: ReportKind, file: string, summary: string): ReportEntry => ({ kind, file, status: "failed", summary });
  if (listed.code !== 0) return [failure("coverage", "earlier reports", "they could not be listed, so they may still show in coverage or lint")];
  const entries: ReportEntry[] = [];
  for (const [index, earlier] of earlierReports(listed.stdout).entries()) {
    const file = join(temp, `clear-${index}.${earlier.kind === "coverage" ? "info" : "sarif"}`);
    writeFileSync(file, clearingReport(earlier));
    const ran = await run(rql, ["import", importUri(earlier.kind, file, earlier.name, 0, 1)], { cwd: workspace });
    if (ran.code === 0) core.info(`Cleared the earlier ${earlier.kind} report ${earlier.name}.`);
    else entries.push(failure(earlier.kind, `the earlier report ${earlier.name}`, "it could not be cleared, so it may still show in coverage or lint"));
  }
  return entries;
}

/** The files this change touches, or null when git cannot say and the report is imported whole. */
async function changedFiles(workspace: string, baseRef: string): Promise<Set<string> | null> {
  const diff = await run("git", ["diff", "--name-only", "--diff-filter=d", `origin/${baseRef}...HEAD`], { cwd: workspace });
  return diff.code === 0 ? new Set(diff.stdout.split("\n").map((line) => line.trim()).filter(Boolean)) : null;
}

async function importAll(
  rql: string,
  workspace: string,
  base: string,
  kind: ReportKind,
  patterns: string,
  suite: string,
  changed: Set<string> | null,
  temp: string,
): Promise<ReportEntry[]> {
  const files = matchReports(base, patterns);
  const entries: ReportEntry[] = [];
  for (const [index, file] of files.entries()) {
    let absolute = absoluteIn(base, file);
    if (kind === "coverage" && changed) {
      const cut = changedCoverage(readFileSync(absolute, "utf8"), changed);
      if (cut && cut.kept === 0) {
        core.info(`coverage ${file}: none of the changed files are in it.`);
        entries.push({ kind, file, status: "unresolved", summary: "none of the changed files are in it" });
        continue;
      }
      if (cut) {
        absolute = join(temp, `${index}-${basename(file)}`);
        writeFileSync(absolute, cut.text);
        core.info(`coverage ${file}: kept ${cut.kept} entries for the changed files.`);
      }
    }
    const uri = importUri(kind, absolute, suite, index, files.length);
    const ran = await run(rql, ["import", uri], { cwd: workspace });
    const entry = importEntry(kind, file, ran.code, ran.stdout + ran.stderr);
    core.info(`${kind} ${file}: ${entry.status}: ${entry.summary}`);
    entries.push(entry);
  }
  return entries;
}

export async function reportsAction(environ: NodeJS.ProcessEnv = process.env): Promise<void> {
  const rql = environ.REVIEW_RQL;
  if (!environ.REVIEW_PR || !rql) {
    throw new Error("Run the RepoQL review setup action earlier in this job: the reports action imports into the rql it serves.");
  }
  const coverage = core.getInput("coverage");
  const sarif = core.getInput("sarif");
  const clearOnly = core.getInput("clear-only") === "true";
  if (clearOnly && (coverage.trim() || sarif.trim())) throw new Error("clear-only imports nothing: give the reports action clear-only, or a coverage or sarif pattern.");
  if (!clearOnly && !coverage.trim() && !sarif.trim()) throw new Error("Name the reports to import: give the reports action a coverage or a sarif pattern.");
  const workflow = core.getInput("workflow");
  const artifact = core.getInput("artifact");
  if (Boolean(workflow) !== Boolean(artifact)) throw new Error("The reports action takes workflow and artifact together, or neither for files in this job.");

  const workspace = environ.REVIEW_WORKSPACE || environ.GITHUB_WORKSPACE || process.cwd();
  const reports: Reports = { source: workflow ? `${workflow} on this commit` : "this job", entries: [], missing: null };
  const temp = join(environ.RUNNER_TEMP ?? "/tmp", "review-reports-cut");
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { recursive: true });
  // With no host serving the checkout, any rql command here would start one, which is not this job's verified host.
  if (environ.REVIEW_HOST_FAILED) reports.missing = "rql did not start for this review, so no report was imported, and the reports an earlier review left in a kept index could not be cleared: ignore coverage and lint in an index you recover";
  else try {
    reports.entries.push(...(await clearEarlier(rql, workspace, temp)));
    let base = workspace;
    if (workflow && !clearOnly) {
      const fetched = await core.group("Find the reports", () =>
        fetchArtifact(environ, core.getInput("token"), workflow, artifact, Number(core.getInput("wait-minutes") || "20")));
      if ("missing" in fetched) reports.missing = fetched.missing;
      else base = fetched.base;
    }
    if (!clearOnly && !reports.missing) {
      const suite = core.getInput("suite") || "ci";
      const changed = core.getInput("changed-files-only") !== "false" ? await changedFiles(workspace, environ.REVIEW_BASE_REF ?? "") : null;
      reports.entries.push(...(await importAll(rql, workspace, base, "coverage", coverage, suite, changed, temp)));
      reports.entries.push(...(await importAll(rql, workspace, base, "sarif", sarif, suite, null, temp)));
      if (!reports.entries.some((entry) => !entry.file.includes("earlier report"))) reports.missing = `no file matched the coverage or sarif patterns in ${workflow ? artifact : "the checkout"}`;
    }
  } catch (error) {
    reports.missing = `the reports could not be fetched: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (reports.missing) core.warning(`No reports for this review: ${reports.missing}.`);

  const imported = reports.entries.filter((entry) => entry.status === "imported").length;
  core.setOutput("imported", String(imported));
  // Read by the review action, so a workflow wires nothing between the two.
  const path = join(environ.RUNNER_TEMP ?? "/tmp", "review", "reports.json");
  mkdirSync(join(environ.RUNNER_TEMP ?? "/tmp", "review"), { recursive: true });
  writeFileSync(path, `${JSON.stringify(reports, null, 2)}\n`);
  core.exportVariable("REVIEW_REPORTS", path);
}
