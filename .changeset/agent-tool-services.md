---
"e2e": patch
"@e2e-dev/core": patch
---

An `agents.<name>.tools` entry can now be a function `({ services }) => defineTool(...)`, so agent tools can call configured services typed from the config's `services`. Steps that call a read-only project tool now replay from cache only up to that call and finish live (re-record older steps to pick this up), and oversized structured tool outputs are trimmed at the same size limit as text.
