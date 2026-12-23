---
description: North star for the code review agent — a reviewer that spends machine effort freely so a person's attention goes only where it is needed, proves its verdict, holds a fix to its cause, and is the last gate against needless complexity.
tags: [north-star, code-review, review-agent, pull-request, attention, verdict, proof, intent, root-cause, complexity, concepts, skills, memory, ci]
---

# Code Review Agent: What Great Looks Like

> The reviewer spends machine effort freely, so that a person's attention goes only where a person is needed.

An agent finishes a change it built against a plan and asks for it to be merged. The reviewer builds the change and runs it. It weighs it against the plan it was meant to deliver and against what the team has learned about this code. It comes back with two things. The first is for the author: a defect, shown with the code, the proof, and a fix the author can accept as written. The second is for the maintainer, because no agent can settle it. This is the fourth retry helper in the folder and each is a little different, so should they be folded into one now? The maintainer gets that one question and the lines it concerns, and says yes. The author accepts the fix and folds the helpers together, and the change gets smaller. The same reviewer, still holding what it learned the first time, confirms both. The verdict that follows is a single quiet line with the whole proof one click beneath it. The maintainer signs off without needing to open it.

---

## A Person's Attention, Only Where It Is Needed

- A maintainer should be able to sign off on a change from the verdict alone, and reread the change only when they choose to
- A maintainer should be able to choose how much rests on the verdict, from advice to the last word before merge
- A maintainer should be able to stay out of the exchange between author and reviewer until something needs a person
- A maintainer should be able to see at once whether a review holds a decision for them, apart from the defects the author will fix
- A maintainer should be able to answer that decision where they read it, from one question and the code it concerns

---

## Works, Delivers, Keeps to the Spirit

- An author should be able to learn what the change breaks, wherever it breaks: beyond the lines it touches, in another repository the team has imported, or only when it runs
- An author should be able to learn that the change works but misses its intent: it does not deliver the north star, design, or plan behind it, or it leaves one of them false
- An author should be able to have the change held to the purpose of each concept that bears on it, not to its wording

---

## The Cause, Not the Symptom

- A team should be able to have a change that works held because the fault it treats is still in the code
- An author should be able to learn that the change treats a symptom, and see where the fault begins and a path that still reaches it
- An author should be able to make the deeper fix and have it weighed by what it removes, not by how far it reaches
- An author should be able to keep a patch by saying why the cause cannot be fixed in this change, and have the reason remembered

````markdown
> [!WARNING]
> `ParseHeader` still returns null for an empty header, and this change guards one of its three callers.

| Caller | An empty header now |
|---|---|
| `ReadCommand` (this change) | refused with a message |
| [`ImportCommand`](…) | throws `NullReferenceException` |
| [`WatchCommand`](…) | throws `NullReferenceException` |

Make `ParseHeader` refuse an empty header, or say why it cannot.
````

---

## The Last Gate Against Complexity

- A team should be able to have a correct change stopped for a person's answer because it is more complicated than its purpose needs
- A maintainer should be able to settle whether to have a change, or only part of it, with the simpler change shown beside it
- A maintainer should be able to learn that the change adds one more of several nearly identical things, and see the others
- An author should be able to trust that no agent's taste holds the change: what is asked of it is a fault someone can see, or a person's decision
- An author should be able to keep what the change needs by saying why, and have the reason remembered

````markdown
> [!IMPORTANT]
> **A decision for a person.** Do you really need a fourth? This change adds the fourth retry helper in this folder, and each differs from the others by a line or two.

| Helper | What differs |
|---|---|
| [`RetryOnTimeout`](…) | fixed delay |
| [`RetryOnConflict`](…) | no delay, three attempts |
| [`RetryOnThrottle`](…) | takes the delay from the response |
| `RetryWithBackoff` (this change) | doubles the delay each attempt |

| Answer | Leads to |
|---|---|
| **Fold them now** | one helper that takes its delay as an argument, and three files fewer |
| **Keep the fourth** | the change merges as it is, and the next retry has four to choose from |
````

---

## Demonstrated, Not Asserted

- A maintainer should be able to see what a verdict rests on: what the reviewer demonstrated, what it only reasoned, and what it left unchecked
- A maintainer should be able to learn from a review what the checks already enforced on the change could not tell them
- A maintainer should be able to tell a change that was exercised in the running program from one that only passed its tests
- A maintainer should be able to read what did not sit right with the reviewer, or what it could not answer, apart from what it established
- A maintainer should be able to tell "nothing should hold this" from "I could not establish whether this is correct"
- An author should be able to reproduce any finding from the finding alone
- A reader, person or agent, should be able to open the proof behind a verdict or a finding where it stands, and ignore it when they do not need it
- An author should be able to keep the proof of a defect as the test that guards against it

