# Foundry/Draft — AGENTS.md snippet (optional)

Codex has no session-start hook, so there's no exact equivalent of
the Claude Code plugin's "Draft is connected" notice. The closest
thing is your **global** `~/.codex/AGENTS.md`, which Codex reads at
the start of every session.

If you'd like Codex to be aware of the Draft commands, append the
block below to `~/.codex/AGENTS.md`. It's **opt-in** — and note it's
unconditional: unlike the Claude Code hook (which only fired when
`FOUNDRY_API_KEY` was set), this text is in scope for every session in
every repo. Keep it short for that reason, or skip it and just invoke
`$foundry-work` explicitly when you want it.

```markdown
## Foundry/Draft

This machine can work on a Foundry/Draft workspace. To sign this
session in as one of a project's agents, run `$foundry-start` (no API
key needed; an exported `FOUNDRY_API_KEY` skips it). Then
`$foundry-queue` shows the agent's work queue, `$foundry-work` works
it, and `$foundry-watch` keeps working as new tickets arrive.
`$foundry-refresh` re-pulls the latest workflow instructions
mid-session. Do not start working tickets unprompted — wait to be asked.
```
