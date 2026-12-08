// Agent sign-in v2 (#699, Codex port #700): which credential this session
// uses, and the lease this process holds. Kept in step with the Claude Code
// plugin's mcp/lease.js; only the harness wording differs.
//
// A harness session signs in as an agent with `foundry lease claim`, which
// writes ~/.foundry/sessions/<harness-pid>.json. Codex is the direct parent of
// both MCP servers (foundry and draft; verified on codex-cli 0.146.0), so
// each finds that file by walking up its ancestors, and so does a script the
// shell tool runs.
//
// Codex passes MCP servers only the env vars its config lists, so
// FOUNDRY_HOME and FOUNDRY_BIN reach this process only because install.sh
// lists them. Codex has no end-of-session hook: the server's own release on
// exit is the release, and the 15-minute idle timeout is the backstop.
//
// Credential precedence, per request:
//   1. FOUNDRY_API_KEY (or the legacy DRAFT_API_KEY): CI and headless use.
//   2. The lease this process claimed, while the session file still holds it.
//   3. This session's file, re-read when its mtime changes.
//   4. The legacy machine-wide active-lease.json, with a one-time notice.
//   5. Nothing: "No Foundry agent selected. Run $foundry-start."
//
// The process that claimed heartbeats the lease (the server ends it after 15
// idle minutes, and nothing else heartbeats now that the daemon is optional),
// re-claims once if it is lost, and releases it when the session ends.
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile, execFileSync } = require("child_process");

const DEFAULT_URL = "https://app.foundryworks.dev";
const MAX_HOPS = 10;
const MIN_CLI = [0, 2, 0];
const NO_AGENT =
  "No Foundry agent selected. Run $foundry-start to pick a project and an agent.";

function registryRoot() {
  return process.env.FOUNDRY_HOME || path.join(os.homedir(), ".foundry");
}
function sessionPath(pid) {
  return path.join(registryRoot(), "sessions", `${pid}.json`);
}
function legacyLeasePath() {
  return path.join(registryRoot(), "active-lease.json");
}
function recentPath() {
  return path.join(registryRoot(), "recent.json");
}

function readJSON(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function writePrivate(p, contents) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, contents, { mode: 0o600 });
  fs.renameSync(tmp, p);
}

// FOUNDRY_* wins, else the legacy DRAFT_* name (#456).
function envValue(suffix) {
  const preferred = process.env[`FOUNDRY_${suffix}`];
  if (preferred) return { value: preferred, name: `FOUNDRY_${suffix}`, legacy: false };
  const legacy = process.env[`DRAFT_${suffix}`];
  if (legacy) return { value: legacy, name: `DRAFT_${suffix}`, legacy: true };
  return { value: "", name: "", legacy: false };
}

// ------------------------------------------------------------ ancestry

function parentOf(pid) {
  try {
    const out = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const p = parseInt(out.trim(), 10);
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

// `start` and up to MAX_HOPS of its ancestors, nearest first. Computed once
// per process: ancestry only changes if a parent dies, and then the session
// is over anyway.
let ancestryCache = null;
function ancestry(start) {
  if (start === undefined && ancestryCache) return ancestryCache;
  const out = [];
  let pid = start === undefined ? process.pid : start;
  while (pid && pid > 1 && out.length <= MAX_HOPS) {
    out.push(pid);
    const p = parentOf(pid);
    if (!p || p === pid) break;
    pid = p;
  }
  if (start === undefined) ancestryCache = out;
  return out;
}

// The nearest ancestor's session file: { pid, path } or null.
function findSessionFile() {
  for (const pid of ancestry()) {
    const p = sessionPath(pid);
    if (fs.existsSync(p)) return { pid, path: p };
  }
  return null;
}

// Re-read a session file only when it changes.
const fileCache = new Map();
function readSession(p) {
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    fileCache.delete(p);
    return null;
  }
  const hit = fileCache.get(p);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.data;
  const data = readJSON(p);
  fileCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, data });
  return data;
}

// ------------------------------------------------------------ the CLI

