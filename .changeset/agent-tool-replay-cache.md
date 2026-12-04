---
"e2e": patch
"@e2e-dev/core": patch
"@e2e-dev/mobile": patch
---

Allow cached replay to run project tools directly instead of handing off to the model: replay continues when a tool returns the same output, or when only the JSON output fields later actions use have changed, whose fresh values fill those actions and the end anchors. [Replay cache](https://e2e.com/docs/cache#limits-and-gaps)
