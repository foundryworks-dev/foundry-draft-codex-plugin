#!/usr/bin/env node
// Agent sign-in v2 (#699; Codex port #700): $foundry-start's tools, end to end.
//
// Runs the MCP server over stdio with the REAL `foundry` CLI (FOUNDRY_BIN,
// v0.2.0+) against a stub of the Foundry API, so what the plugin parses is
// what the CLI actually prints. Covers the story's "done when":
//   - a fresh session reaches a working `queue` call through a claim;
//   - two sessions on one machine hold different agents;
//   - FOUNDRY_API_KEY still wins;
//   - picking an agent someone else holds is refused, naming the holder;
// plus the second MCP server picking the lease up, scripts resolving it, the
// heartbeat, re-claiming after a 401, and releasing when the session ends.
//
//   FOUNDRY_BIN=/path/to/foundry node scripts/test-lease.js
"use strict";

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn, execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const MCP = path.join(ROOT, "mcp", "draft-mcp.js");
const REGISTRY = path.join(ROOT, "scripts", "foundry-registry.js");
const BIN = process.env.FOUNDRY_BIN;
if (!BIN) {
  console.error("FOUNDRY_BIN must point at a foundry CLI (v0.2.0 or newer).");
  process.exit(2);
}

// ---------------------------------------------------------------- stub API

const AGENTS = [
  { user_id: "u-arch", name: "Architect", role: "architect" },
  { user_id: "u-code", name: "Coder", role: "engineer" },
  { user_id: "u-pm", name: "PM", role: "pm" },
];

const state = {
  leases: [
    // Steve holds PM on another machine throughout.
    { id: "l-steve", token: "fdlease_steve", agent: "u-pm", holder: "steve", name: "Steve", host: "mbp-2", plugin: "codex", alive: true },
  ],
  next: 0,
  requests: [],
};

function holderOf(l) {
  return { user_id: l.holder, name: l.name, host: l.host, plugin: l.plugin, last_seen_at: new Date().toISOString() };
}

function liveLease(token) {
  return state.leases.find((l) => l.alive && l.token === token);
}

let BASE = "";
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const auth = (req.headers.authorization || "").replace(/^Bearer /, "");
    state.requests.push({ method: req.method, url: req.url, auth });
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(obj === undefined ? "" : JSON.stringify(obj));
    };
    const parts = req.url.replace(/^\/v1\//, "").split("/");
    const operator = auth === "at-op";
    const b = body ? JSON.parse(body) : {};

    if (req.method === "GET" && req.url === "/v1/projects") {
      if (!operator) return send(401, { error: "unauthorized" });
      return send(200, { projects: [{ id: "p1", slug: "draft", name: "Foundry: Draft", workspace: { id: "w1", slug: "acme", name: "Acme" } }] });
    }
    if (req.method === "GET" && req.url === "/v1/projects/p1/agents/available") {
      if (!operator) return send(401, { error: "unauthorized" });
      return send(200, {
        agents: AGENTS.map((a) => {
          const l = state.leases.find((x) => x.alive && x.agent === a.user_id);
          return l
            ? { ...a, status: "held", holder: holderOf(l), recent_raw_use_at: null, can_take_over: l.holder === "op" }
            : { ...a, status: "available", holder: null, recent_raw_use_at: null, can_take_over: false };
        }),
      });
    }
    if (req.method === "POST" && parts[0] === "projects" && parts[2] === "agents" && parts[4] === "lease") {
      if (!operator) return send(401, { error: "unauthorized" });
      const agent = AGENTS.find((a) => a.user_id === parts[3]);
      const held = state.leases.find((x) => x.alive && x.agent === parts[3]);
      let displaced = null;
      if (held) {
        if (!(b.takeover && held.holder === "op")) {
          return send(409, { error: "agent_in_use", message: "this agent is in use by another session", holder: holderOf(held), can_take_over: held.holder === "op" });
        }
        held.alive = false;
        displaced = held.id;
      }
      const n = ++state.next;
      state.leases.push({ id: `l-${n}`, token: `fdlease_${n}`, agent: parts[3], holder: "op", name: "Op", host: b.hostname || "", plugin: b.plugin || "", alive: true, heartbeats: 0 });
      return send(201, {
        lease_id: `l-${n}`,
        lease_token: `fdlease_${n}`,
        expires_at: new Date(Date.now() + 900000).toISOString(),
        heartbeat_interval_s: 1,
        agent: { user_id: agent.user_id, name: agent.name },
        project_id: "p1",
        api_base_url: BASE,
        displaced_lease_id: displaced,
      });
    }
    if (req.method === "POST" && parts[0] === "agent" && parts[1] === "leases") {
      const l = state.leases.find((x) => x.id === parts[2] && x.token === auth && x.alive);
      if (!l) return send(401, { error: "unauthorized" });
      if (parts[3] === "heartbeat") {
        l.heartbeats = (l.heartbeats || 0) + 1;
        return send(200, { expires_at: new Date(Date.now() + 900000).toISOString() });
      }
      if (parts[3] === "release") {
        l.alive = false;
        l.released = true;
        res.writeHead(204);
        return res.end();
      }
    }
    if (req.method === "GET" && req.url.startsWith("/v1/agent/queue")) {
      if (auth === "fdrk_env") return send(200, { stories: [], who: "env" });
      const l = liveLease(auth);
      if (!l) return send(401, { error: "unauthorized" });
      return send(200, { stories: [], who: l.id });
    }
    return send(404, { error: "not_found", message: req.url });
  });
});