function isExecutable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// FOUNDRY_BIN, then PATH, then where the installer and the usual package
// managers put it (an MCP server's PATH can be narrower than a login shell's).
function findCli() {
  if (process.env.FOUNDRY_BIN) {
    return isExecutable(process.env.FOUNDRY_BIN) ? process.env.FOUNDRY_BIN : null;
  }
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  dirs.push(
    path.join(os.homedir(), ".local", "bin"),
    path.join(os.homedir(), ".cargo", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  );
  for (const d of dirs) {
    const p = path.join(d, "foundry");
    if (isExecutable(p)) return p;
  }
  return null;
}

function parseVersion(s) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(s || "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function atLeast(v, min) {
  for (let i = 0; i < 3; i++) {
    if (v[i] !== min[i]) return v[i] > min[i];
  }
  return true;
}

const INSTALL = "curl -fsSL https://dl.foundryworks.dev/install.sh | sh";

// { path, version } for a usable CLI, or throws with the command that fixes it.
function requireCli() {
  const bin = findCli();
  if (!bin) {
    const e = new Error(
      `The foundry CLI isn't installed. Install it with:\n  ${INSTALL}\nthen run \`foundry login\` and $foundry-start again.`,
    );
    e.code = "cli_missing";
    throw e;
  }
  let version = null;
  try {
    version = parseVersion(
      execFileSync(bin, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
    );
  } catch {
    /* reported below */
  }
  if (!version || !atLeast(version, MIN_CLI)) {
    const e = new Error(
      `The foundry CLI at ${bin} is ${version ? version.join(".") : "an unknown version"}; ` +
        `this needs ${MIN_CLI.join(".")} or newer. Upgrade with:\n  ${INSTALL}`,
    );
    e.code = "cli_outdated";
    throw e;
  }
  return { path: bin, version: version.join(".") };
}

// Run `foundry <args> --json`. Resolves { ok, data } where data is the parsed
// stdout (the result, or the CLI's {error, message, ...} on failure).
function runCli(args, opts = {}) {
  const cli = requireCli();
  return new Promise((resolve) => {
    execFile(
      cli.path,
      [...args, "--json"],
      {
        encoding: "utf8",
        timeout: opts.timeoutMs || 30000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, FOUNDRY_NO_BROWSER: "1" },
      },
      (err, stdout, stderr) => {
        let data = null;
        try {
          data = stdout && stdout.trim() ? JSON.parse(stdout) : null;
        } catch {
          data = null;
        }
        if (!err && data) return resolve({ ok: true, data });
        if (!data) {
          data = {
            error: err && err.killed ? "timeout" : "cli_failed",
            message: (stderr || (err && err.message) || "foundry exited without output").trim(),
          };
        }
        resolve({ ok: false, data });
      },
    );
  });
}

// A CLI failure as an Error whose message names the next step.
function cliError(data) {
  const e = new Error((data && data.message) || "the foundry CLI failed");
  e.code = (data && data.error) || "cli_failed";
  e.details = data;
  return e;
}

// ------------------------------------------------------------ repo + recent

function repoRoot() {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return process.cwd();
  }
}

// owner/repo from the origin remote, for "held by … in <repo>"; else the
// directory name.
function repoName(root) {
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const m = /[:/]([^/:]+\/[^/]+?)(?:\.git)?$/.exec(url);
    if (m) return m[1];
  } catch {
    /* not a git repo, or no origin */
  }
  return path.basename(root);
}

function readRecent() {
  const all = readJSON(recentPath());
  return all && typeof all === "object" ? all : {};
}

function rememberChoice(root, entry) {
  const all = readRecent();
  all[root] = { ...entry, at: new Date().toISOString() };
  try {
    writePrivate(recentPath(), JSON.stringify(all, null, 2));
  } catch {
    /* best effort: a repeat start just asks again */
  }
}

// ------------------------------------------------------------ the holder

// LeaseHolder is this process's view of the session's credential, and the
// lease it claimed (if it did).
class LeaseHolder {
  constructor({ sessionPid, plugin, pluginVersion, fetchImpl } = {}) {
    // The harness: an MCP server's parent (verified for Codex).
    this.sessionPid = sessionPid || process.ppid;
    this.plugin = plugin || "codex";
    this.pluginVersion = pluginVersion || "";
    this.fetch = fetchImpl || fetch;
    this.mine = null;
    this.timer = null;
    this.legacyNoticed = false;
  }

