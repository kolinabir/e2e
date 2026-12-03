---
"e2e": patch
"@e2e-dev/core": patch
---

Allow `agents.<name>.tools` entries to be synchronous factory functions `({ services }) => defineTool(...)` so agent tools can call configured services with full type inference. Also record a replay cache gap when read-only project tools run (old recordings without a gap replay as recorded until re-recorded), serialize turns in order, bound structured tool outputs, mark project tool outputs as untrusted data in `BASE_RULES` and `ASSERT_RULES`, and harden tool-result and tool-definition redaction for cycles, null-prototype objects, maps, sets, and errors.
