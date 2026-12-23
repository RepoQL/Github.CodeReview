/**
 * Run and archive persistent Claude Code review sessions across pull request pushes.
 *
 * One of the harness adapters: the only file that knows Claude Code. Every adapter takes the same `run`, `archive` and
 * `state-dirs` commands, writes the record the harness returned, and writes the sight file the gate and the renderer
 * read. Each adapter stands alone, so a new one starts as a copy of this file.
 */

import type { ChildProcess, StdioOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { getIDToken } from "@actions/core";

import {
  type Adapter,
  type AdapterDeps,
  type RunArgs,
  type Runtime,
  type SessionRecord,
  type Turn,
  RECORD_AGAIN,
  collect,
  errorText,
  exitCodeOf,
  exited,
  feedPrompt,
  forEachLine,
  isObject,
  isOsError,
  isValueError,
  jsonDumps,
  readSession,
  runCommand,
  running,
  runtime,
  sessionFiles,
  sessionRecordPath,
  splitlines,
  started,
  stopped,
  unlinkMissingOk,
  waitExit,
  withRecord,
  writeJson,
} from "./adapter.js";
import { CLAUDE } from "../credentials.js";
import { AUDIENCE, Identity, type Mint, federationOf, subjectOf } from "./federation.js";

// Any one of these lets Claude Code authenticate without a person.
export const CREDENTIALS = [...CLAUDE, "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"] as const;

export const COMPACT =
  "/compact Keep what the next review of this pull request needs: what you told your colleague about the change, your understanding of it, " +
  "each check you ran and how to run it again, and every finding and decision you raised with its id " +
  "and state. Drop the raw output of tools.";

export function claudeHome(environ: NodeJS.ProcessEnv): string {
  return environ.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

export function sessionPath(repo: string, number: number, environ: NodeJS.ProcessEnv): string {
  return sessionRecordPath(claudeHome(environ), repo, number);
}

/** The directories a runner must keep between reviews for a session to continue. */
export function stateDirs(environ: NodeJS.ProcessEnv): string[] {
  const home = claudeHome(environ);
  return [join(home, "projects"), join(home, "review-sessions")];
}

function eventOf(line: string): Record<string, unknown> | undefined {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  return isObject(event) ? event : undefined;
}

function content(event: Record<string, unknown>, role: string): Record<string, unknown>[] {
  const message = event.type === role ? event.message : undefined;
  const blocks = isObject(message) ? message.content : undefined;
  return Array.isArray(blocks) ? blocks.filter(isObject) : [];
}

/** What a run needs to start Claude Code. `signIn` readies a sign-in without a key and returns what it adds to the environment. */
interface ClaudeRuntime extends Runtime {
  signIn?: () => Promise<NodeJS.ProcessEnv>;
}

async function start(rt: ClaudeRuntime, args: string[], stdio: StdioOptions): Promise<ChildProcess> {
  const signedIn = await rt.signIn?.();
  const child = rt.spawn("claude", args, { cwd: rt.cwd(), stdio, ...(signedIn ? { env: { ...rt.environ, ...signedIn } } : {}) });
  await started(child);
  return child;
}

/** Return lost only when Claude Code says it has no such conversation. */
export async function compact(sessionId: string, rt: ClaudeRuntime): Promise<"lost" | "compacted" | "skipped"> {
  try {
    // No MCP server: compaction calls no tools, and a repository's own
    // .mcp.json must not start here.
    const child = await start(
      rt,
      ["-p", "--resume", sessionId, "--output-format", "stream-json", "--verbose", "--strict-mcp-config", COMPACT],
      ["ignore", "pipe", "pipe"],
    );
    const out = collect(child.stdout!);
    const err = collect(child.stderr!);
    const communicated = Promise.all([out.done, err.done, exited(child)]);
    let timer: NodeJS.Timeout | undefined;
    const inTime = await Promise.race([
      communicated.then(() => true),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), rt.timeouts.compact))),
    ]);
    clearTimeout(timer);
    if (!inTime) {
      child.kill("SIGKILL");
      await communicated;
      rt.emit("::warning::Could not compact the Claude Code session: it exceeded its time limit");
      return "skipped";
    }
    if (err.text().includes("No conversation found")) {
      rt.emit(`::warning::The earlier Claude Code session could not be restored: ${err.text().trim()}`);
      return "lost";
    }
    const results = splitlines(out.text()).map(eventOf).filter((event) => event?.type === "result");
    const returncode = exitCodeOf(child);
    if (returncode === 0 && results.length && !results.at(-1)?.is_error) return "compacted";
    if (results.at(-1)?.is_error) stopped(rt, "Claude Code", results.at(-1)!.result);
    rt.emit(`::warning::Could not compact the Claude Code session: exit ${returncode} ${err.text().trim()}`);
    return "skipped";
  } catch (error) {
    if (!isOsError(error)) throw error;
    rt.emit(`::warning::Could not compact the Claude Code session: ${errorText(error)}`);
    return "skipped";
  }
}

