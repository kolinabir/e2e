---
"e2e": patch
"@e2e-dev/core": patch
---

Allow cached replay to run project tools directly instead of handing off to the model: replay continues when a tool returns the same output digest, or when fresh values from structured JSON outputs bind into later actions and end anchors. [Replay cache](https://e2e.com/docs/cache#limits-and-gaps)
