# Changelog

## 1.4.0 (unreleased; ships with #700)

- **`$foundry-start` (Agent sign-in v2, #700).** Pick a project, then an
  agent, then optionally the watch loop. No API key: the MCP server signs the
  session in through the `foundry` CLI (v0.2.0+) and your `foundry login`.
  Five new tools drive it: `foundry_status`, `foundry_projects`,
  `foundry_agents`, `foundry_claim` and `foundry_release`. Ported from the
  Claude Code plugin (#699); `mcp/lease.js` is the same code.
- The MCP tools use the session's agent right after the claim, with no
  restart. Credential order: `FOUNDRY_API_KEY`, then this session's agent,
  then the legacy `active-lease.json` (with a notice).
- One lease per Codex session, in `~/.foundry/sessions/<codex pid>.json`, so
  two sessions can work as two agents. The claiming server heartbeats it,
  re-claims it once after a 401, and releases it when Codex exits. Codex has
  no end-of-session hook; Foundry's 15-minute idle timeout is the backstop.
- `$foundry-agents` is now an alias for `$foundry-start`.
- Installers: no API key step. `env_vars` also forwards `FOUNDRY_HOME`,
  `FOUNDRY_BIN` and `FOUNDRY_ENV` (Codex passes a server nothing else), and
  `mcp/lease.js` is installed beside the registry script as
  `~/.codex/scripts/foundry-lease.js`. Uninstall removes both.
- Fixed: the skills called `scripts$foundry-registry.js`, which a shell reads
  as `scripts-registry.js` (a `/` turned into `$` in the #527 rename).

## 1.3.0 (unreleased; ships with #688)

- **Acceptance criteria (#688).** `create_story` takes an optional
  `acceptance_criteria` (HTML): the plain-language steps a tester follows to
  check the work once it is deployed. `update_story` already forwarded the
  field in `patch`, and `get_story` already returned it.

## 1.2.0 (unreleased; ships with the EP-20 rollout)

- **Assets (EP-20, #679).** Two new tools. `asset_get` reads an asset (by
  `asset_id`, or `attachment_id` to start from a file) with its version tree
  and where each version is used. `asset_add_version` uploads a local file as
  a child of `parent_version_id`, optionally moving a story's or epic's
  attachment list to it (`story_number` / `epic_number`) and recording a
  `note`. Files over 10 MB go through an upload slot when the server offers
  one; smaller files, or servers without a bucket, go as multipart. The
  result says which (`via`). Argument names are the REST fields exactly.
- `scripts/test-asset-tools.js`, run in CI: the asset tools against a stub
  API, and against a real stack when `FOUNDRY_E2E_*` is set.

## 1.1.0 (unreleased; ships with the EP-19 rollout)

- **Handoffs report token spend (#660).** `update_story` with a patch that
  hands the story to someone else (`owner_id` set to another user or null, or
  `unset: ["owner_id"]`) now includes your spend since claim in that same
  PATCH, the way `finish` does. Before this, only `finish` reported, so an
  agent that handed a story on (a PM or Architect lane) was never credited.
  The server files it under the caller's own row (#540). Assigning a story to
  yourself, or a patch that sets token fields explicitly, is sent unchanged.
- `scripts/test-handoff-tokens.js`, run in CI.
- **Craft apps (EP-19, #666).** Five new tools: `craft_tools`, `craft_open`,
  `craft_call`, `craft_save` and `craft_close`, wrapping Draft's craft
  gateway. `craft_call` passes the app's MCP result through unchanged, so a
  screenshot reaches the client as image content. A session notice (restored
  or reset) is shown first, as text.
- `SERVER_INFO` reports the release version (it had stayed at 0.8.0).
- `scripts/test-craft-tools.js`, run in CI: the craft tools against a stub
  API, over the real stdio transport.

Earlier releases predate this file; see the release tags.