async function execReview(
  args: RunArgs,
  prompt: string,
  path: string,
  previous: SessionRecord | null,
  resume: boolean,
  rt: ClaudeRuntime,
  held = false,
): Promise<Turn> {
  const command = ["-p"];
  if (resume) command.push("--resume", previous!.session_id);
  else command.push("--session-id", randomUUID());
  command.push("--output-format", "stream-json", "--verbose", ...(held ? ["--json-schema", readFileSync(args.schema, "utf8")] : []), ...args.agentArgs);
  // A failed child must not leave a preceding run's final message at this path.
  unlinkMissingOk(args.record);
  const child = await start(rt, command, ["pipe", "pipe", "inherit"]);
  let current: SessionRecord | null = resume ? { ...previous! } : null;
  let completed = false;
  let calls = 0;
  const pending = new Set<unknown>();
  let final: Record<string, unknown> | null = null;
  feedPrompt(child, prompt);
  try {
    const events = openSync(args.events, "a");
    try {
      await forEachLine(child.stdout!, (line) => {
        writeSync(events, line);
        const event = eventOf(line);
        if (event === undefined) return;
        if (event.type === "system" && event.subtype === "init" && event.session_id) {
          current = { session_id: event.session_id as string, head: resume ? previous!.head : null };
          writeJson(path, current);
        }
        for (const block of content(event, "assistant")) {
          if (block.type === "tool_use" && String(block.name ?? "").startsWith("mcp__repoql__")) {
            if (typeof block.id === "string" && block.id) pending.add(block.id);
          }
        }
        // A call counts once it returned without error: a failed call
        // followed by plain reads is no use of RepoQL.
        for (const block of content(event, "user")) {
          const id = block.tool_use_id ?? null;
          if (block.type === "tool_result" && pending.has(id)) {
            pending.delete(id);
            if (!block.is_error) calls += 1;
          }
        }
        if (event.type === "result") {
          final = event;
          completed = event.subtype === "success" && !event.is_error;
          if (event.is_error) stopped(rt, "Claude Code", event.result || event.subtype);
        }
      });
    } finally {
      closeSync(events);
    }
    const code = await exited(child);
    const answer = final as Record<string, unknown> | null;
    if (answer !== null) {
      if (isObject(answer.structured_output)) {
        writeJson(args.record, answer.structured_output);
      } else if (typeof answer.result === "string" && answer.result) {
        // Not the record's shape: the renderer publishes it as undetermined.
        writeFileSync(args.record, answer.result, "utf8");
      }
    }
    if (code === 0 && completed && current !== null) {
      (current as SessionRecord).head = args.head;
      writeJson(path, current);
    }
    return [code, completed, calls];
  } finally {
    try {
      if (running(child)) {
        child.kill("SIGTERM");
        if (!(await waitExit(child, rt.timeouts.stop))) child.kill("SIGKILL");
      }
    } catch (error) {
      if (!isOsError(error)) throw error;
      child.kill("SIGKILL");
    }
    for (const stream of [child.stdin, child.stdout]) stream?.destroy();
  }
}

