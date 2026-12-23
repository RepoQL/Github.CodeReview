import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { fill, prompts } from "../src/job.js";
import { render } from "../src/render.js";
import { type Reports, changedCoverage, clearingReport, earlierReports, importEntry, importUri, isChanged, matchReports, reportsPrompt, reportsSight, waitForArtifact } from "../src/reports.js";
import { FakeGitHub } from "./fake-github.js";

const PACK = join(import.meta.dirname, "..");
const fixture = (name: string) => JSON.parse(readFileSync(join(PACK, "fixtures", name), "utf8"));

const RUNS = "repos/O/R/actions/workflows/ci.yml/runs?head_sha=abc&per_page=20";

/** A clock that moves only when the code under test sleeps. */
function clock() {
  let time = 0;
  const slept: number[] = [];
  return {
    slept,
    now: () => time,
    sleep: async (milliseconds: number) => {
      slept.push(milliseconds);
      time += milliseconds;
    },
    log: () => {},
  };
}

function github(steps: { runs: object[]; artifacts?: object[] }[]) {
  let step = 0;
  return new FakeGitHub(({ path }) => {
    const current = steps[Math.min(step, steps.length - 1)]!;
    if (path === RUNS) return { data: { workflow_runs: current.runs } };
    if (path.includes("/artifacts")) {
      step += 1;
      return { data: { artifacts: current.artifacts ?? [] } };
    }
    return undefined;
  });
}

const run = (id: number, status = "in_progress", created = "2026-11-01T00:00:00Z", conclusion: string | null = null) => ({
  id, status, conclusion, created_at: created,
});
const held = { id: 77, name: "test-reports", expired: false };

describe("waiting for a run's artifact", () => {
  const wait = (fake: FakeGitHub, minutes = 20, waiter = clock()) => waitForArtifact(fake, "O/R", "ci.yml", "abc", "test-reports", minutes, waiter);

  it("takes the artifact as soon as the run holds it, without waiting for the run to finish", async () => {
    const waiter = clock();
    expect(await wait(github([{ runs: [run(5)], artifacts: [held] }]), 20, waiter)).toEqual({ runId: 5, artifactId: 77 });
    expect(waiter.slept).toEqual([]);
  });

  it("waits for a run that has not started, then for its artifact", async () => {
    const waiter = clock();
    const fake = github([{ runs: [run(5)] }, { runs: [run(5)], artifacts: [held] }]);
    expect(await wait(fake, 20, waiter)).toEqual({ runId: 5, artifactId: 77 });
    expect(waiter.slept).toEqual([30_000]);
  });

  it("reads the newest run on the commit, so a re-run's reports win", async () => {
    const fake = new FakeGitHub(({ path }) => {
      if (path === RUNS) return { data: { workflow_runs: [run(9, "completed", "2026-11-02T00:00:00Z", "success"), run(5, "completed", "2026-11-01T00:00:00Z", "success")] } };
      if (path.includes("/runs/9/")) return { data: { artifacts: [held] } };
      return { data: { artifacts: [] } };
    });
    expect(await wait(fake)).toEqual({ runId: 9, artifactId: 77 });
  });

  it("takes reports from a run that failed, whose tests may be why", async () => {
    expect(await wait(github([{ runs: [run(5, "completed", "2026-11-01T00:00:00Z", "failure")], artifacts: [held] }]))).toEqual({ runId: 5, artifactId: 77 });
  });

  it("says why when a finished run holds no such artifact, and stops waiting", async () => {
    const waiter = clock();
    const expired = { ...held, expired: true };
    expect(await wait(github([{ runs: [run(5, "completed", "2026-11-01T00:00:00Z", "success")], artifacts: [expired] }]), 20, waiter)).toEqual({
      missing: "ci.yml finished (success) on this commit without an artifact named test-reports",
    });
    expect(waiter.slept).toEqual([]);
  });

  it("gives up at the deadline, and says whether the run ever started", async () => {
    const started = await wait(github([{ runs: [run(5)] }]), 1);
    expect(started).toEqual({ missing: "ci.yml had not produced test-reports after 1 minutes" });
    expect(await wait(github([{ runs: [] }]), 1)).toEqual({ missing: "ci.yml had not started on this commit after 1 minutes" });
  });

  it("does not wait for a workflow that does not exist", async () => {
    const waiter = clock();
    expect(await wait(new FakeGitHub(() => undefined), 20, waiter)).toEqual({ missing: "there is no workflow named ci.yml" });
    expect(waiter.slept).toEqual([]);
  });
});

