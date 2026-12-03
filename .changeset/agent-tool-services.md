---
"e2e": patch
"@e2e-dev/core": patch
---

Allow entries in `agents.<name>.tools` to be functions that receive the config's `services` and return a `defineTool` tool, so agent tools can call configured services. Cached replay now stops at read-only project tool calls too so the agent doesn't replay stale data. [Project tools](https://e2e.com/docs/tools#use-a-service-from-a-tool)
