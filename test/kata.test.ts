/** The kata's order is what makes it work: the question first, and how to find faults only behind it. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { openingQuestion } from "../src/job.js";
import { validRecord } from "../src/render.js";

const ROOT = join(import.meta.dirname, "..");
const text = (...path: string[]) => readFileSync(join(ROOT, ...path), "utf8");
const links = (page: string) => [...page.matchAll(/\]\(([a-z-]+\.md)\)/g)].map((match) => match[1]!);

it("a first look names no review, record or fault before the question is answered", () => {
  const question = openingQuestion(join(ROOT, "kata"));
  expect(question.startsWith("A colleague is about to merge a change.")).toBe(true);
  expect(question).toContain(`](${join(ROOT, "kata", "does-it-work.md")})`);
  for (const page of [question, text("prompts", "first.md")]) expect(page.replaceAll(ROOT, "")).not.toMatch(/\breview|\brecord|\bfinding|\bfault|\bverdict/i);
  expect(text("prompts", "first.md")).not.toContain("does-it-work");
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