/** Review, and ask the same session for the record when its final message was not one. */
async function reviewTurn(args: RunArgs, prompt: string, path: string, previous: SessionRecord | null, resume: boolean, rt: ClaudeRuntime): Promise<Turn> {
  const turn = await execReview(args, prompt, path, previous, resume, rt);
  return withRecord(args.record, turn, () => execReview(args, RECORD_AGAIN, path, readSession(path), true, rt, true));
}

export async function run(args: RunArgs, rt: ClaudeRuntime): Promise<number> {
  const path = sessionPath(args.repo, args.pr, rt.environ);
  const existed = existsSync(path);
  let previous: SessionRecord | null = null;
  let broken = false;
  if (existed) {
    try {
      previous = readSession(path);
    } catch (error) {
      if (!isOsError(error) && !isValueError(error)) throw error;
      broken = true;
      rt.emit(`::warning::Could not read the earlier Claude Code session: ${errorText(error)}`);
    }
  }
  const lastHead = previous ? previous.head : null;
  let session = args.fresh && existed ? "fresh" : broken ? "lost" : "new";
  const continuing = previous !== null && !args.fresh;
  if (continuing) session = "continued";
  // The calls of the turn whose record is published, never of a turn it replaced.
  let calls = 0;
  try {
    writeFileSync(args.events, "", "utf8");
    if (continuing) {
      if ((await compact(previous!.session_id, rt)) === "lost") {
        session = "lost";
      } else {
        const prompt = readFileSync(args.again, "utf8").replaceAll("{last_head}", lastHead || "unknown");
        let code: number, completed: boolean;
        [code, completed, calls] = await reviewTurn(args, prompt, path, previous, true, rt);
        if (code === 0 || completed) return code;
        session = "lost";
      }
    }
    const prompt = readFileSync(args.first, "utf8");
    let code: number;
    [code, , calls] = await reviewTurn(args, prompt, path, previous, false, rt);
    return code;
  } catch (error) {
    if (!isOsError(error)) throw error;
    rt.emit(`::warning::Could not run the Claude Code review: ${errorText(error)}`);
    return 1;
  } finally {
    writeJson(args.sight, { session, last_head: lastHead, repoql_calls: calls });
  }
}

/** The key Claude Code signs in with. It takes one before it tries anything else. */
const keyOf = (environ: NodeJS.ProcessEnv) => CREDENTIALS.find((name) => environ[name]);

/** Install Claude Code when it is missing, and require a credential it can use unattended. */
export async function prepare(rt: Runtime, mint: Mint): Promise<number> {
  try {
    if (rt.which("claude") === null) {
      rt.emit("Installing Claude Code.");
      if ((await runCommand(rt, "npm", ["install", "--global", "@anthropic-ai/claude-code"])) || rt.which("claude") === null) {
        rt.emit("::error::Claude Code could not be installed with npm. Install it before the review action.");
        return 1;
      }
    }
  } catch (error) {
    if (!isOsError(error)) throw error;
    rt.emit(`::error::Claude Code could not be prepared: ${errorText(error)}`);
    return 1;
  }
  const key = keyOf(rt.environ);
  const federation = federationOf(rt.environ);
  if (key) {
    if (federation.state !== "absent") rt.emit(`::notice::${key} is set, so Claude Code signs in with it and not through workload identity federation.`);
    return 0;
  }
  if (federation.state === "incomplete") {
    rt.emit(`::error::Claude Code cannot sign in through workload identity federation: ${federation.missing} is not set on the job.`);
    return 1;
  }
  if (federation.state === "github") {
    try {
      // What the federation rule has to match, for whoever reads this log because it did not.
      rt.emit(`Claude Code signs in through workload identity federation, as ${subjectOf(await mint(AUDIENCE))}.`);
    } catch (error) {
      rt.emit(
        "::error::Claude Code cannot sign in through workload identity federation: GitHub gave this job no identity token. " +
          `Give the review job the permission \`id-token: write\`. ${errorText(error)}`,
      );
      return 1;
    }
    return 0;
  }
  if (federation.state === "supplied" || existsSync(join(claudeHome(rt.environ), ".credentials.json"))) return 0;
  rt.emit(
    "::error::Claude Code has no credential. Set ANTHROPIC_API_KEY, or CLAUDE_CODE_OAUTH_TOKEN from " +
      "`claude setup-token`, from a secret on the job. To sign in without a key, set ANTHROPIC_FEDERATION_RULE_ID and " +
      "ANTHROPIC_ORGANIZATION_ID; the README says how.",
  );
  return 1;
}

