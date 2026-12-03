---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/acp': patch
---

`e2e mcp` starts a shared app command again when it exits on its own: before, every session opened after the exit landed on an empty page until all the open sessions had closed. The server logs the exit, with the command's recent output when the command sets `log`. The `open_session` and `call` tools, and the step tools `@e2e-dev/acp` serves to a coding agent, now carry `openWorldHint: true`, since they return what the app shows.