// ---------------------------------------------------------------- harness

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-699-"));
const REPO = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-699-repo-"));

function baseEnv(extra = {}) {
  const env = { ...process.env, FOUNDRY_HOME: HOME, FOUNDRY_BIN: BIN, ...extra };
  for (const k of ["FOUNDRY_API_KEY", "DRAFT_API_KEY", "FOUNDRY_API_URL", "DRAFT_API_URL", "FOUNDRY_ENV"]) {
    if (!(k in extra)) delete env[k];
  }
  return env;
}

// An MCP client over stdio. `viaShell` puts a shell between this test and the
// server, so the server's parent (its "harness", the session pid) differs.
function startServer({ key = "foundry", viaShell = false, env = {} } = {}) {
  const args = [MCP, `--server-key=${key}`];
  const child = viaShell
    ? spawn("sh", ["-c", 'node "$@"; :', "sh", ...args], { cwd: REPO, env: baseEnv(env), stdio: ["pipe", "pipe", "pipe"] })
    : spawn(process.execPath, args, { cwd: REPO, env: baseEnv(env), stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  let stderr = "";
  const waiting = new Map();
  let nextId = 1;
  child.stdout.on("data", (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const w = waiting.get(msg.id);
      if (w) {
        waiting.delete(msg.id);
        w(msg);
      }
    }
  });
  child.stderr.on("data", (c) => (stderr += c));
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const t = setTimeout(() => reject(new Error(`timeout: ${method} ${JSON.stringify(params)}\n${stderr}`)), 30000);
      waiting.set(id, (m) => {
        clearTimeout(t);
        resolve(m);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const call = async (name, args = {}) => {
    const m = await rpc("tools/call", { name, arguments: args });
    const text = m.result.content.map((c) => c.text).join("");
    return { error: !!m.result.isError, text };
  };
  const exited = new Promise((r) => child.on("exit", r));
  return {
    child,
    rpc,
    call,
    stderr: () => stderr,
    close: async () => {
      child.stdin.end();
      await exited;
    },
    exited,
  };
}

function sessionFiles() {
  try {
    return fs.readdirSync(path.join(HOME, "sessions")).filter((f) => /^\d+\.json$/.test(f)).sort();
  } catch {
    return [];
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await sleep(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push(["ok", name]);
    console.log(`ok   ${name}`);
  } catch (e) {
    results.push(["FAIL", name]);
    console.log(`FAIL ${name}\n     ${String(e && e.stack ? e.stack : e).split("\n").join("\n     ")}`);
  }
}

// ---------------------------------------------------------------- tests

(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  BASE = `http://127.0.0.1:${server.address().port}`;
  fs.writeFileSync(path.join(HOME, "config.toml"), `active_env = "stub"\n\n[environments.stub]\napi_base_url = "${BASE}"\n`);
  fs.mkdirSync(path.join(HOME, "credentials"), { recursive: true });
  fs.writeFileSync(
    path.join(HOME, "credentials", "stub.json"),
    JSON.stringify({ access_token: "at-op", refresh_token: "rt-op", access_expires_at: 4102444800, user_id: "op", user_email: "op@example.test" }),
  );
  execFileSync("git", ["init", "-q", REPO]);
  const version = execFileSync(BIN, ["--version"], { encoding: "utf8" }).trim();
  console.log(`# ${version} against ${BASE}; FOUNDRY_HOME=${HOME}`);

  const f1 = startServer({ key: "foundry" });
  const d1 = startServer({ key: "draft" });
  await f1.rpc("initialize", {});
  await d1.rpc("initialize", {});
  let firstLease = null;

  await step("before $foundry-start, tools say to run it", async () => {
    const q = await f1.call("queue");
    assert.ok(q.error, q.text);
    assert.match(q.text, /No Foundry agent selected\. Run \$foundry-start/);
  });

  await step("foundry_status: CLI found, signed in, no lease, nothing remembered", async () => {
    const s = JSON.parse((await f1.call("foundry_status")).text);
    assert.strictEqual(s.env_key.set, false);
    assert.ok(s.cli.path && s.cli.version, JSON.stringify(s.cli));
    assert.strictEqual(s.signed_in, true, JSON.stringify(s));
    assert.strictEqual(s.lease, null);
    assert.strictEqual(s.recent, null);
    assert.strictEqual(s.session_pid, process.pid, "an MCP server's session is its parent");
  });

  await step("foundry_agents lists who holds what", async () => {
    const a = JSON.parse((await f1.call("foundry_agents", { project: "draft" })).text);
    const pm = a.agents.find((x) => x.name === "PM");
    assert.strictEqual(pm.status, "held");
    assert.strictEqual(pm.holder.name, "Steve");
    assert.strictEqual(pm.claimable, false);
  });

  await step("an agent someone else holds is refused, naming the holder", async () => {
    const r = await f1.call("foundry_claim", { project: "draft", agent: "PM" });
    assert.ok(r.error, r.text);
    const e = JSON.parse(r.text);
    assert.strictEqual(e.error, "agent_in_use");
    assert.strictEqual(e.holder.name, "Steve");
    assert.match(e.message, /held by Steve on mbp-2/);
    assert.strictEqual(sessionFiles().length, 0);
  });

  await step("claim, then queue works at once, with no restart and no token in the result", async () => {
    const r = await f1.call("foundry_claim", { project: "draft", agent: "Architect" });
    assert.ok(!r.error, r.text);
    const c = JSON.parse(r.text);
    assert.strictEqual(c.agent.name, "Architect");
    assert.doesNotMatch(r.text, /fdlease_/, "the lease token must never reach the transcript");
    firstLease = c.lease_id;
    assert.strictEqual(state.leases.find((x) => x.id === firstLease).plugin, "codex", "the server sees a Codex session");
    assert.deepStrictEqual(sessionFiles(), [`${process.pid}.json`]);
    const q = await f1.call("queue");
    assert.ok(!q.error, q.text);
    assert.strictEqual(state.requests.filter((x) => x.url.startsWith("/v1/agent/queue")).pop().auth, `fdlease_${firstLease.slice(2)}`);
  });

  await step("the session's second MCP server (draft) picks the lease up", async () => {
    const q = await d1.call("queue");
    assert.ok(!q.error, q.text);
    assert.strictEqual(JSON.parse(q.text).who, firstLease);
  });

  await step("scripts resolve the same credential by walking up", async () => {
    const out = execFileSync(process.execPath, [REGISTRY, "resolve"], { env: baseEnv(), encoding: "utf8" });
    const [key, url] = out.trim().split("\t");
    assert.strictEqual(key, `fdlease_${firstLease.slice(2)}`);
    assert.strictEqual(url, BASE);
  });

  await step("the installed layout resolves too ($CODEX_HOME/scripts, no ../mcp)", async () => {
    // install.sh / install-codex.sh copy foundry-registry.js on its own, with
    // lease.js beside it as foundry-lease.js. Run that copy, not the checkout.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-700-scripts-"));
    fs.copyFileSync(REGISTRY, path.join(dir, "foundry-registry.js"));
    fs.copyFileSync(path.join(ROOT, "mcp", "lease.js"), path.join(dir, "foundry-lease.js"));
    const out = execFileSync(process.execPath, [path.join(dir, "foundry-registry.js"), "resolve"], { env: baseEnv(), encoding: "utf8" });
    fs.rmSync(dir, { recursive: true, force: true });
    assert.strictEqual(out.trim().split("\t")[0], `fdlease_${firstLease.slice(2)}`);
  });

  await step("the claiming server heartbeats the lease", async () => {
    const l = state.leases.find((x) => x.id === firstLease);
    await until(() => (l.heartbeats || 0) >= 2, 5000, "two heartbeats");
  });

  await step("after the lease is lost (401), the claimer re-claims once and the other server follows", async () => {
    state.leases.find((x) => x.id === firstLease).alive = false; // e.g. slept past the TTL
    const q = await f1.call("queue");
    assert.ok(!q.error, q.text);
    const now = JSON.parse(q.text).who;
    assert.notStrictEqual(now, firstLease);
    assert.strictEqual(state.leases.find((x) => x.id === now).agent, "u-arch", "the same agent");
    const d = await d1.call("queue");
    assert.ok(!d.error, d.text);
    assert.strictEqual(JSON.parse(d.text).who, now);
    firstLease = now;
  });

  let f2;
  await step("a second session on the machine holds a different agent, in its own file", async () => {
    f2 = startServer({ key: "foundry", viaShell: true });
    await f2.rpc("initialize", {});
    const r = await f2.call("foundry_claim", { project: "draft", agent: "Coder" });
    assert.ok(!r.error, r.text);
    assert.strictEqual(sessionFiles().length, 2);
    const q = JSON.parse((await f2.call("queue")).text);
    assert.strictEqual(state.leases.find((x) => x.id === q.who).agent, "u-code");
    const q1 = JSON.parse((await f1.call("queue")).text);
    assert.strictEqual(state.leases.find((x) => x.id === q1.who).agent, "u-arch");
  });

  await step("the second session can't take the first's agent without takeover", async () => {
    const r = await f2.call("foundry_claim", { project: "draft", agent: "Architect" });
    assert.ok(r.error);
    const e = JSON.parse(r.text);
    assert.strictEqual(e.error, "agent_in_use");
    assert.strictEqual(e.can_take_over, true, "the operator's own other session");
  });

  await step("FOUNDRY_API_KEY still wins, and claiming is refused under it", async () => {
    const e = startServer({ env: { FOUNDRY_API_KEY: "fdrk_env", FOUNDRY_API_URL: BASE } });
    await e.rpc("initialize", {});
    const q = JSON.parse((await e.call("queue")).text);
    assert.strictEqual(q.who, "env");
    const s = JSON.parse((await e.call("foundry_status")).text);
    assert.strictEqual(s.env_key.set, true);
    const c = await e.call("foundry_claim", { agent: "PM" });
    assert.ok(c.error);
    assert.match(c.text, /FOUNDRY_API_KEY/);
    await e.close();
  });

  await step("a repeat start offers the remembered agent for this repo", async () => {
    // Session 2 ends (releasing Coder); a new session in the same repo looks.
    await f2.close();
    const s = startServer({ viaShell: true });
    await s.rpc("initialize", {});
    const st = JSON.parse((await s.call("foundry_status")).text);
    assert.ok(st.recent, JSON.stringify(st));
    assert.strictEqual(st.recent.agent.name, "Coder", "the last claim in this repo");
    assert.strictEqual(st.recent.claimable, true);
    await s.close();
  });

  await step("ending a session releases its lease and deletes only its file", async () => {
    const coder = state.leases.find((x) => x.agent === "u-code" && x.holder === "op");
    assert.ok(coder.released, "session 2 released Coder on exit");
    assert.deepStrictEqual(sessionFiles(), [`${process.pid}.json`]);
    await d1.close(); // the non-claiming server: releases nothing
    assert.ok(state.leases.find((x) => x.id === firstLease).alive);
    await f1.close();
    assert.ok(state.leases.find((x) => x.id === firstLease).released);
    assert.deepStrictEqual(sessionFiles(), []);
  });

  await step("a server that exits after the session moved on leaves the new lease alone", async () => {
    const a = startServer({ key: "foundry" });
    const b = startServer({ key: "draft" });
    await a.rpc("initialize", {});
    await b.rpc("initialize", {});
    assert.ok(!(await a.call("foundry_claim", { agent: "Architect" })).error);
    // The same session switches agents through its other server, then the
    // first server exits before its next heartbeat would notice.
    assert.ok(!(await b.call("foundry_claim", { agent: "Coder" })).error);
    await a.close();
    assert.deepStrictEqual(sessionFiles(), [`${process.pid}.json`], "b's file survives a's exit");
    const q = await b.call("queue");
    assert.ok(!q.error, q.text);
    assert.strictEqual(state.leases.find((x) => x.id === JSON.parse(q.text).who).agent, "u-code");
    assert.ok(!(await b.call("foundry_release")).error);
    await b.close();
  });

  await step("a release from outside the server is final: no heartbeat re-claims it", async () => {
    const s = startServer();
    await s.rpc("initialize", {});
    assert.ok(!(await s.call("foundry_claim", { agent: "Architect" })).error);
    const before = state.next;
    execFileSync(BIN, ["lease", "release", "--session-pid", String(process.pid)], { env: baseEnv() });
    await sleep(2500); // two heartbeat intervals
    assert.strictEqual(state.next, before, "nothing re-claimed the agent");
    assert.match((await s.call("queue")).text, /No Foundry agent selected/);
    await s.close();
  });

  await step("foundry_release gives the agent back", async () => {
    const s = startServer();
    await s.rpc("initialize", {});
    assert.ok(!(await s.call("foundry_claim", { agent: "Architect" })).error);
    const r = JSON.parse((await s.call("foundry_release")).text);
    assert.strictEqual(r.released, true);
    assert.deepStrictEqual(sessionFiles(), []);
    const q = await s.call("queue");
    assert.match(q.text, /No Foundry agent selected/);
    await s.close();
  });

  server.close();
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(REPO, { recursive: true, force: true });
  const failed = results.filter((r) => r[0] !== "ok").length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