describe("reading what rql imported", () => {
  const COVERAGE = "Imported coverage for ci: 812 covered, 214 uncovered, 3 unresolved\ncoverage:ci: 812 covered\n  file:///: 96 resolved to indexed files, 3 unresolved\n  1026 new";

  it("keeps rql's own summary", () => {
    expect(importEntry("coverage", "a.xml", 0, COVERAGE)).toEqual({
      kind: "coverage", file: "a.xml", status: "imported", summary: "coverage for ci: 812 covered, 214 uncovered, 3 unresolved",
    });
  });

  it("calls a report that resolved to nothing here unresolved, since it does not describe this checkout", () => {
    expect(importEntry("sarif", "s.sarif", 0, "Imported 4 findings from x\n  file:///: 0 resolved to indexed files, 4 unresolved").status).toBe("unresolved");
  });

  it("counts a scan with no findings as imported", () => {
    expect(importEntry("sarif", "s.sarif", 0, "Imported 0 findings from x\n  file:///: 0 resolved to indexed files, 0 unresolved").status).toBe("imported");
  });

  it("keeps rql's refusal when an import fails", () => {
    expect(importEntry("coverage", "b.xml", 1, "Coverage report format could not be detected as known XML coverage or lcov info.\n")).toEqual({
      kind: "coverage", file: "b.xml", status: "failed", summary: "Coverage report format could not be detected as known XML coverage or lcov info.",
    });
  });
});

describe("cutting a coverage report down to the change", () => {
  const changed = new Set(["src/calc.py", "lib/b.ts"]);
  const COBERTURA = `<?xml version="1.0"?><coverage line-rate="0.5"><packages><package name="p"><classes>
    <class name="a" filename="/home/runner/work/w/w/src/calc.py"><lines><line number="1" hits="1"/></lines></class>
    <class name="b" filename="/home/runner/work/w/w/src/other.py"><lines><line number="1" hits="0"/></lines></class>
    <class name="c" filename="artifacts/obj/gen/lib/calc.g.cs"><lines/></class>
    <class name="d" filename="src/empty.py"/>
    <class name="e" filename="lib/b.ts"><lines><line number="2" hits="1"/></lines></class>
  </classes></package></packages></coverage>`;

  it("matches a build machine's absolute path by its tail, on a path boundary", () => {
    expect(isChanged("/home/runner/work/w/w/src/calc.py", changed)).toBe(true);
    expect(isChanged("src/calc.py", changed)).toBe(true);
    expect(isChanged("./lib/b.ts", changed)).toBe(true);
    expect(isChanged("C:\\a\\w\\src\\calc.py", changed)).toBe(true);
    expect(isChanged("/w/xsrc/calc.py", changed)).toBe(false);
    expect(isChanged("/w/src/calc.pyc", changed)).toBe(false);
  });

  it("keeps a path relative to a source root, which ends a changed file", () => {
    expect(isChanged("calc.py", changed)).toBe(true);
    expect(isChanged("b.ts", changed)).toBe(true);
    expect(isChanged("alc.py", changed)).toBe(false);
    expect(isChanged("other.py", changed)).toBe(false);
    expect(isChanged("", changed)).toBe(false);
    const report = '<coverage><sources><source>/build/src</source></sources><packages><package><classes><class filename="calc.py"><lines/></class></classes></package></packages></coverage>';
    expect(changedCoverage(report, new Set(["src/calc.py"]))!.kept).toBe(1);
  });

  it("keeps a Cobertura report's changed classes and its structure", () => {
    const cut = changedCoverage(COBERTURA, changed)!;
    expect(cut.kept).toBe(2);
    expect(cut.text).toContain('filename="/home/runner/work/w/w/src/calc.py"');
    expect(cut.text).toContain('filename="lib/b.ts"');
    for (const gone of ["other.py", "calc.g.cs", "empty.py"]) expect(cut.text).not.toContain(gone);
    expect(cut.text).toContain("</classes></package></packages></coverage>");
  });

  it("keeps an LCOV report's changed records", () => {
    const lcov = "TN:\nSF:/w/src/calc.py\nDA:1,1\nend_of_record\nSF:/w/src/other.py\nDA:1,0\nend_of_record\nSF:lib/b.ts\nDA:2,1\nend_of_record\n";
    const cut = changedCoverage(lcov, changed)!;
    expect(cut.kept).toBe(2);
    expect(cut.text).toBe("TN:\nSF:/w/src/calc.py\nDA:1,1\nend_of_record\nSF:lib/b.ts\nDA:2,1\nend_of_record\n");
  });

  it("says when no changed file is in the report, and leaves another format whole", () => {
    expect(changedCoverage(COBERTURA, new Set(["README.md"]))!.kept).toBe(0);
    expect(changedCoverage('<report name="jacoco"><package/></report>', changed)).toBeNull();
  });
});

