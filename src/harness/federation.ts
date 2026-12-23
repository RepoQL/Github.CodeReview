/**
 * Sign Claude Code in without a key, through Anthropic's workload identity federation.
 *
 * Claude Code does the exchange itself: it reads a GitHub identity token from a file and trades it for access, and does so
 * again whenever that access is about to end. Anthropic gives at most twice what is left of the identity token, so ten
 * minutes for GitHub's five, and takes each token once. So the file has to be kept fresh for as long as a review runs.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { errorText, isObject } from "./adapter.js";

export const AUDIENCE = "https://api.anthropic.com";

const RULE = "ANTHROPIC_FEDERATION_RULE_ID";
const ORGANIZATION = "ANTHROPIC_ORGANIZATION_ID";

/** Mint an identity token for an audience: `core.getIDToken`. */
export type Mint = (audience: string) => Promise<string>;

export type Federation =
  | { state: "absent" }
  | { state: "incomplete"; missing: string }
  /** The job brings an identity token of its own, from another provider, and keeps it fresh itself. */
  | { state: "supplied" }
  | { state: "github" };

/** What the job's environment says of federation. The rule is what asks for it: nothing else uses its name. */
export function federationOf(environ: NodeJS.ProcessEnv): Federation {
  if (!environ[RULE]) return { state: "absent" };
  if (!environ[ORGANIZATION]) return { state: "incomplete", missing: ORGANIZATION };
  if (environ.ANTHROPIC_IDENTITY_TOKEN_FILE || environ.ANTHROPIC_IDENTITY_TOKEN) return { state: "supplied" };
  return { state: "github" };
}

/** Who GitHub says the job is, which is what a federation rule has to match. Not a secret; the token it comes from is. */
export function subjectOf(token: string): string {
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return isObject(claims) && typeof claims.sub === "string" ? claims.sub : "";
  } catch {
    return "";
  }
}

/**
 * What Claude Code signs in with during a review: a file holding an unused identity token, and a folder of its own for
 * the access it is given. In the home folder of a self-hosted runner, that access would outlive the job.
 */
export class Identity {
  private readonly folder: string;
  private readonly file: string;
  private readonly held = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private ended = false;

  /** Without `mint`, the job brings its identity token, and only what comes of it is looked after here. */
  constructor(
    private readonly mint: Mint | null,
    private readonly emit: (line: string) => void,
    environ: NodeJS.ProcessEnv,
    private readonly every = 60_000,
  ) {
    // Not the folder of the review's files, which is uploaded.
    this.folder = mkdtempSync(join(environ.RUNNER_TEMP || tmpdir(), "anthropic-"));
    this.file = mint ? join(this.folder, "identity-token") : environ.ANTHROPIC_IDENTITY_TOKEN_FILE ?? "";
  }

  /** What Claude Code needs in its environment to sign in with this identity. */
  get environment(): NodeJS.ProcessEnv {
    return { ANTHROPIC_CONFIG_DIR: this.folder, ...(this.mint ? { ANTHROPIC_IDENTITY_TOKEN_FILE: this.file } : {}) };
  }

  /**
   * Put an unused token in the file, and keep doing so. Called before each process, which exchanges one as it starts.
   * Only the first has to succeed: a token already there is good for minutes yet, and the next minute tries again.
   */
  async renew(): Promise<void> {
    try {
      const token = await this.mint?.(AUDIENCE);
      if (this.ended) return;
      if (token) {
        // Replaced whole, because Claude Code can read it at any moment.
        writeFileSync(`${this.file}.new`, token, { mode: 0o600 });
        renameSync(`${this.file}.new`, this.file);
      }
    } catch (error) {
      if (!this.timer) throw error;
      this.emit(`::warning::Could not renew the GitHub identity token: ${errorText(error)}`);
    }
    this.collect();
    this.timer ??= setInterval(() => void this.renew(), this.every).unref();
  }

  /** Remember the token and the access there now, so that they can be scrubbed from what is uploaded. */
  private collect(): void {
    const cache = join(this.folder, "credentials", "federation");
    const files = existsSync(cache) ? readdirSync(cache).map((name) => join(cache, name)) : [];
    try {
      if (this.file) this.held.add(readFileSync(this.file, "utf8").trim());
    } catch {
      // The job named a file that is not there. Claude Code says so when it looks for it.
    }
    for (const file of files) {
      try {
        const kept: unknown = JSON.parse(readFileSync(file, "utf8"));
        if (isObject(kept) && typeof kept.access_token === "string") this.held.add(kept.access_token);
      } catch {
        // A file Claude Code is writing: the next look finds it whole.
      }
    }
  }

  /** Every credential this identity was or was given. */
  secrets(): string[] {
    return [...this.held];
  }

  /** Stop renewing, and leave nothing on the runner. */
  end(): void {
    this.ended = true;
    clearInterval(this.timer);
    this.collect();
    rmSync(this.folder, { recursive: true, force: true });
  }
}
