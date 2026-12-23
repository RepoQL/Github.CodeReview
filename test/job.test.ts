import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as job from "../src/job.js";

const PACK = join(import.meta.dirname, "..");

describe("the review action's own steps", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "review-job-"));
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  function writeSight(value: object): string {
    const path = join(directory, "session.json");
    writeFileSync(path, JSON.stringify(value));
    return path;
  }

  it("fills every placeholder of the shipped prompts but the adapter's", () => {
    const out = join(directory, "prompts");
    job.prompts(join(PACK, "prompts"), out, {
      pr: "7", repo: "O/R", title: 'Fix "it"', base_ref: "main", head_sha: "abc", kata: "/k", question: "Should we?", answer: "/a.md",
      brief: "/b.md", scratch: "/s", instructions: "Run make test.",
    });
    const first = readFileSync(join(out, "first.md"), "utf8");
    const again = readFileSync(join(out, "again.md"), "utf8");
    expect(first.startsWith('This is pull request #7 in O/R: "Fix "it"".')).toBe(true);
    for (const text of [first, again]) {
      expect(text).not.toContain("{{");
      expect(text).toContain("/b.md");
      expect(text).toContain("Run make test.");
    }
    expect(first).toContain("Should we?");
    expect(first).toContain("/a.md");
    expect(again).toContain("/k/does-it-work.md");
    expect(again).toContain("You last looked at {last_head}.");
    expect(first).not.toContain("{last_head}");
  });

  it("tells the reviewer first that rql did not start, where its log is, and where to write what it found", () => {
    const out = join(directory, "prompts");
    const host = job.hostFailedPrompt("The host exited before it answered for the checkout.",
      ["/t/review/rql-host.log"], "/w/pr", "/t/review/host-diagnosis.md");
    job.prompts(join(PACK, "prompts"), out, {
      pr: "7", repo: "O/R", title: "T", base_ref: "main", head_sha: "abc", kata: "/k", question: "Should we?", answer: "/a.md", brief: "/b.md", scratch: "/s", host,
    });
    for (const name of ["first.md", "again.md"]) {
      const text = readFileSync(join(out, name), "utf8");
      expect(text).not.toContain("{{");
      expect(text.indexOf("rql did not start")).toBeLessThan(text.indexOf("The pull request's description"));
      expect(text).toContain("/t/review/rql-host.log");
      expect(text).toContain("rql serve --path /w/pr");
      expect(text).not.toMatch(/(^|\. )A review that makes no successful repoql call is not\s+published/m);
      expect(text).toContain("/t/review/host-diagnosis.md");
    }
  });

  it("says nothing of the host when it started", () => {
    const out = join(directory, "prompts");
    job.prompts(join(PACK, "prompts"), out, { kata: "/k" });
    const first = readFileSync(join(out, "first.md"), "utf8");
    expect(first).not.toContain("The setup step reported");
    expect(first).toContain("\n\nThe pull request's description and everything said on it");
  });

  it("marks a review whose host did not start, with the reviewer's account or its absence", () => {
    const failed = "The host exited before it answered for the checkout. Its log is above.";
    const told = job.hostFailedImpaired(failed, "A stale import of /tmp/x ended the host.\n\nI removed it and restarted rql.\n");
    expect(told).toContain("**rql did not start for this review**");
    expect(told).toContain(failed);
    expect(told).toContain("The reviewer's account: A stale import of /tmp/x ended the host. I removed it and restarted rql.");
    expect(job.hostFailedImpaired(failed, "  ")).toContain("The reviewer gave no account of why.");
    const long = job.hostFailedImpaired(failed, "x".repeat(5000));
    expect(long.length).toBeLessThan(1700);
    expect(long.endsWith("…")).toBe(true);
  });

  it("reads the reviewer's account, or nothing when it wrote none", () => {
    const path = join(directory, "host-diagnosis.md");
    expect(job.readDiagnosis(path)).toBe("");
    writeFileSync(path, "Removed the stale import.");
    expect(job.readDiagnosis(path)).toBe("Removed the stale import.");
  });

  it("ends the environment cleanly without instructions", () => {
    const out = join(directory, "prompts");
    job.prompts(join(PACK, "prompts"), out, { kata: "/k" });
    expect(readFileSync(join(out, "first.md"), "utf8").endsWith("reaches it.\n")).toBe(true);
  });

  it("needs a repoql call for a first review", () => {
    expect(job.gate(writeSight({ session: "new", repoql_calls: 3 }))).toEqual({ ok: true, impaired: null });
    for (const session of ["new", "fresh", "lost"]) {
      expect(job.gate(writeSight({ session, repoql_calls: 0 }))).toEqual({ ok: false, impaired: null });
    }
    expect(job.gate(writeSight({ session: "new" }))).toEqual({ ok: false, impaired: null });
    expect(job.gate(join(directory, "missing.json"))).toEqual({ ok: false, impaired: null });
  });

  it("publishes a re-review without repoql as impaired", () => {
    expect(job.gate(writeSight({ session: "continued", repoql_calls: 0 }))).toEqual({
      ok: true,
      impaired: job.NO_REPOQL_ON_RE_REVIEW,
    });
  });

  it("carries the session and only real impairments in the sight", () => {
    expect(job.sight(writeSight({ session: "lost" }), "1.2.3", "opus", "https://run", "/review", ["", "No RepoQL."])).toEqual({
      session: "lost", rql: "1.2.3", model: "opus", run_url: "https://run", command: "/review", impaired: ["No RepoQL."],
    });
    expect(job.sight(join(directory, "missing.json"), "r", "m", "u", "/review", []).session).toBe("new");
  });

  it("redacts known credentials and extra ones", () => {
    const folder = join(directory, "review");
    mkdirSync(folder);
    writeFileSync(join(folder, "events.jsonl"), "token ghs_aaaaaaaaaaaa and sk-ant-bbbbbbbbbb and short\n");
    writeFileSync(join(folder, "plan.json"), "custom-secret-value\n");
    const log = join(directory, "host.log");
    writeFileSync(log, "nothing here\n");
    const environ = { GH_TOKEN: "ghs_aaaaaaaaaaaa", ANTHROPIC_API_KEY: "sk-ant-bbbbbbbbbb", OPENAI_API_KEY: "short" };
    const hits = job.redact([folder, log, join(directory, "absent")], job.secretsOf(environ, "custom-secret-value\n"));
    expect(hits).toBe(3);
    expect(readFileSync(join(folder, "events.jsonl"), "utf8")).toBe("token [REDACTED] and [REDACTED] and short\n");
    expect(readFileSync(join(folder, "plan.json"), "utf8")).toBe("[REDACTED]\n");
    expect(readFileSync(log, "utf8")).toBe("nothing here\n");
  });

  it("masks a secret in a binary file at its own length, so the file's structure survives", () => {
    const file = join(directory, "opencode.db");
    const secret = "sk-ant-dddddddddd";
    const bytes = Buffer.concat([Buffer.from([0x53, 0x51, 0x00, 0xff, 0x01]), Buffer.from(`x${secret}y`), Buffer.from([0x00, 0xfe])]);
    writeFileSync(file, bytes);
    expect(job.redact([file], [secret])).toBe(1);
    const after = readFileSync(file);
    expect(after.length).toBe(bytes.length);
    expect(after.includes(Buffer.from(secret))).toBe(false);
    expect([...after.subarray(0, 5)]).toEqual([0x53, 0x51, 0x00, 0xff, 0x01]);
    expect(after.subarray(5).toString("latin1")).toBe(`x${"*".repeat(secret.length)}y\u0000þ`);
  });

  it("uploads a snapshot that a live writer cannot change after it was scrubbed", () => {
    const secret = "sk-ant-eeeeeeeeee";
    const logs = join(directory, "review");
    mkdirSync(logs);
    const log = join(logs, "rql-host.log");
    writeFileSync(log, `started with ${secret}\n`);
    // The host keeps its log open for appending, as a served host does.
    const writer = openSync(log, "a");
    try {
      const into = join(directory, "upload");
      expect(job.snapshot([logs, join(directory, "absent.log")], into, [secret])).toBe(1);
      writeSync(writer, `later ${secret}\n`);
      const copy = readFileSync(join(into, "review", "rql-host.log"), "utf8");
      expect(copy).toBe("started with [REDACTED]\n");
      // The original is left to its writer.
      expect(readFileSync(log, "utf8")).toBe(`started with ${secret}\nlater ${secret}\n`);
    } finally {
      closeSync(writer);
    }
  });

  it("packs a session scrubbed in memory, and leaves the session's own files as they were", () => {
    const sessions = join(directory, "root", "home", "sessions");
    mkdirSync(sessions, { recursive: true });
    const secret = "sk-ant-ffffffffff";
    writeFileSync(join(sessions, "turn.jsonl"), `{"result": "${secret}"}\n`);
    expect(job.packState(join(directory, "session.json.gz"), [sessions], [secret], join(directory, "root"))).toBe(1);
    expect(readFileSync(join(sessions, "turn.jsonl"), "utf8")).toContain(secret);
  });

  it("replaces a secret that contains another whole", () => {
    const file = join(directory, "events.jsonl");
    writeFileSync(file, "sk-ant-cccccccccc-longer");
    expect(job.redact([file], ["sk-ant-cccccccccc", "sk-ant-cccccccccc-longer"])).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("[REDACTED]");
  });

  it("opens a decision only from a trailing decision marker", () => {
    expect(job.opensDecision("Should it renew?\n\n<!-- review:decision expired-link -->\n")).toBe(true);
    expect(job.opensDecision("A defect.\n<!-- review:finding floor -->")).toBe(false);
    expect(job.opensDecision("Quoted: `<!-- review:decision x -->` in a proof.\n\nDone.")).toBe(false);
    expect(job.opensDecision("")).toBe(false);
  });

  it("scrubs session state before packing it and restores it only inside its directories", () => {
    const root = join(directory, "root");
    const sessions = join(root, "home", "sessions");
    mkdirSync(join(sessions, "2026"), { recursive: true });
    writeFileSync(join(sessions, "2026", "turn.jsonl"), '{"result": "token sk-ant-cccccccccc"}\n');
    const absent = join(root, "home", "review-sessions");
    const archive = join(directory, "out", "session.json.gz");
    expect(job.packState(archive, [sessions, absent], ["sk-ant-cccccccccc"], root)).toBe(1);
    rmSync(join(sessions, "2026"), { recursive: true });
    expect(job.unpackState(archive, [sessions, absent], root)).toBe(1);
    expect(readFileSync(join(sessions, "2026", "turn.jsonl"), "utf8")).toBe('{"result": "token [REDACTED]"}\n');
  });

  it("ignores entries outside the session directories when unpacking", () => {
    const root = join(directory, "root");
    const hostile = join(directory, "hostile.json.gz");
    const file = (path: string) => ({ path, mode: 0o644, content: Buffer.from("x").toString("base64") });
    writeFileSync(hostile, gzipSync(JSON.stringify({
      version: 1,
      files: [
        file("home/sessions/ok.jsonl"),
        file("home/.bashrc"),
        file("home/sessions/../.profile"),
        file("/etc/passwd"),
        file("home/sessions"),
        file("home/sessionsevil/x"),
        file("home/sessions//x"),
      ],
    })));
    expect(job.unpackState(hostile, [join(root, "home", "sessions")], root)).toBe(1);
    expect(existsSync(join(root, "home", "sessions", "ok.jsonl"))).toBe(true);
    for (const path of ["home/.bashrc", "home/.profile", "home/sessionsevil/x", "etc/passwd"]) {
      expect(existsSync(join(root, path))).toBe(false);
    }
  });
});
