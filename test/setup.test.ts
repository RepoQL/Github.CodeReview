import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setup } from "../src/actions/setup.js";

// What `rql host status` reports for the checkout; the launched host itself is a process that exits at once.
let answering: string | (() => string) = "";

vi.mock("../src/actions/common.js", async (original) => ({
  ...(await original<typeof import("../src/actions/common.js")>()),
  run: async () => ({ code: 0, stdout: "abc", stderr: "" }),
  hostStatus: async () => (typeof answering === "function" ? answering() : answering),
  // Short but real, so the launched process has time to exit inside the wait.
  sleep: (milliseconds: number) => new Promise((done) => setTimeout(done, Math.min(milliseconds, 50))),
}));

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "review-setup-"));
  mkdirSync(join(root, ".git"));
  vi.stubGlobal("fetch", async () => Response.json({ head: { sha: "abc", repo: { full_name: "O/R" } }, base: { ref: "main" } }));
  vi.stubEnv("INPUT_PR", "1");
  vi.stubEnv("INPUT_CHECKOUT", "false");
  vi.stubEnv("INPUT_CACHE-INDEX", "false");
  // Node run as `node serve --path <root>` fails to find a script named serve and exits: a host that did not start.
  vi.stubEnv("INPUT_RQL", process.execPath);
  vi.stubEnv("REVIEW_HOST_FAILED", "");
  vi.stubEnv("REVIEW_HOST_PID", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

const environ = () => ({ GITHUB_REPOSITORY: "O/R", RUNNER_TEMP: root, GITHUB_WORKSPACE: root });

it("goes on without rql when the host it launched exits and nothing answers for the checkout", async () => {
  answering = "no host · " + root;
  await setup(environ());
  expect(process.env.REVIEW_HOST_FAILED).toBe("The host exited before it answered for the checkout.");
});

it("refuses, never degrades, when another host answers for the checkout", async () => {
  answering = "Host: other · pid 12345";
  await expect(setup(environ())).rejects.toThrow(/pid 12345 answers for the checkout/);
});

it("fails, never degrades, when the host it launched answers but is not signed in", async () => {
  // Setup exports the launched pid before it asks for status, so the status can name that very host.
  answering = () => `Host: 1.0 · pid ${process.env.REVIEW_HOST_PID}\nAccount: not authenticated`;
  await expect(setup(environ())).rejects.toThrow(/rql is not signed in/);
  expect(process.env.REVIEW_HOST_FAILED).toBe("");
});
