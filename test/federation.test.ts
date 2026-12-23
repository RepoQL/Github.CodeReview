/** Verify that Claude Code always finds an unused GitHub identity token, and that nothing it was given outlives the review. */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AUDIENCE, Identity, federationOf, subjectOf } from "../src/harness/federation.js";

const RULE = { ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1", ANTHROPIC_ORGANIZATION_ID: "org" };

/** A GitHub identity token for a pull request, as far as anyone here reads it. */
const jwt = (serial: number, sub = "repo:o/r:pull_request") =>
  `e30.${Buffer.from(JSON.stringify({ sub, jti: serial })).toString("base64url")}.signature`;

describe("what the job says of federation", () => {
  it("is asked for by the rule alone, and needs the organization", () => {
    expect(federationOf({})).toEqual({ state: "absent" });
    // An organization is set for other reasons too, and the starter passes unset variables as empty text.
    expect(federationOf({ ANTHROPIC_ORGANIZATION_ID: "org" })).toEqual({ state: "absent" });
    expect(federationOf({ ANTHROPIC_FEDERATION_RULE_ID: "", ANTHROPIC_ORGANIZATION_ID: "" })).toEqual({ state: "absent" });
    expect(federationOf({ ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1", ANTHROPIC_ORGANIZATION_ID: "" })).toEqual({ state: "incomplete", missing: "ANTHROPIC_ORGANIZATION_ID" });
    expect(federationOf(RULE)).toEqual({ state: "github" });
  });

  it("leaves an identity token the job brings to the job", () => {
    expect(federationOf({ ...RULE, ANTHROPIC_IDENTITY_TOKEN_FILE: "/var/run/token" })).toEqual({ state: "supplied" });
    expect(federationOf({ ...RULE, ANTHROPIC_IDENTITY_TOKEN: "e30.e30.x" })).toEqual({ state: "supplied" });
  });

  it("reads the subject a rule has to match, and nothing from what is no token", () => {
    expect(subjectOf(jwt(1))).toBe("repo:o/r:pull_request");
    for (const other of ["", "x", "a.b.c", "e30.e30.x"]) expect(subjectOf(other)).toBe("");
  });
});

describe("an identity kept for a review", () => {
  let temp: string;
  let messages: string[];
  let minted: number;
  const mint = async (audience: string) => {
    expect(audience).toBe(AUDIENCE);
    return jwt(++minted);
  };
  const kept = (identity: Identity) => readFileSync(identity.environment.ANTHROPIC_IDENTITY_TOKEN_FILE!, "utf8");
  const start = (from = mint) => new Identity(from, (line) => messages.push(line), { RUNNER_TEMP: temp });

  beforeEach(() => {
    vi.useFakeTimers();
    temp = mkdtempSync(join(tmpdir(), "identity-"));
    messages = [];
    minted = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(temp, { recursive: true, force: true });
  });

  it("is a new token each time one is asked for, and each minute after", async () => {
    const identity = start();
    await identity.renew();
    expect(kept(identity)).toBe(jwt(1));
    await identity.renew();
    expect(kept(identity)).toBe(jwt(2));
    await vi.advanceTimersByTimeAsync(180_000);
    expect(kept(identity)).toBe(jwt(5));
    identity.end();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(minted).toBe(5);
  });

  it("is readable by its user only, outside the folder that is uploaded", async () => {
    const identity = start();
    await identity.renew();
    const file = identity.environment.ANTHROPIC_IDENTITY_TOKEN_FILE!;
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(file, "..")).mode & 0o777).toBe(0o700);
    expect(file.startsWith(join(temp, "review"))).toBe(false);
    identity.end();
  });

  it("outlives a renewal that fails, but not a first one", async () => {
    await expect(start(() => Promise.reject(new Error("no permission"))).renew()).rejects.toThrow("no permission");
    let down = false;
    const identity = start((audience) => (down ? Promise.reject(new Error("GitHub is down")) : mint(audience)));
    await identity.renew();
    down = true;
    await identity.renew();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(kept(identity)).toBe(jwt(1));
    expect(messages).toEqual(Array(2).fill("::warning::Could not renew the GitHub identity token: GitHub is down"));
    down = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(kept(identity)).toBe(jwt(2));
    identity.end();
  });

  it("hands over all it held to be scrubbed, and leaves nothing behind", async () => {
    const identity = start();
    await identity.renew();
    const cache = join(identity.environment.ANTHROPIC_CONFIG_DIR!, "credentials", "federation");
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "a.json"), '{"access_token": "sk-ant-oat01-first"}');
    await identity.renew();
    // Claude Code replaced its access, and is still writing another file.
    writeFileSync(join(cache, "a.json"), '{"access_token": "sk-ant-oat01-second"}');
    writeFileSync(join(cache, "b.json"), '{"access_tok');
    identity.end();
    expect(new Set(identity.secrets())).toEqual(new Set([jwt(1), jwt(2), "sk-ant-oat01-first", "sk-ant-oat01-second"]));
    expect(readdirSync(temp)).toEqual([]);
  });

  it("looks after the access that comes of a token the job brings, and leaves the token to the job", async () => {
    const file = join(temp, "theirs");
    writeFileSync(file, "their-token-1\n");
    const identity = new Identity(null, (line) => messages.push(line), { RUNNER_TEMP: temp, ANTHROPIC_IDENTITY_TOKEN_FILE: file });
    await identity.renew();
    expect(Object.keys(identity.environment)).toEqual(["ANTHROPIC_CONFIG_DIR"]);
    writeFileSync(file, "their-token-2\n");
    await vi.advanceTimersByTimeAsync(60_000);
    const cache = join(identity.environment.ANTHROPIC_CONFIG_DIR!, "credentials", "federation");
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "a.json"), '{"access_token": "sk-ant-oat01-theirs"}');
    identity.end();
    expect(new Set(identity.secrets())).toEqual(new Set(["their-token-1", "their-token-2", "sk-ant-oat01-theirs"]));
    expect(readdirSync(temp)).toEqual(["theirs"]);
    expect(messages).toEqual([]);
  });

  it("writes nothing when it ended while a token was on its way", async () => {
    let arrive = (_token: string) => {};
    const identity = start(() => new Promise((resolve) => (arrive = resolve)));
    const renewal = identity.renew();
    identity.end();
    arrive(jwt(9));
    await renewal;
    expect(existsSync(identity.environment.ANTHROPIC_CONFIG_DIR!)).toBe(false);
    expect(readdirSync(temp)).toEqual([]);
  });
});