  // The credential for the next request: { token, url, source, lease? } or null.
  credential() {
    const key = envValue("API_KEY");
    if (key.value) {
      const url = (envValue("API_URL").value || DEFAULT_URL).replace(/\/+$/, "");
      return { token: key.value, url, source: "env", envName: key.name, legacy: key.legacy };
    }
    if (this.mine) {
      const onDisk = readSession(this.mine.session_file);
      if (onDisk && onDisk.lease_id === this.mine.lease_id) {
        return { token: this.mine.token, url: this.mine.api_base_url, source: "lease", lease: this.mine };
      }
      // Released or replaced from elsewhere (`foundry lease release`, the
      // other MCP server): stop heartbeating a lease that isn't ours now.
      this.forget();
    }
    const found = findSessionFile();
    if (found) {
      const f = readSession(found.path);
      if (f && f.token && f.api_base_url) {
        return { token: f.token, url: f.api_base_url.replace(/\/+$/, ""), source: "session", lease: f };
      }
    }
    const legacy = readJSON(legacyLeasePath());
    if (legacy && legacy.draft_api_key && legacy.api_base_url) {
      if (!this.legacyNoticed) {
        this.legacyNoticed = true;
        process.stderr.write(
          "notice: using the machine-wide ~/.foundry/active-lease.json. It is shared " +
            "by every session on this machine; run $foundry-start to sign this session in on its own.\n",
        );
      }
      return { token: legacy.draft_api_key, url: legacy.api_base_url.replace(/\/+$/, ""), source: "legacy" };
    }
    return null;
  }

  noAgentError() {
    const e = new Error(NO_AGENT);
    e.code = "no_agent";
    return e;
  }

  // ---- tools ----

  async status() {
    const key = envValue("API_KEY");
    const out = {
      env_key: key.value ? { set: true, name: key.name } : { set: false },
      cli: null,
      signed_in: null,
      session_pid: this.sessionPid,
      lease: null,
      repo: repoRoot(),
      recent: null,
      next: null,
    };
    try {
      out.cli = requireCli();
    } catch (e) {
      out.cli = { error: e.code, message: e.message };
    }
    const cred = this.credential();
    if (cred && cred.lease) out.lease = summarize(cred.lease, cred.source);
    const remembered = readRecent()[out.repo] || null;
    if (out.cli && out.cli.path) {
      const projects = await runCli(["projects"]);
      out.signed_in = projects.ok;
      if (!projects.ok) out.sign_in_error = projects.data;
      if (projects.ok && remembered) {
        out.recent = { ...remembered };
        const agents = await runCli(["agents", "--project", remembered.project.id]);
        if (agents.ok) {
          const a = (agents.data.agents || []).find((x) => x.user_id === remembered.agent.user_id);
          out.recent.agent_status = a ? a.status : "gone";
          out.recent.claimable = a ? !!a.claimable : false;
          if (a && a.holder) out.recent.holder = a.holder;
        }
      }
    }
    if (key.value) out.next = `This session already uses ${key.name}; no sign-in needed.`;
    else if (out.cli && out.cli.error) out.next = out.cli.message;
    else if (out.signed_in === false) {
      out.next =
        out.sign_in_error && out.sign_in_error.error === "not_logged_in"
          ? "Not signed in. Run `foundry login` in a terminal (it opens the browser to approve), then $foundry-start again."
          : (out.sign_in_error && out.sign_in_error.message) || "Could not reach Foundry.";
    }
    return out;
  }

  async projects() {
    const r = await runCli(["projects"]);
    if (!r.ok) throw cliError(r.data);
    return r.data;
  }

  async agents(project) {
    const args = ["agents"];
    if (project) args.push("--project", String(project));
    const r = await runCli(args);
    if (!r.ok) throw cliError(r.data);
    return r.data;
  }

  // Claim `agent` in `project` for this session. Never returns the token.
  async claim({ project, agent, takeover } = {}) {
    if (!agent) throw new Error("foundry_claim needs an agent (name, role or user id).");
    const key = envValue("API_KEY");
    if (key.value) {
      const e = new Error(
        `This session uses ${key.name}, which takes precedence over a claimed agent. ` +
          `Unset it and restart Codex to sign in as an agent instead.`,
      );
      e.code = "env_key_set";
      throw e;
    }
    const root = repoRoot();
    const args = ["lease", "claim", "--agent", String(agent), "--session-pid", String(this.sessionPid)];
    if (project) args.push("--project", String(project));
    args.push("--plugin", this.plugin);
    if (this.pluginVersion) args.push("--plugin-version", this.pluginVersion);
    args.push("--repo", repoName(root));
    if (takeover) args.push("--takeover");
    const r = await runCli(args);
    if (!r.ok) throw cliError(r.data);
    this.adopt(r.data);
    rememberChoice(root, { project: r.data.project, agent: r.data.agent, env: r.data.env });
    return summarize(r.data, "lease");
  }

