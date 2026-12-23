---
description: "Nothing an agent sees before it has decided whether a change should exist may say that a review, a verdict or a list of findings is coming."
tags:
  - "kata"
  - "progressive disclosure"
  - "judgment"
  - "output schema"
  - "prompt"
  - "over-complicated"
  - "wrong problem"
category: rule
universal: false
relevance: "file:///kata/**;file:///prompts/**;file:///src/harness/**;file:///src/job.ts"
---

## Capsule: TheFormComesAfterTheJudgment

**Invariant**
Nothing an agent sees before it has decided whether a change should exist may say that a review, a verdict or a list of findings is coming.

**Why**
An agent that knows it will fill in a form starts filling it in. A refactor that a person later closed for adding complexity was replayed offline with one model. Asked only "should we have this?", the agent named the real fault six times in six. Asked the same question inside a review, it answered yes and went looking for bugs. Each of these brought that back in at least some runs: the question as a field of the record, the output schema passed when the agent starts, and a file whose frontmatter says it is for reviewing. With all three gone, it named the fault five times in five in a single pass.

**Example**
`openingQuestion` gives the agent the body of `kata/SKILL.md` without its frontmatter. The adapters pass no schema to the first turn. `does-it-work.md` and `record.md` are reached by links the agent follows once its answer is written.

**Depth**
- `test/kata.test.ts` composes the whole first message and holds it to this by its words. It once checked two of the three files the message is made of, and the third said "every review thread".
- A workflow's own `instructions` arrive in that message too, and no test sees them.
- The cost is a final message that is sometimes not a record, so the adapters ask the same session once more, held to the schema.
- A strong answer can end the search early. `does-it-work.md` therefore asks for the code to be examined as hard as if the answer had been yes.
- The judgment is worth hearing and not worth obeying. On eleven changes it had not been tuned on, a blind judge found that it would cut or replace part of 4 in 10 that were later dropped, and 2 in 12 that lasted. When it could block, it held nearly everything, often until something had been measured. So a wish for something else is put to a person as a decision, and only a fault blocks.
- The evidence is one model and a dozen changes, without RepoQL or GitHub. Replay before trusting it for another.
