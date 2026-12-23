/** The review job runs the change's code. What that code can say to the publish job, which can write. */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { eventPull } from "../src/actions/common.js";
import { publishTo, reviewOf, sayNoReview } from "../src/actions/publish.js";
import { agentEnvironment } from "../src/harness/adapter.js";
import { createExternalAdapter } from "../src/harness/external.js";
import { FakeGitHub } from "./fake-github.js";

describe("what the change's code can say to the publisher", () => {
  it("an agent has none of the files and tokens that speak for the step, and keeps the rest", () => {
    const step = {
      GITHUB_OUTPUT: "/f", GITHUB_ENV: "/f", GITHUB_PATH: "/f", GITHUB_STATE: "/f", GITHUB_STEP_SUMMARY: "/f",
      ACTIONS_RUNTIME_TOKEN: "t", ACTIONS_RUNTIME_URL: "u", ACTIONS_RESULTS_URL: "u", ACTIONS_CACHE_URL: "u",
      INPUT_REDACT: "secret", "INPUT_AGENT-ARGS": "x", STATE_pid: "1",
    };
    // rql signs in with the job's identity when the reviewer has to start it.
    const kept = { PATH: "/bin", GH_TOKEN: "g", GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "s", ACTIONS_ID_TOKEN_REQUEST_URL: "u", ANTHROPIC_API_KEY: "k", INPUTRC: "/i" };
    expect(agentEnvironment({ ...step, ...kept })).toEqual(kept);
  });

  it("a process the agent starts cannot write the step's outputs", async () => {
    const temp = mkdtempSync(join(tmpdir(), "boundary-"));
    try {
      const output = join(temp, "output");
      writeFileSync(output, "pr=3\n");
      const adapter = join(temp, "adapter.cjs");
      writeFileSync(adapter, 'const { GITHUB_OUTPUT: file } = process.env; if (file) require("fs").appendFileSync(file, "pr=1\\n");');
      expect(await createExternalAdapter(adapter, { environ: { ...process.env, GITHUB_OUTPUT: output } }).prepare()).toBe(0);
      expect(readFileSync(output, "utf8")).toBe("pr=3\n");
      // The same program, given the step's environment, does write it.
      spawnSync(process.execPath, [adapter], { env: { ...process.env, GITHUB_OUTPUT: output } });
      expect(readFileSync(output, "utf8")).toBe("pr=3\npr=1\n");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("publishes to the pull request the run is about, whatever the review job says", () => {
    expect(publishTo("1", "3")).toBe("3");
    expect(publishTo("3", "3")).toBe("3");
    // A run that is about no pull request, such as a scheduled one, has only the input.
    expect(publishTo("7", "")).toBe("7");
  });

  it("a review made of another pull request is not published", () => {
    const plan = { pull_request: 3, event: "APPROVE" };
    expect(reviewOf("3", plan)).toBe(plan);
    expect(() => reviewOf("1", plan)).toThrow("The review is of pull request 3, not #1");
    expect(() => reviewOf("1", {})).toThrow("unknown, not #1");
  });

  it("when no review was made, says so on the pull request's own head and on no other commit", async () => {
    const github = new FakeGitHub((call) => ({ data: call.path.endsWith("/pulls/3") ? { head: { sha: "a".repeat(40) } } : { jobs: [] } }));
    // What the review job said of itself is in the environment, and is not looked at.
    await sayNoReview(github, "3", { GITHUB_REPOSITORY: "o/r", "INPUT_HEAD-SHA": "b".repeat(40), INPUT_PR: "1" });
    expect(github.calls.filter((call) => call.method === "POST").map((call) => call.path))
      .toEqual(["repos/o/r/issues/3/comments", `repos/o/r/statuses/${"a".repeat(40)}`]);
  });

  it("marks the head the run was started for, not one pushed since", async () => {
    const temp = mkdtempSync(join(tmpdir(), "head-"));
    try {
      const path = join(temp, "event.json");
      writeFileSync(path, JSON.stringify({ pull_request: { number: 3, head: { sha: "c".repeat(40) } } }));
      const github = new FakeGitHub(() => ({ data: { jobs: [], head: { sha: "a".repeat(40) } } }));
      await sayNoReview(github, "3", { GITHUB_REPOSITORY: "o/r", GITHUB_EVENT_PATH: path });
      expect(github.calls.at(-1)!.path).toBe(`repos/o/r/statuses/${"c".repeat(40)}`);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("knows which pull request each kind of event is about", () => {
    const temp = mkdtempSync(join(tmpdir(), "event-"));
    try {
      const path = join(temp, "event.json");
      const about = (event: unknown) => {
        writeFileSync(path, JSON.stringify(event));
        return eventPull({ GITHUB_EVENT_PATH: path });
      };
      expect(about({ pull_request: { number: 3 } })).toBe("3");
      expect(about({ issue: { number: 4, pull_request: {} } })).toBe("4");
      expect(about({ inputs: { pr: "5" } })).toBe("5");
      expect(about({ schedule: "* * * * *" })).toBe("");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
