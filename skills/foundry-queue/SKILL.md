---
name: foundry-queue
description: "Show the Foundry/Draft agent queue — a read-only snapshot of the stories waiting to be worked."
---

Read-only. Do not claim, start, or modify any story.

1. Call the `queue` tool from the `foundry` MCP server. It uses
   `FOUNDRY_API_KEY` if set, otherwise the agent this session picked with
   `$foundry-start`. If it reports "No Foundry agent selected", tell me to
   run `$foundry-start`, and stop.
2. Summarize the stories that still need work (i.e. not yet finished
   or accepted): story number, type, state, points, and title — in the
   queue's priority order.
3. Stop there. To actually pick something up, run
   `$foundry-work`.
