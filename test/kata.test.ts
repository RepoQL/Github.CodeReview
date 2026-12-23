/** The kata's order is what makes it work: the question first, and how to find faults only behind it. */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { hostFailedPrompt, openingQuestion, prompts } from "../src/job.js";
import { validRecord } from "../src/render.js";

const ROOT = join(import.meta.dirname, "..");
const text = (...path: string[]) => readFileSync(join(ROOT, ...path), "utf8");
const links = (page: string) => [...page.matchAll(/\]\(([a-z-]+\.md)\)/g)].map((match) => match[1]!);

/** The whole first message, as the agent receives it. */
function firstMessage(host = ""): string {
  const out = mkdtempSync(join(tmpdir(), "kata-"));
  try {
    const kata = join(ROOT, "kata");
    prompts(join(ROOT, "prompts"), out, {
      host, pr: "7", repo: "o/r", title: "Name a budget that works", base_ref: "main", head_sha: "a".repeat(40),
      kata, question: openingQuestion(kata), brief: "/t/pull-request.md", answer: "/t/answer.md", scratch: "/t/scratch", instructions: "",
    });
    return readFileSync(join(out, "first.md"), "utf8");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

it("the first message names no review, record or fault before the question is answered", () => {
  const question = openingQuestion(join(ROOT, "kata"));
  expect(question.startsWith("A colleague is about to merge a change.")).toBe(true);
  expect(question).toContain(`](${join(ROOT, "kata", "does-it-work.md")})`);
  const failed = hostFailedPrompt("The host exited.", ["/t/rql-host.log"], "/w/pr", "/t/host-diagnosis.md");
  for (const message of [firstMessage(), firstMessage(failed)]) {
    expect(message).toContain(question.trim());
    expect(message).not.toContain("{{");
    expect(message.replaceAll(ROOT, "")).not.toMatch(/review|\brecord|\bfinding|\bfault|\bverdict/i);
  }
});

it("each page leads to the next and no further", () => {
  expect(links(text("kata", "SKILL.md"))).toEqual(["does-it-work.md"]);
  expect(new Set(links(text("kata", "does-it-work.md")))).toEqual(new Set(["record.md"]));
  for (const page of ["does-it-work.md", "record.md"]) expect(existsSync(join(ROOT, "kata", page))).toBe(true);
});

it("the example record is one the publisher takes", () => {
  const examples = [...text("kata", "record.md").matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) => JSON.parse(match[1]!) as unknown);
  expect(examples).toHaveLength(1);
  expect(validRecord(examples[0])).toBe(true);
});