describe("clearing what an earlier review left", () => {
  it("names each earlier report by its suite or tool", () => {
    const rows = '{"kind":"coverage","source":"coverage:ci-1"}\n{"kind":"lint","source":"scanner"}\n{"kind":"coverage","source":"coverage:ci"}\nnot json\n{"kind":"other","source":"x"}\n{"kind":"lint","source":null}';
    expect(earlierReports(rows)).toEqual([
      { kind: "coverage", name: "ci-1" },
      { kind: "sarif", name: "scanner" },
      { kind: "coverage", name: "ci" },
    ]);
    expect(earlierReports("")).toEqual([]);
  });

  it("replaces a tool's findings with an empty scan, and a suite with one line of no real file", () => {
    const scan = JSON.parse(clearingReport({ kind: "sarif", name: 'a "quoted" tool' }));
    expect(scan.runs[0].tool.driver.name).toBe('a "quoted" tool');
    expect(scan.runs[0].results).toEqual([]);
    expect(clearingReport({ kind: "coverage", name: "ci" })).toBe("SF:.review-agent/no-report\nDA:1,0\nend_of_record\n");
  });
});

describe("addressing reports", () => {
  it("gives each coverage file its own suite, since importing a source again replaces it", () => {
    expect(importUri("coverage", "/t/a.xml", "ci", 0, 1)).toBe("coverage:///t/a.xml?suite=ci");
    expect(importUri("coverage", "/t/a.xml", "ci", 0, 2)).toBe("coverage:///t/a.xml?suite=ci-1");
    expect(importUri("coverage", "/t/b.xml", "ci", 1, 2)).toBe("coverage:///t/b.xml?suite=ci-2");
    expect(importUri("sarif", "/t/with space.sarif", "ci", 0, 1)).toBe("sarif:///t/with%20space.sarif");
  });

  it("matches files by pattern, sorted and once, and never a dependency's", () => {
    const base = mkdtempSync(join(tmpdir(), "reports-"));
    try {
      mkdirSync(join(base, "coverage"));
      mkdirSync(join(base, "node_modules", "dep"), { recursive: true });
      for (const file of ["coverage/b.xml", "coverage/a.xml", "node_modules/dep/c.xml"]) writeFileSync(join(base, file), "x");
      expect(matchReports(base, "**/*.xml\ncoverage/a.xml\n")).toEqual(["coverage/a.xml", "coverage/b.xml"]);
      expect(matchReports(base, "   ")).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("what the reviewer and the reader are told", () => {
  const imported: Reports = {
    source: "ci.yml on this commit",
    missing: null,
    entries: [
      { kind: "coverage", file: "c.xml", status: "imported", summary: "coverage for ci: 12 covered, 3 uncovered, 0 unresolved" },
      { kind: "sarif", file: "s.sarif", status: "imported", summary: "2 findings from scanner" },
      { kind: "sarif", file: "t.sarif", status: "failed", summary: "Invalid JSON" },
    ],
  };

  it("points the reviewer at line-level coverage and lint, and at what is absent", () => {
    const text = reportsPrompt(imported);
    expect(text).toContain("=> coverage: content");
    expect(text).toContain("=> lint");
    expect(text).toContain("unknown, not\nuncovered");
    expect(text).toContain("A finding is a lead, not proof");
    expect(text).toContain("t.sarif: Invalid JSON");
  });

  it("says nothing of a kind that was not imported", () => {
    const text = reportsPrompt({ source: "this job", missing: null, entries: [imported.entries[1]!] });
    expect(text).not.toContain("coverage: content");
  });

  it("tells the reviewer to list reports that never came as not checked", () => {
    const text = reportsPrompt({ source: "ci.yml on this commit", entries: [], missing: "ci.yml had not produced test-reports after 20 minutes" });
    expect(text).toContain("list them under what you did not check");
    expect(text).toContain("after 20 minutes");
    expect(text).not.toContain("are imported");
  });

  it("adds nothing to the prompt when no reports were asked for", () => {
    expect(reportsPrompt(null)).toBe("");
    const out = mkdtempSync(join(tmpdir(), "prompts-"));
    try {
      prompts(join(PACK, "prompts"), out, { kata: "/k" });
      expect(readFileSync(join(out, "first.md"), "utf8").endsWith("publishes it.\n")).toBe(true);
      prompts(join(PACK, "prompts"), out, { kata: "/k", reports: reportsPrompt(imported) });
      expect(readFileSync(join(out, "first.md"), "utf8")).toContain("=> coverage: content");
      expect(fill("{{reports}}", { reports: "" })).toBe("");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("states in the review what it stood on, and why a report is absent", () => {
    expect(reportsSight(null)).toEqual([]);
    expect(reportsSight(imported)).toEqual([
      "coverage for ci: 12 covered, 3 uncovered, 0 unresolved",
      "2 findings from scanner",
      "no report from t.sarif: Invalid JSON",
    ]);
    const body = render(fixture("record.json"), fixture("context.json"), { ...fixture("sight.json"), reports: ["no reports: ci.yml had not started"] }).body;
    expect(body).toContain("· reports: no reports: ci.yml had not started");
    expect(render(fixture("record.json"), fixture("context.json"), fixture("sight.json")).body).not.toContain("· reports:");
  });
});
