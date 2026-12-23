import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { run } from "../src/actions/common.js";
import { reportsAction } from "../src/actions/reports.js";
import { reportsPrompt } from "../src/reports.js";

vi.mock("../src/actions/common.js", async (original) => ({
  ...(await original<typeof import("../src/actions/common.js")>()),
  run: vi.fn(),
}));

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "review-reports-"));
  vi.stubEnv("INPUT_COVERAGE", "**/coverage.xml");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(run).mockReset();
  rmSync(root, { recursive: true, force: true });
});

it("imports nothing and tells the reviewer of no gap when it only clears, even with a report in the checkout", async () => {
  vi.stubEnv("INPUT_COVERAGE", "");
  vi.stubEnv("INPUT_CLEAR-ONLY", "true");
  writeFileSync(join(root, "coverage.xml"), "<coverage/>");
  vi.mocked(run).mockResolvedValue({ code: 0, stdout: "", stderr: "" });

  await reportsAction({ REVIEW_RQL: "rql", REVIEW_PR: "1", REVIEW_WORKSPACE: root, RUNNER_TEMP: root });

  expect(vi.mocked(run).mock.calls.map(([, args]) => args[0])).toEqual(["query"]);
  const written = JSON.parse(readFileSync(join(root, "review", "reports.json"), "utf8"));
  expect(reportsPrompt(written)).toBe("");
});

it("refuses clear-only beside a pattern, which would be ignored", async () => {
  vi.stubEnv("INPUT_CLEAR-ONLY", "true");
  await expect(reportsAction({ REVIEW_RQL: "rql", REVIEW_PR: "1", REVIEW_WORKSPACE: root, RUNNER_TEMP: root })).rejects.toThrow("clear-only");
});

it("runs no rql after setup reports that rql did not start, and says why there are no reports", async () => {
  await reportsAction({ REVIEW_HOST_FAILED: "The observer host exited before it answered.", REVIEW_RQL: "rql",
    REVIEW_PR: "1", REVIEW_WORKSPACE: root, RUNNER_TEMP: root });

  // Any rql command on a checkout no host serves starts one, which is not the host this job verified.
  expect(run).not.toHaveBeenCalled();
  const written = JSON.parse(readFileSync(join(root, "review", "reports.json"), "utf8"));
  expect(written.missing).toBe("rql did not start for this review, so no report was imported, and the reports an earlier review left in a kept index could not be cleared: ignore coverage and lint in an index you recover");
});