  async release() {
    const cred = this.credential();
    if (!cred || !cred.lease) {
      return { released: false, message: "This session holds no agent." };
    }
    const r = await runCli(["lease", "release", "--session-pid", String(this.sessionPid)]);
    this.forget();
    if (!r.ok && r.data && r.data.error !== "no_lease") throw cliError(r.data);
    return { released: true, agent: cred.lease.agent, project: cred.lease.project };
  }

  // ---- lease lifecycle ----

  adopt(claim) {
    this.stopHeartbeat();
    this.mine = {
      lease_id: claim.lease_id,
      token: claim.token,
      api_base_url: String(claim.api_base_url || DEFAULT_URL).replace(/\/+$/, ""),
      expires_at: claim.expires_at,
      heartbeat_interval_s: claim.heartbeat_interval_s || 300,
      agent: claim.agent,
      project: claim.project,
      env: claim.env,
      session_file: claim.session_file,
    };
    fileCache.delete(claim.session_file);
    const ms = Math.max(1, this.mine.heartbeat_interval_s) * 1000;
    this.timer = setInterval(() => {
      this.heartbeat().catch(() => {});
    }, ms);
    // The lease lives as long as the session: never keep the process alive.
    if (this.timer.unref) this.timer.unref();
  }

  forget() {
    this.stopHeartbeat();
    this.mine = null;
  }

  stopHeartbeat() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // Whether the session file still names our lease. If not, the operator
  // released it (`foundry lease release`, foundry_release in the other MCP
  // server) or claimed another agent: never resurrect it.
  stillOurs() {
    const m = this.mine;
    if (!m) return false;
    fileCache.delete(m.session_file);
    const f = readSession(m.session_file);
    if (f && f.lease_id === m.lease_id) return true;
    this.forget();
    return false;
  }

  async heartbeat() {
    if (!this.stillOurs()) return;
    const m = this.mine;
    const res = await this.fetch(`${m.api_base_url}/v1/agent/leases/${m.lease_id}/heartbeat`, {
      method: "POST",
      headers: { Authorization: `Bearer ${m.token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 401 || res.status === 404) await this.recover(m.lease_id);
  }

  // A request on `failedLeaseId` came back 401. Returns a fresh credential, or
  // null when the agent can't be had back (the caller reports that).
  async recover(failedLeaseId) {
    if (this.mine && this.mine.lease_id === failedLeaseId && this.stillOurs()) {
      const { project, agent } = this.mine;
      this.forget();
      const r = await runCli([
        "lease", "claim",
        "--project", project.id,
        "--agent", agent.user_id,
        "--session-pid", String(this.sessionPid),
        "--plugin", this.plugin,
        ...(this.pluginVersion ? ["--plugin-version", this.pluginVersion] : []),
        "--repo", repoName(repoRoot()),
      ]);
      if (!r.ok) {
        const e = cliError(r.data);
        e.message = `This session lost ${agent.name}: ${e.message} Run $foundry-start.`;
        throw e;
      }
      this.adopt(r.data);
      return this.credential();
    }
    // Not ours: the process that claimed may already have re-claimed.
    const cred = this.credential();
    if (cred && cred.lease && cred.lease.lease_id !== failedLeaseId) return cred;
    return null;
  }

  // Release our lease and delete the session file, briefly: the session is
  // ending. Only touches the file if it still holds our lease.
  async releaseOnExit() {
    const m = this.mine;
    if (!m) return;
    this.stopHeartbeat();
    try {
      await this.fetch(`${m.api_base_url}/v1/agent/leases/${m.lease_id}/release`, {
        method: "POST",
        headers: { Authorization: `Bearer ${m.token}` },
        signal: AbortSignal.timeout(2000),
      });
    } catch {
      /* the 15-minute TTL frees it */
    }
    try {
      const f = readJSON(m.session_file);
      if (f && f.lease_id === m.lease_id) fs.unlinkSync(m.session_file);
    } catch {
      /* already gone */
    }
    this.mine = null;
  }
}

// What a tool result may say about a lease: never the token.
function summarize(lease, source) {
  return {
    agent: lease.agent,
    project: lease.project,
    env: lease.env,
    lease_id: lease.lease_id,
    expires_at: lease.expires_at,
    source,
  };
}

module.exports = {
  LeaseHolder,
  NO_AGENT,
  envValue,
  findSessionFile,
  readSession,
  ancestry,
  sessionPath,
  legacyLeasePath,
  registryRoot,
  requireCli,
  DEFAULT_URL,
};
