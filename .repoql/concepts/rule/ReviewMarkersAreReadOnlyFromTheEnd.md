---
description: "Recover a review's identity and state only from the markers the publisher wrote at the end of a text, never by searching the text for them."
tags:
  - "code review agent"
  - "review markers"
  - "review:finding"
  - "review:state"
  - "trailingMarkers"
  - "render.ts"
  - "pull-request.ts"
  - "quoted evidence"
  - "proof"
category: rule
universal: false
relevance: "file:///src/**"
verification: "file:///src/render.ts#symbol=trailingMarkers"
ttl: 180
---

## Capsule: ReviewMarkersAreReadOnlyFromTheEnd

**Invariant**
Recover a review's identity and state only from the markers the publisher wrote at the end of a text, never by searching the text for them.

**Why**
A reviewer's proof quotes whatever shows the defect, and when the defect is in the review tooling the proof quotes markers. Searching a thread or a review body for a marker then finds the quoted one. That happened twice in one day: a quoted finding marker renamed its own thread, so the fix was approved with no confirmation, and a quoted state marker inside a tilde fence would have suppressed a confirmation. Skipping code fences is a parser for someone else's markdown and always one format behind. The publisher writes its markers after everything a reviewer wrote, so reading only the trailing run of marker lines makes a quoted marker impossible to mistake, in any kind of block or none.

**Example**
A thread's root comment ends with `<!-- review:finding <id> -->`. A reply that changes state ends with `<!-- review:state <id> <state> -->`. A review body ends with the markers of everything it published without a thread, then `<!-- review:record ... -->`. `trailingMarkers` in `src/render.ts` is the only reader. The reviewer proposed this itself, as the lesson of its own findings.
