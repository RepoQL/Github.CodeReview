import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const PACK = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * Run the review action as the runner does (review/main.js, so the committed bundle), with an agent that only writes
 * a record, against a server standing in for GitHub and the artifact store. The store never answers a block of the
 * first `stalledAttempts` uploads, as a connection that stopped making progress would not.
 */
async function reviewAgainstAStalledStore(stalledAttempts: number): Promise<{ code: number | null; signal: string | null; log: string }> {
  const temp = mkdtempSync(join(tmpdir(), "stall-"));
  const server = createServer();
  try {
    return await reviewIn(temp, server, stalledAttempts);
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(temp, { recursive: true, force: true });
  }
}

async function reviewIn(temp: string, server: Server, stalledAttempts: number): Promise<{ code: number | null; signal: string | null; log: string }> {
  mkdirSync(join(temp, "review"));
  // What the setup action leaves for the review.
  writeFileSync(join(temp, "review", "pr.json"), "{}");
  writeFileSync(join(temp, "summary"), "");
  writeFileSync(join(temp, "adapter.cjs"), `
    if (process.argv[2] === "run") {
      const fs = require("fs");
      fs.copyFileSync("fixtures/record.json", process.argv[process.argv.indexOf("--record") + 1]);
      fs.writeFileSync(process.argv[process.argv.indexOf("--sight") + 1], '{"repoql_calls":1}');
    }`);
  const cert = join(temp, "cert");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(temp, "key"), "-out", cert,
    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  let uploads = 0;
  let url = "";
  server.setSecureContext({ cert: readFileSync(cert), key: readFileSync(join(temp, "key")) });
  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    if (request.method === "PUT") {
      // A block, or the block list, of the upload this URL was signed for.
      if (Number(/\/upload-(\d+)/.exec(request.url ?? "")?.[1]) > stalledAttempts) response.writeHead(201).end();
      return;
    }
    const name = (request.url ?? "").split("?")[0]!.split("/").pop() ?? "";
    const answers: Record<string, unknown> = {
      "1": JSON.parse(readFileSync(join(PACK, "fixtures/github.json"), "utf8")).pr,
      graphql: { data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: {} } } } } },
      ListArtifacts: { artifacts: [] },
      FinalizeArtifact: { ok: true, artifact_id: "1" },
    };
    if (name === "CreateArtifact") answers.CreateArtifact = { ok: true, signed_upload_url: `${url}/container/upload-${++uploads}` };
    response.end(JSON.stringify(answers[name] ?? []));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const child = spawn(process.execPath, ["review/main.js"], {
    cwd: PACK,
    // Long after the action has said how it ended: a process still alive then is waiting on the abandoned request.
    timeout: 45_000,
    env: {
      PATH: process.env.PATH, RUNNER_TEMP: temp, INPUT_AGENT: join(temp, "adapter.cjs"), "INPUT_SESSION-STORE": "runner",
      REVIEW_PR: "1", REVIEW_RQL: "/usr/bin/true", REVIEW_HOST_PID: "", GITHUB_REPOSITORY: "a/b",
      GITHUB_API_URL: url, GITHUB_STEP_SUMMARY: join(temp, "summary"), NODE_EXTRA_CA_CERTS: cert,
      ACTIONS_RESULTS_URL: url, ACTIONS_ARTIFACT_UPLOAD_TIMEOUT_MS: "1000",
      ACTIONS_RUNTIME_TOKEN: `e30.${Buffer.from('{"scp":"Actions.Results:a:b"}').toString("base64url")}.x`,
    },
  });
  let log = "";
  child.stdout.on("data", (chunk) => (log += chunk));
  child.stderr.on("data", (chunk) => (log += chunk));
  const [code, signal] = (await once(child, "close")) as [number | null, string | null];
  return { code, signal, log };
}

describe("the review action, when an upload stalls and its request never ends", () => {
  it.concurrent("fails by name and exits once every attempt has stalled", async () => {
    const { code, signal, log } = await reviewAgainstAStalledStore(3);
    expect(log).toMatch(/::error::.*review-1-1.*3 attempts.*Upload progress stalled/);
    expect({ code, signal }, log).toEqual({ code: 1, signal: null });
  }, 60_000);

  it.concurrent("succeeds and exits when the second attempt is kept", async () => {
    const { code, signal, log } = await reviewAgainstAStalledStore(1);
    expect(log).toMatch(/::warning::Uploading review-1-1 failed on attempt 1 of 3; trying again/);
    expect(log).not.toMatch(/::error::/);
    expect({ code, signal }, log).toEqual({ code: 0, signal: null });
  }, 60_000);
});