/** Run with an identity Claude Code can sign in with, when that is how it signs in, and keep what it was given for redaction. */
async function signedIn(rt: Runtime, mint: Mint, given: string[], use: (rt: ClaudeRuntime) => Promise<number>): Promise<number> {
  const { state } = federationOf(rt.environ);
  if (keyOf(rt.environ) || state === "absent" || state === "incomplete") return use(rt);
  const identity = new Identity(state === "github" ? mint : null, rt.emit, rt.environ);
  try {
    return await use({ ...rt, signIn: async () => {
      await identity.renew();
      return identity.environment;
    } });
  } finally {
    identity.end();
    given.push(...identity.secrets());
  }
}

/** Claude Code has no archive command: the record and the transcript are deleted. */
export async function archive(repo: string, number: number, rt: Runtime): Promise<number> {
  const path = sessionPath(repo, number, rt.environ);
  if (!existsSync(path)) {
    rt.emit(`No Claude Code review session to archive for ${repo}#${number}.`);
    return 0;
  }
  try {
    const session = readSession(path);
    const projects = join(claudeHome(rt.environ), "projects");
    for (const project of readdirSync(projects)) {
      if (project.startsWith(".")) continue;
      unlinkMissingOk(join(projects, project, `${session.session_id}.jsonl`));
    }
  } catch (error) {
    if (!isOsError(error) && !isValueError(error)) throw error;
  } finally {
    try {
      unlinkMissingOk(path);
    } catch (error) {
      if (!isOsError(error)) throw error;
      rt.emit(`::warning::Could not delete the Claude Code session record: ${errorText(error)}`);
    }
  }
  rt.emit(`Archived Claude Code review session for ${repo}#${number}.`);
  return 0;
}

/** The permission mode, the model and the rql as Claude Code arguments, before the caller's own. */
export function wiredArgs(args: RunArgs): string[] {
  // Unattended: a headless turn denies every tool it would otherwise ask
  // about. First, so the caller's own arguments override it.
  const wired = ["--permission-mode", "bypassPermissions"];
  if (args.model) wired.push("--model", args.model);
  if (args.rql) {
    // Only this server, so a repository's own .mcp.json cannot replace it;
    // the caller may add more with its own --mcp-config.
    wired.push("--strict-mcp-config", "--mcp-config", jsonDumps({ mcpServers: { repoql: { command: args.rql, args: ["mcp"] } } }));
  }
  return [...wired, ...args.agentArgs];
}

export function createClaudeAdapter(deps: AdapterDeps & { mint?: Mint } = {}): Adapter {
  const rt = runtime(deps, 600_000);
  const mint = deps.mint ?? getIDToken;
  const given: string[] = [];
  return {
    name: "claude",
    prepare: () => prepare(rt, mint),
    stateDirs: () => stateDirs(rt.environ),
    holds: (repo, pr) => sessionFiles(sessionPath(repo, pr, rt.environ)),
    run: (args) => signedIn(rt, mint, given, (signed) => run({ ...args, agentArgs: wiredArgs(args) }, signed)),
    secrets: () => given,
    archive: (repo, pr) => archive(repo, pr, rt),
  };
}
