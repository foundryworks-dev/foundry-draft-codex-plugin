# Draft — ChatGPT Codex integration

Connects a [ChatGPT Codex](https://developers.openai.com/codex/) CLI
session to a [Foundry/Draft](https://app.foundryworks.dev) workspace
so an agent can see the work queue and pick up tickets.

It's the Codex counterpart to the
[Claude Code plugin](https://github.com/foundryworks-dev/foundry-draft-cc-plugin) —
same capabilities, expressed in Codex's idioms.

## How this differs from the Claude Code plugin

Codex has no plugin/marketplace system and no session-start hook, so
this isn't a packaged "plugin" — it's three pieces you wire into your
Codex home directory:

| Piece | Claude Code | Codex |
| --- | --- | --- |
| API access | MCP server (bundled) | **same MCP server** — `mcp/draft-mcp.js`, registered in `~/.codex/config.toml` |
| Commands | plugin slash commands → `/foundry:work`, `/foundry:watch`, … | skills in `~/.codex/skills/`, invoked by `$` mention → `$foundry-start`, `$foundry-work`, `$foundry-watch`, `$foundry-queue`, `$foundry-refresh` (`$foundry-agents` is an alias of start) |
| "Draft is connected" notice | `SessionStart` hook | no equivalent — an optional `~/.codex/AGENTS.md` snippet (see `AGENTS.snippet.md`) |
| Releasing the agent at session end | MCP server on exit, plus a `SessionEnd` hook | MCP server on exit only (no hook); Foundry's 15-minute idle timeout is the backstop |

The MCP server is byte-for-byte the same one the Claude Code plugin
ships — MCP is a standard protocol, so it's portable. (For now it's
copied into this repo; it may be extracted to a shared package later.)

> **Token-tracking note.** The MCP server's `claim_story` and
> `transition_story` tools auto-PATCH a story's `agent_tokens_used`
> field on the finish transition (and `update_story` does on a handoff
> that moves `owner_id` to someone else, #660) by reading the agent session's
> transcript file. Today that reader only knows the Claude Code
> transcript path (`~/.claude/projects/…`), so in a Codex session
> the bookkeeping gracefully short-circuits and leaves the field
> null. When the Codex CLI exposes its own session-token totals in
> a stable on-disk location, the same code path picks it up — only
> the transcript locator needs swapping. Until then, Codex users
> can still PATCH `agent_tokens_used` themselves via `update_story`
> if they have a count to record.

## Install

```bash
curl -fsSL https://dl.foundryworks.dev/install-codex.sh | sh
```

That's the Codex equivalent of "/plugin install": it fetches a
versioned, SHA-256-verified plugin tarball from `dl.foundryworks.dev`
(no `git clone`), installs it to `~/.foundry/codex-draft-plugin/<version>`
(with a `current` symlink for clean upgrades), and idempotently wires a
`[mcp_servers.foundry]` + `[mcp_servers.draft]` block into
`~/.codex/config.toml` — inside a marked `# BEGIN/END foundry-draft`
block, so re-running upgrades in place and your other config is never
touched. Both keys give you the same server under two tool prefixes
(`foundry` is the one to use; `draft` is the legacy name). Skills and the registry broker
client go into `~/.codex/skills/` and `~/.codex/scripts/`.

Pin a version with `FOUNDRY_CODEX_VERSION=v0.1.0`, or uninstall with:

```bash
curl -fsSL https://dl.foundryworks.dev/install-codex.sh | sh -s -- --uninstall
```

### Upgrading from the `draft-` prompts

The prompts were `/prompts:draft-work`, `/prompts:draft-queue` and so on.
They were renamed to `foundry-*` by #476, and became **skills** in #527 —
Codex stopped reading `~/.codex/prompts` entirely, so they are now
`$foundry-*`.

Re-running the installer copies the new skills in and removes the old
prompt files, which no longer do anything: as of #527 Codex reads
`~/.codex/skills/<name>/SKILL.md` and does **not** read a `prompts/`
directory at all. Any `~/.codex/prompts/draft-*.md` or `foundry-*.md` you
still have are inert — the installer deletes the ones it wrote, and you
can remove the rest:

```bash
rm -f ~/.codex/prompts/{draft,foundry}-{work,watch,queue,refresh,agents}.md
```

The MCP tools are unaffected; they still answer under both the `foundry`
and `draft` server names.

Nothing else moved: `DRAFT_API_KEY` / `DRAFT_API_URL`, the
`[mcp_servers.draft]` registration, and the `draft.foundryworks.dev` host
are all still supported.

### From a clone (development)

```bash
git clone https://github.com/foundryworks-dev/foundry-draft-codex-plugin
cd foundry-draft-codex-plugin
./scripts/install.sh
```

`scripts/install.sh` wires the config to point at your clone (rather than
a downloaded release) — handy when hacking on the plugin. Both installers
are idempotent.

**Requirement:** the MCP server is a Node script — Node 18+ must be on
`PATH` (it uses the built-in `fetch`). No npm dependencies, no build
step.

### Manual install

If you'd rather wire it up yourself:

1. Copy each `skills/foundry-*/` directory into `~/.codex/skills/`, and
   `scripts/foundry-registry.js` plus `mcp/lease.js` (as
   `foundry-lease.js`) into `~/.codex/scripts/`.
2. Add this to `~/.codex/config.toml` (use the absolute path to your
   clone):

   ```toml
   [mcp_servers.foundry]
   command = "node"
   args = ["/absolute/path/to/foundry-draft-codex-plugin/mcp/draft-mcp.js", "--server-key=foundry"]
   env_vars = ["FOUNDRY_API_KEY", "FOUNDRY_API_URL", "DRAFT_API_KEY", "DRAFT_API_URL", "FOUNDRY_HOME", "FOUNDRY_BIN", "FOUNDRY_ENV"]

   [mcp_servers.draft]
   command = "node"
   args = ["/absolute/path/to/foundry-draft-codex-plugin/mcp/draft-mcp.js", "--server-key=draft"]
   env_vars = ["FOUNDRY_API_KEY", "FOUNDRY_API_URL", "DRAFT_API_KEY", "DRAFT_API_URL", "FOUNDRY_HOME", "FOUNDRY_BIN", "FOUNDRY_ENV"]
   ```

   Both keys run the same script — the tool prefix a client exposes
   comes from the config key, not from the server, so two prefixes
   means two entries. One is enough if you only want `foundry`.
   `--server-key` tells the process which namespace it is serving.

   A hand-written entry is yours and no installer will touch it — but
   that also means an installer can't add its own without leaving two of
   the same TOML key, which Codex refuses to load. So if you later run
   either installer, it stops and asks you to delete these first. Only
   what sits inside the `# BEGIN/END foundry-draft` markers is managed.

   `env_vars` forwards those variables from your shell environment;
   Codex passes a server nothing else of yours. No key needs to be
   written anywhere: `$foundry-start` signs the session in. (`codex mcp
   add` is an alternative, but it sets fixed env values rather than
   forwarding them — the TOML block above is the recommended path.)

## Configure

Nothing, for most people. Install the `foundry` CLI and sign in once:

```sh
curl -fsSL https://dl.foundryworks.dev/install.sh | sh   # v0.2.0+
foundry login
```

Then run `$foundry-start` in each Codex session (see "Signing in").

For CI and headless use, export a key instead. It wins over
`$foundry-start`. **Never commit the API key.**

| Variable        | Required | Default                          | Purpose                                    |
| --------------- | -------- | -------------------------------- | ------------------------------------------ |
| `FOUNDRY_API_KEY` | no       | —                                | A workspace agent API key (`fdrk_…`); wins over `$foundry-start`. |
| `FOUNDRY_API_URL` | no       | `https://app.foundryworks.dev` | Override for a self-hosted Draft instance. |
| `FOUNDRY_BIN`     | no       | `foundry` on `PATH`, then `~/.local/bin` | Where the `foundry` CLI is.     |

**The `DRAFT_API_KEY` / `DRAFT_API_URL` names are still accepted** and are
not going away. `FOUNDRY_*` wins when both are set; otherwise `DRAFT_*` is
used and the plugin prints a one-line notice on stderr. Existing setups need
no change (#456).

### Signing in (`$foundry-start`)

`$foundry-start` lists your projects and the project's agents (who's free,
and who holds the rest: "held by Steve on mbp-2, 3 min ago"), and claims
the one you pick. The MCP tools work as that agent straight away, with no
restart.

- The `foundry` MCP server runs `foundry lease claim --session-pid <codex
  pid>`. Your own sign-in stays inside the CLI; only the agent's lease token
  reaches the plugin, and no tool result contains it.
- The lease goes in `~/.foundry/sessions/<codex pid>.json`. Codex starts both
  MCP servers as its direct children, so the second one finds the file by
  walking up to its parent; so does `~/.codex/scripts/foundry-registry.js
  resolve`. Two Codex sessions have two files, so they can work as two
  agents.
- Picking an agent someone else holds is refused, naming them. Your own other
  session, or anyone's if you're a project admin, can be taken over.
- The server heartbeats the lease, re-claims it once if it's lost, and
  releases it when Codex exits. **Codex has no session-end hook**, so if
  Codex is killed or the machine sleeps, Foundry frees the agent after 15
  idle minutes. To release by hand: `foundry lease status`, then
  `foundry lease release --session-pid` with the pid it lists.
- `~/.foundry/recent.json` remembers the last project and agent per repo, so
  the next `$foundry-start` there is one confirmation.

## Use

After install + restart, in a Codex session.

> **These are skills, not slash commands.** Mention one with a `$`
> sigil anywhere in your message — `$foundry-queue` — and Codex loads
> its instructions. Typing `/foundry-queue` does **nothing**, and Codex
> reports no error, so it reads as a broken install rather than the
> wrong sigil. The slash form belongs to the Claude Code plugin, where
> commands are namespaced under the plugin (`/foundry:queue`).

- **`$foundry-start`** — sign this session in as one of a project's
  agents: pick a project, then an agent, then optionally start the watch
  loop. See "Signing in".
- **`$foundry-queue`** — show the stories waiting in your agent
  queue (read-only).
- **`$foundry-work`** — work the queue: claim the top story,
  implement it, and finish it. Pass `STORY=<number>` to pick up a
  specific story instead of the top of the queue.
- **`$foundry-watch`** — the same loop, but an empty queue means
  wait and re-check rather than stop. Start it once and leave it: it
  polls until you interrupt. Pass a number of seconds to change the
  interval (default 300).
- **`$foundry-refresh`** — re-fetch Draft's authoritative
  operating instructions (the workspace context) from the API and adopt
  them as canonical for the rest of the session (read-only). Handy for a
  long-running session when the workflow rules may have changed
  server-side.
- **`$foundry-agents`** — the old name for `$foundry-start`; still works.

## MCP tools

The `draft` MCP server exposes:

| Tool                | What it does                                                    |
| ------------------- | --------------------------------------------------------------- |
| `whoami`            | The authenticated agent's identity.                             |
| `context`           | Draft's authoritative how-to-operate instructions.              |
| `queue`             | The agent work queue across all reachable projects.             |
| `get_story`         | One story by project id + number.                              |
| `list_comments`     | A story's comment thread.                                       |
| `story_activity`    | A story's activity timeline.                                    |
| `claim_story`       | Claim ownership (resolves your own user id).                    |
| `transition_story`  | Move a story through its state machine (start/finish/block/…).  |
| `comment`           | Post a comment on a story.                                      |
| `add_link`          | Attach a PR/commit URL to a story.                              |
| `create_story`      | File a new story (lands in the backlog for triage).             |
| `update_story`      | Patch arbitrary story fields (points, labels, …).               |
| `library_write`     | Create or update a Library wiki page by (project, slug).        |

### Craft apps (EP-19)

When a project has a craft app enabled (Figcraft first), the `context`
tool's project section carries a **Craft apps** block, and these five
tools drive it through Draft's gateway. They are app-agnostic, so the next
ArtCraft app needs no plugin release.

| Tool          | What it does                                                                  |
| ------------- | ----------------------------------------------------------------------------- |
| `craft_tools` | The app's tools and argument schemas, after Foundry's policy.                 |
| `craft_open`  | Open a session on a story: a new document, or an existing one by id.         |
| `craft_call`  | Run one app tool. The app's result comes back unchanged, images as images.    |
| `craft_save`  | Save the document as a new version on the story, with an optional label.     |
| `craft_close` | End the session (does not save).                                              |

Agents never see a runner address or secret: every call goes to Draft,
which checks the command policy, forwards it, and records it.
`scripts/test-craft-tools.js` runs these tools against a stub API.

### Assets (EP-20)

Every file attached to a story or epic, and every image pasted into a
description or comment, is an asset with versions. When you iterate on a
file that is already attached, add a version of it rather than uploading a
copy. The `context` tool's **Files and assets** section says the same to
agents.

| Tool                | What it does                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `asset_get`         | An asset's version tree, head, and where each version is used, by `asset_id` or `attachment_id`. |
| `asset_add_version` | Upload a local file as a child of `parent_version_id`; `story_number` / `epic_number` move that list to it. |

Files over 10 MB go straight to storage through an upload slot when the
server offers one, and as multipart otherwise; the result's `via` says
which. `scripts/test-asset-tools.js` runs the tools against a stub API, and
against a real stack when `FOUNDRY_E2E_API_URL`, `_TOKEN`, `_PROJECT` and
`_STORY` are set.

## Layout

```
mcp/draft-mcp.js        zero-dependency MCP server wrapping the Draft API
mcp/lease.js            credential resolution and the session's agent lease
skills/foundry-start/SKILL.md   $foundry-start   — pick a project and an agent
skills/foundry-agents/SKILL.md  $foundry-agents  — alias for $foundry-start
skills/foundry-work/SKILL.md    $foundry-work    — the ticket-working loop
skills/foundry-watch/SKILL.md   $foundry-watch   — the loop, but it keeps polling
skills/foundry-queue/SKILL.md   $foundry-queue   — read-only queue view
skills/foundry-refresh/SKILL.md $foundry-refresh — re-pull the workflow context
scripts/foundry-registry.js     `resolve` / `release` this session's credential
scripts/test-lease.js   $foundry-start end to end, with the real foundry CLI
scripts/install.sh      copies skills + wires up config.toml
AGENTS.snippet.md       optional ~/.codex/AGENTS.md "Draft is connected" note
```

## License

MIT — see [LICENSE](LICENSE).