````markdown
<details><summary>LGTM :shipit:</summary>

Yes. A refused read left the caller guessing, and naming a budget that works is the least that ends the guessing.

| | Basis | Detail |
|---|---|---|
| Every advertised budget is one that works | demonstrated | the read tests, a sweep of budgets over 144 file shapes, live reads at each advertised budget |
| The budget is corrected where it is computed | reasoned | every caller reads that value |
| ⚪ Not checked | | the multi-hour indexing benchmark |
| 🕷️ Spidey sense | | the floor and the ceiling are priced by different code, and I could not tell whether they can cross |

</details>
````

---

## Read in Seconds, Acted On in One Step

- A reader should be able to take the point of a finding from its first sentence, and stop there if that is enough
- A maintainer should be able to take in an approval as one quiet line
- A reader should be able to scan a review and see its state: what blocks, what is fixed, what is a note
- A reader should be able to see a problem that has a shape, such as a sequence, a race, or a dependency, as a picture
- A reader should be able to see the code a finding is about inside the finding, and reach that exact code in one step
- An author should be able to apply a suggested fix by accepting it, wherever the fix can be written as a change

````markdown
> [!WARNING]
> A refused read names a budget that is refused again.

Goes against [ActionableErrors](…): every error must lead back to the path.

[`Floor.cs`, lines 41–43](…)
```csharp
var floor = Price(cheapest);   // the cheapest rendering can itself be a refusal
```
```suggestion
var floor = Price(cheapestDeliverable);
```

<details><summary>Proof</summary>

- read at 10 tokens → "needs 113"
- read at 113 tokens → "needs 174"
- failing test attached

</details>
````

---

## A Reviewer That Remembers

- An author should be able to get a re-review that continues the earlier one, from a reviewer that remembers what it learned, what it checked, and what it raised
- An author should be able to fix what a review found and have the next review confirm each fix by the check that first showed the defect
- A maintainer should be able to decline a finding once and not see it again
- A team should be able to see which concept or past decision a finding rests on, and correct it when the finding is wrong
- A team should be able to have what a review teaches reach the next author before they write the code
- A team should be able to choose which matters of style and taste the reviewer raises

---

## A Reviewer for Any Repository

- A team should be able to add the reviewer to any repository and get the same way of reviewing from the first change, without teaching it how to review
- A team should be able to make the reviewer an expert in its codebase by writing concepts and skills, the same ones its other agents read
- A team should be able to change any part of its reviewer to fit its needs, and keep the rest as shipped
- A team should be able to learn from one page what the reviewer can read, what it can change, and what leaves the machine it runs on
- A maintainer should be able to tell a review made with full sight of the codebase from one made with less, and from no review at all

---

## What Great Looks Like

- A maintainer signs off on most changes in a minute. The hours they keep go to the few changes that hold a decision only a person can make.
- Authoring agents and the reviewer work through rounds on their own. Nobody counts the rounds, because no person paid for them.
- The codebase stays about as large as its problems. The third near-copy prompts the fold, so the tenth never arrives, and every later reader has less to hold.
- A fault is fixed once. Nobody meets it again by another path, and the guards that would have gathered around it are never written.
- Reviews get shorter as the repository gets older. Each concept the team captures and each finding it declines removes one kind of comment for good.
- Authors meet the reviewer's standard before review, because both read the same concepts and skills. The usual verdict is one quiet line.
- A finding is treated as a fact to fix. When people disagree, they disagree about whether the behavior matters, and the answer is captured so the question is not asked twice.

---

## We have failed if:

- the sign-off becomes a reflex, and a defect reaches main that the reviewer approved and a person would have caught
- people are asked so rarely that they no longer know the code well enough to make the decisions that reach them
- the proof is always folded away and never opened, so nobody notices when it stops being proof
- every review lists what the checks already ran, or voices an unease, until nobody reads either list
- the alerts, tables, pictures, and symbols become the noise they were meant to cut through
- authors strip out what a change needed, or fold near-copies into something harder to understand than the copies were, because agreeing was the quickest way through the gate
- authors rebuild what a small fix would have settled, because the deeper change was the quickest way through the gate
- what the reviewer remembers stops it looking: it defends its first conclusion, or a finding declined in one context hides a real defect in another
- the reviewer's reading of what a concept is for drifts from the team's, and no wording is left to settle the argument
