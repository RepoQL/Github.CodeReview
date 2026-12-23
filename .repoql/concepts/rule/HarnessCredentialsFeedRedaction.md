---
description: "Every credential a review harness accepts is declared once, in the same list redaction scrubs from."
tags:
  - "review-agent"
  - "credentials"
  - "redaction"
  - "harness"
  - "adapter"
  - "secrets"
  - "opencode"
category: rule
universal: false
relevance: "file:///src/**"
---

## Capsule: HarnessCredentialsFeedRedaction

**Invariant**
Every credential a review harness accepts is declared once, in the same list redaction scrubs from.

**Why**
The reviewer holds its agent's key while it runs tools, so a key can land in a tool result, a transcript or a proof, and all of those leave the runner as artifacts and comments. When opencode was added, its adapter accepted OPENCODE_API_KEY, OPENROUTER_API_KEY and others from its own list, while redaction kept scrubbing only the earlier harnesses' keys, so those keys would have been uploaded unscrubbed. src/credentials.ts now declares every harness's keys, the adapters read their lists from it, and secretsOf scrubs all of it plus a name-pattern backstop. test/credentials.test.ts asserts every key an adapter accepts is in SECRET_NAMES.

**Example**
A new adapter that accepts MISTRAL_API_KEY adds it to src/credentials.ts and reads it from there, never from a list of its own.

**Depth**
- The name pattern (API_KEY, _TOKEN, _SECRET, _ACCESS_KEY, _PASSWORD) is a backstop, not the declaration: a key whose name does not match it is scrubbed only if it is listed.
- A credential the agent is given while it runs has no name in the environment. Claude Code signed in without a key holds one, so its adapter hands over what it was given through `secrets()`, and the review scrubs that too.
- Values shorter than eight characters are never scrubbed, so switches such as CLAUDE_CODE_USE_BEDROCK=1 are left alone.
- SeeAlso: a binary store (SQLite) can split a value across pages, so a secret is scrubbed from a session's logical export, never from the database file.
