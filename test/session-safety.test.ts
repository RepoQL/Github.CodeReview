/** What may leave a runner as a reviewer's session, and whose session may come back to it. */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { gunzipSync, zstdCompressSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type Artifact, newestSession } from "../src/actions/review.js";
import type { Adapter } from "../src/harness/adapter.js";
import { createClaudeAdapter } from "../src/harness/claude.js";
import { createCodexAdapter } from "../src/harness/codex.js";
import { createOpencodeAdapter } from "../src/harness/opencode.js";
import { packState } from "../src/job.js";

const OURS = "01a2897a-8c91-7bd0-9542-ec0c33a3cc16";
const OTHER = "5238970c-bb3a-4071-b40f-9f74db60d479";

describe("a session artifact", () => {
  let home: string;
  beforeEach(() => (home = mkdtempSync(join(tmpdir(), "session-"))));
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const put = (path: string, content: string | Buffer = "{}") => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), content);
  };

  const record = (id: string) => JSON.stringify({ session_id: id, head: "abc" });

  async function packed(adapter: Adapter, secrets: string[] = []): Promise<Record<string, string>> {
    const out = join(home, "out", "session.json.gz");
    packState(out, await adapter.stateDirs(), secrets, home, adapter.holds?.("acme/widgets", 7));
    const { files } = JSON.parse(gunzipSync(readFileSync(out)).toString()) as { files: { path: string; content: string }[] };
    return Object.fromEntries(files.map((file) => [relative(home, join(home, file.path)), Buffer.from(file.content, "base64").toString()]));
  }

  it("holds one pull request's Claude Code session, and none of the user's others or their memory", async () => {
    put("review-sessions/acme/widgets/7.json", record(OURS));
    put("review-sessions/acme/widgets/71.json", record(OTHER));
    put("review-sessions/acme/private/7.json", record(OTHER));
    put(`projects/-w/${OURS}.jsonl`);
    put(`projects/-w/${OURS}/subagents/agent-1.jsonl`);
    put(`projects/-w/${OTHER}.jsonl`);
    put("projects/-w/memory/MEMORY.md", "private");
    expect(Object.keys(await packed(createClaudeAdapter({ environ: { CLAUDE_CONFIG_DIR: home } }))).sort()).toEqual([
      `projects/-w/${OURS}.jsonl`, `projects/-w/${OURS}/subagents/agent-1.jsonl`, "review-sessions/acme/widgets/7.json",
    ]);
  });

  it("holds one pull request's Codex session, compressed or not, with its secrets scrubbed", async () => {
    const secret = "sk-proj-abcdefgh";
    put("review-sessions/acme/widgets/7.json", record(OURS));
    put(`sessions/2026/12/13/rollout-2026-12-13T20-23-13-${OURS}.jsonl.zst`, zstdCompressSync(Buffer.from(`{"key":"${secret}"}\n`)));
    put(`sessions/2026/12/13/rollout-2026-12-13T20-23-14-${OTHER}.jsonl`);
    expect(await packed(createCodexAdapter({ environ: { CODEX_HOME: home } }), [secret])).toEqual({
      "review-sessions/acme/widgets/7.json": record(OURS),
      [`sessions/2026/12/13/rollout-2026-12-13T20-23-13-${OURS}.jsonl`]: '{"key":"[REDACTED]"}\n',
    });
  });

  it("holds one pull request's opencode record and export", async () => {
    put("opencode/review-sessions/acme/widgets/7.json", record("ses_7"));
    put("opencode/review-sessions/acme/widgets/7.transcript.json");
    put("opencode/review-sessions/acme/widgets/8.json", record("ses_71"));
    put("opencode/review-sessions/acme/widgets/8.transcript.json");
    expect(Object.keys(await packed(createOpencodeAdapter({ environ: { XDG_DATA_HOME: home } }))).sort()).toEqual([
      "opencode/review-sessions/acme/widgets/7.json", "opencode/review-sessions/acme/widgets/7.transcript.json",
    ]);
  });

  it("holds no transcript when the record cannot be read", async () => {
    put("review-sessions/acme/widgets/7.json", "not json");
    put(`projects/-w/${OTHER}.jsonl`);
    expect(Object.keys(await packed(createClaudeAdapter({ environ: { CLAUDE_CONFIG_DIR: home } })))).toEqual(["review-sessions/acme/widgets/7.json"]);
  });
});

describe("the session a review restores", () => {
  const artifact = (id: number, created_at: string, from: Artifact["workflow_run"], expired = false): Artifact =>
    ({ id, created_at, expired, ...(from ? { workflow_run: from } : {}) });

  it("is the newest one a run of this repository's own code saved", () => {
    const own = { repository_id: 1, head_repository_id: 1 };
    expect(newestSession([
      artifact(1, "2026-12-01T00:00:00Z", { id: 11, ...own }),
      artifact(2, "2026-12-02T00:00:00Z", { id: 12, ...own }),
      artifact(3, "2026-12-03T00:00:00Z", { id: 13, ...own }, true),
      // Uploaded under the same name by a fork's pull request.
      artifact(4, "2026-12-04T00:00:00Z", { id: 14, repository_id: 1, head_repository_id: 2 }),
      // Of an origin GitHub does not state.
      artifact(5, "2026-12-05T00:00:00Z", { id: 15 }),
      artifact(6, "2026-12-06T00:00:00Z", undefined),
    ])).toEqual({ id: 2, runId: 12 });
    expect(newestSession([])).toBeNull();
  });
});
