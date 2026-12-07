#!/usr/bin/env node
// Asset tool tests for the MCP server (EP-20, #679).
//
// Runs the real mcp/draft-mcp.js over stdio.
//
// 1. Against a stub API, always: the exact requests asset_get and
//    asset_add_version send. Field names are checked literally, because a
//    wrong name is not refused everywhere: a parent_version_id the server
//    never sees parents the version on the head, silently.
//
// 2. Against a real Draft stack, when FOUNDRY_E2E_API_URL is set (with
//    FOUNDRY_E2E_TOKEN, FOUNDRY_E2E_PROJECT and FOUNDRY_E2E_STORY): attach a
//    file, add versions through the tool, and read back what the server
//    recorded: seq, parent, which list moved, and that a 30 MB file went
//    through an upload slot with its bytes intact. Set FOUNDRY_E2E_NO_SLOT=1
//    on a stack without a bucket to accept multipart for the big file.
//
// Zero dependencies, like the server: `node scripts/test-asset-tools.js`.
"use strict";

const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const assert = require("assert");

const P = "11111111-1111-4111-8111-111111111111";
const A = "33333333-3333-4333-8333-333333333333";
const V1 = "44444444-4444-4444-8444-444444444444";
const ATT = "55555555-5555-4555-8555-555555555555";

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log("  ok   " + name);
    pass++;
  } catch (e) {
    console.log("  FAIL " + name + "\n       " + String((e && e.message) || e).split("\n").join("\n       "));
    fail++;
  }
}

function startServer(apiUrl, key) {
  const child = spawn(process.execPath, [path.join(__dirname, "..", "mcp", "draft-mcp.js"), "--server-key=foundry"], {
    env: { ...process.env, FOUNDRY_API_URL: apiUrl, FOUNDRY_API_KEY: key, DRAFT_API_URL: "", DRAFT_API_KEY: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        p(msg);
      }
    }
  });
  let next = 1;
  const rpc = (method, params, timeoutMs = 10000) =>
    new Promise((resolve, reject) => {
      const id = next++;
      const timer = setTimeout(() => reject(new Error("no reply to " + method)), timeoutMs);
      pending.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const call = async (name, args, timeoutMs) => {
    const r = await rpc("tools/call", { name, arguments: args }, timeoutMs);
    const text = r.result.content[0].text;
    if (r.result.isError) return { error: text };
    return { value: JSON.parse(text) };
  };
  return { child, rpc, call };
}

function tmpFile(name, bytes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asset-tools-"));
  const f = path.join(dir, name);
  fs.writeFileSync(f, bytes);
  return f;
}

// multipartFields reads the text fields and the file part of a multipart
// body. Enough for what this test sends; not a general parser.
function multipartFields(req, raw) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(req.headers["content-type"] || "");
  assert.ok(m, "not multipart: " + req.headers["content-type"]);
  const boundary = "--" + (m[1] || m[2]);
  const out = { fields: {}, file: null };
  for (const part of raw.toString("latin1").split(boundary).slice(1, -1)) {
    const [head, ...rest] = part.split("\r\n\r\n");
    const body = rest.join("\r\n\r\n").replace(/\r\n$/, "");
    const name = /name="([^"]+)"/.exec(head)[1];
    const filename = /filename="([^"]+)"/.exec(head);
    if (filename) {
      const type = /Content-Type: ([^\r\n]+)/i.exec(head);
      out.file = { field: name, filename: filename[1], type: type && type[1], size: Buffer.byteLength(body, "latin1") };
    } else {
      out.fields[name] = body;
    }
  }
  return out;
}

async function stubTests() {
  const seen = [];
  let respond = () => [200, {}];
  const stub = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const entry = { method: req.method, url: req.url, headers: req.headers, raw };
      if ((req.headers["content-type"] || "").startsWith("application/json")) entry.json = JSON.parse(raw.toString());
      if ((req.headers["content-type"] || "").startsWith("multipart/form-data")) entry.form = multipartFields(req, raw);
      seen.push(entry);
      const [status, payload] = respond(req);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${stub.address().port}`;
  const srv = startServer(base, "fdrk_test_key");
  await srv.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });

  const small = tmpFile("mockup-v2.png", Buffer.from("small image bytes"));
  const big = tmpFile("deck-v2.pdf", Buffer.alloc(10 * 1024 * 1024 + 1, 7));

  console.log("stub API");

  await test("tools/list offers asset_get and asset_add_version with the REST field names", async () => {
    const r = await srv.rpc("tools/list", {});
    const byName = Object.fromEntries(r.result.tools.map((t) => [t.name, t]));
    assert.deepStrictEqual(Object.keys(byName.asset_get.inputSchema.properties), ["project_id", "asset_id", "attachment_id"]);
    assert.deepStrictEqual(Object.keys(byName.asset_add_version.inputSchema.properties), [
      "project_id", "asset_id", "file_path", "parent_version_id", "note", "story_number", "epic_number",
    ]);
    assert.deepStrictEqual(byName.asset_add_version.inputSchema.required, ["project_id", "asset_id", "file_path", "parent_version_id"]);
  });

  await test("asset_get by asset_id: one GET of the asset", async () => {
    seen.length = 0;
    respond = () => [200, { asset: { id: A }, versions: [], references: [] }];
    const r = await srv.call("asset_get", { project_id: P, asset_id: A });
    assert.ok(r.value, r.error);
    assert.deepStrictEqual(seen.map((s) => `${s.method} ${s.url}`), [`GET /v1/projects/${P}/assets/${A}`]);
    assert.strictEqual(seen[0].headers.authorization, "Bearer fdrk_test_key");
  });

  await test("asset_get by attachment_id: resolve, then the asset, with the attachment's version", async () => {
    seen.length = 0;
    respond = (req) =>
      req.url.endsWith("/asset")
        ? [200, { asset: { id: A }, version: { id: V1, seq: 1 }, is_head: true }]
        : [200, { asset: { id: A }, versions: [{ id: V1 }], references: [] }];
    const r = await srv.call("asset_get", { project_id: P, attachment_id: ATT });
    assert.ok(r.value, r.error);
    assert.deepStrictEqual(seen.map((s) => `${s.method} ${s.url}`), [
      `GET /v1/projects/${P}/attachments/${ATT}/asset`,
      `GET /v1/projects/${P}/assets/${A}`,
    ]);
    assert.strictEqual(r.value.attachment_version.id, V1);
    assert.strictEqual(r.value.asset.id, A);
  });

  await test("asset_get with neither or both ids is refused before any request", async () => {
    seen.length = 0;
    assert.ok((await srv.call("asset_get", { project_id: P })).error);
    assert.ok((await srv.call("asset_get", { project_id: P, asset_id: A, attachment_id: ATT })).error);
    assert.strictEqual(seen.length, 0);
  });

  await test("asset_add_version, small file: multipart with parent_version_id, note, story_number", async () => {
    seen.length = 0;
    respond = () => [201, { version: { id: "v2", seq: 2, parent_version_id: V1 } }];
    const r = await srv.call("asset_add_version", {
      project_id: P, asset_id: A, file_path: small, parent_version_id: V1, note: "tighter spacing", story_number: 12,
    });
    assert.ok(r.value, r.error);
    assert.strictEqual(r.value.via, "multipart");
    assert.deepStrictEqual(seen.map((s) => `${s.method} ${s.url}`), [`POST /v1/projects/${P}/assets/${A}/versions`]);
    assert.deepStrictEqual(seen[0].form.fields, { parent_version_id: V1, note: "tighter spacing", story_number: "12" });
    assert.deepStrictEqual(seen[0].form.file, { field: "file", filename: "mockup-v2.png", type: "image/png", size: 17 });
  });

  await test("asset_add_version: epic_number goes as epic_number; both numbers are refused", async () => {
    seen.length = 0;
    respond = () => [201, { version: { seq: 2 } }];
    await srv.call("asset_add_version", { project_id: P, asset_id: A, file_path: small, parent_version_id: V1, epic_number: 3 });
    assert.deepStrictEqual(seen[0].form.fields, { parent_version_id: V1, epic_number: "3" });
    seen.length = 0;
    const r = await srv.call("asset_add_version", {
      project_id: P, asset_id: A, file_path: small, parent_version_id: V1, story_number: 1, epic_number: 3,
    });
    assert.ok(r.error);
    assert.strictEqual(seen.length, 0);
  });

  await test("asset_add_version, over 10 MB with direct_upload: slot, PUT, complete", async () => {
    seen.length = 0;
    respond = (req) => {
      if (req.url.endsWith("/uploads/config")) return [200, { direct_upload: true }];
      if (req.url.endsWith("/uploads")) {
        return [201, { id: "slot-1", upload: { url: `${base}/bucket/obj`, method: "PUT", headers: { "Content-Type": "application/pdf", "x-goog-meta": "m" } } }];
      }
      if (req.url === "/bucket/obj") return [200, {}];
      return [201, { version: { seq: 2 } }];
    };
    const r = await srv.call("asset_add_version", {
      project_id: P, asset_id: A, file_path: big, parent_version_id: V1, note: "n", story_number: 12,
    });
    assert.ok(r.value, r.error);
    assert.strictEqual(r.value.via, "upload_slot");
    assert.deepStrictEqual(seen.map((s) => `${s.method} ${s.url}`), [
      `GET /v1/projects/${P}/uploads/config`,
      `POST /v1/projects/${P}/uploads`,
      "PUT /bucket/obj",
      `POST /v1/projects/${P}/uploads/slot-1/complete`,
    ]);
    assert.deepStrictEqual(seen[1].json, {
      purpose: "asset_version", asset_id: A, filename: "deck-v2.pdf", content_type: "application/pdf",
      size: 10 * 1024 * 1024 + 1, parent_version_id: V1, note: "n", story_number: 12,
    });
    // The bucket gets exactly the signed headers and the bytes, and never
    // the Foundry key.
    assert.strictEqual(seen[2].headers.authorization, undefined);
    assert.strictEqual(seen[2].headers["x-goog-meta"], "m");
    assert.strictEqual(seen[2].raw.length, 10 * 1024 * 1024 + 1);
  });

  await test("asset_add_version, over 10 MB: a slot 5xx falls back to multipart", async () => {
    seen.length = 0;
    respond = (req) => {
      if (req.url.endsWith("/uploads/config")) return [200, { direct_upload: true }];
      if (req.url.endsWith("/uploads")) return [500, { error: "internal", message: "internal server error" }];
      return [201, { version: { seq: 2 } }];
    };
    const r = await srv.call("asset_add_version", { project_id: P, asset_id: A, file_path: big, parent_version_id: V1, note: "n" });
    assert.ok(r.value, r.error);
    assert.strictEqual(r.value.via, "multipart");
    assert.deepStrictEqual(seen.map((s) => `${s.method} ${s.url}`), [
      `GET /v1/projects/${P}/uploads/config`,
      `POST /v1/projects/${P}/uploads`,
      `POST /v1/projects/${P}/assets/${A}/versions`,
    ]);
    assert.deepStrictEqual(seen[2].form.fields, { parent_version_id: V1, note: "n" });
  });

  await test("asset_add_version, over 10 MB: a slot 4xx is an error, with no multipart retry", async () => {
    seen.length = 0;
    respond = (req) => {
      if (req.url.endsWith("/uploads/config")) return [200, { direct_upload: true }];
      if (req.url.endsWith("/uploads")) return [413, { error: "file_too_large", message: "file exceeds 50 MB limit" }];
      return [201, { version: { seq: 2 } }];
    };
    const r = await srv.call("asset_add_version", { project_id: P, asset_id: A, file_path: big, parent_version_id: V1 });
    assert.ok(r.error && /413/.test(r.error), r.error);
    assert.strictEqual(seen.length, 2);
  });

  await test("asset_add_version, over 10 MB without direct_upload: multipart", async () => {
    seen.length = 0;
    respond = (req) => (req.url.endsWith("/uploads/config") ? [200, { direct_upload: false }] : [201, { version: { seq: 2 } }]);
    const r = await srv.call("asset_add_version", { project_id: P, asset_id: A, file_path: big, parent_version_id: V1 });
    assert.strictEqual(r.value.via, "multipart");
    assert.deepStrictEqual(seen.map((s) => `${s.method} ${s.url}`), [
      `GET /v1/projects/${P}/uploads/config`,
      `POST /v1/projects/${P}/assets/${A}/versions`,
    ]);
  });

  await test("asset_add_version: a missing file fails before any request", async () => {
    seen.length = 0;
    const r = await srv.call("asset_add_version", { project_id: P, asset_id: A, file_path: "/no/such/file.png", parent_version_id: V1 });
    assert.ok(r.error && /no such file|ENOENT/i.test(r.error), r.error);
    assert.strictEqual(seen.length, 0);
  });

  // Not an asset tool, but this is the stub harness the plugin has (#688).
  await test("create_story passes acceptance_criteria through, and omits it when not given", async () => {
    seen.length = 0;
    respond = () => [201, { number: 7 }];
    const ac = "<ol><li>Sign in and open the project.</li><li>Open story #7. You should see …</li></ol>";
    let r = await srv.call("create_story", { project_id: P, type: "chore", title: "With criteria", acceptance_criteria: ac });
    assert.ok(r.value, r.error);
    r = await srv.call("create_story", { project_id: P, type: "chore", title: "Without" });
    assert.ok(r.value, r.error);
    assert.deepStrictEqual(seen.map((s) => `${s.method} ${s.url}`), [
      `POST /v1/projects/${P}/stories`,
      `POST /v1/projects/${P}/stories`,
    ]);
    assert.deepStrictEqual(seen[0].json, { type: "chore", title: "With criteria", acceptance_criteria: ac });
    assert.deepStrictEqual(seen[1].json, { type: "chore", title: "Without" });
    const tools = (await srv.rpc("tools/list", {})).result.tools;
    const cs = tools.find((t) => t.name === "create_story");
    assert.strictEqual(cs.inputSchema.properties.acceptance_criteria.type, "string");
  });

  srv.child.kill();
  stub.close();
}

// liveTests drives a real stack. The token is any bearer the API accepts
// (an agent key, or a user's access token).
async function liveTests() {
  const url = process.env.FOUNDRY_E2E_API_URL;
  const token = process.env.FOUNDRY_E2E_TOKEN;
  const project = process.env.FOUNDRY_E2E_PROJECT;
  const story = Number(process.env.FOUNDRY_E2E_STORY);
  console.log(`live stack at ${url}`);
  const rest = async (method, p, body, isForm) => {
    const res = await fetch(url + p, {
      method,
      headers: { authorization: "Bearer " + token, ...(body && !isForm ? { "content-type": "application/json" } : {}) },
      body: isForm ? body : body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${await res.text()}`);
    return res;
  };
  const base = `/v1/projects/${project}`;
  const list = async () => (await (await rest("GET", `${base}/stories/${story}/attachments`)).json()).attachments;
  const versions = async (assetId) => (await (await rest("GET", `${base}/assets/${assetId}`)).json()).versions;

  // v1: a plain story attachment.
  const name = `brief-${Date.now()}.txt`;
  const fd = new FormData();
  fd.append("file", new Blob(["v1 text"], { type: "text/plain" }), name);
  await rest("POST", `${base}/stories/${story}/attachments`, fd, true);
  const row = (await list()).find((a) => a.filename === name);
  assert.ok(row && row.asset_id && row.version_id, "the attachment has no asset");
  const srv = startServer(url, token);
  await srv.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });

  await test("live: asset_add_version makes v2 under v1 and moves the story's row", async () => {
    const f = tmpFile(name.replace("v1", "v2").replace(".txt", "-v2.txt"), "v2 text");
    const r = await srv.call("asset_add_version", {
      project_id: project, asset_id: row.asset_id, file_path: f, parent_version_id: row.version_id, story_number: story,
    });
    assert.ok(r.value, r.error);
    const v = (await versions(row.asset_id)).find((x) => x.seq === 2);
    assert.ok(v, "no v2");
    assert.strictEqual(v.parent_version_id, row.version_id);
    const moved = (await list()).find((a) => a.asset_id === row.asset_id);
    assert.strictEqual(moved.version_seq, 2);
  });

  // The test the story asks for: it must fail if the parent is dropped,
  // because the server then parents on the head, which is now v2.
  await test("live: a version under v1 again is v3, a branch from v1 (not from the head)", async () => {
    const f = tmpFile("branch.txt", "v3 text");
    const r = await srv.call("asset_add_version", {
      project_id: project, asset_id: row.asset_id, file_path: f, parent_version_id: row.version_id, note: "branch from v1",
    });
    assert.ok(r.value, r.error);
    assert.strictEqual(r.value.version.seq, 3);
    assert.strictEqual(r.value.version.parent_version_id, row.version_id);
    const v = (await versions(row.asset_id)).find((x) => x.seq === 3);
    assert.strictEqual(v.parent_version_id, row.version_id);
    assert.strictEqual(v.note, "branch from v1");
  });

  await test("live: a 30 MB file goes through an upload slot, bytes intact", async () => {
    const bytes = crypto.randomBytes(30 * 1024 * 1024);
    const f = tmpFile("big.bin", bytes);
    const v2 = (await versions(row.asset_id)).find((x) => x.seq === 2);
    const r = await srv.call(
      "asset_add_version",
      { project_id: project, asset_id: row.asset_id, file_path: f, parent_version_id: v2.id },
      120000,
    );
    assert.ok(r.value, r.error);
    if (!process.env.FOUNDRY_E2E_NO_SLOT) assert.strictEqual(r.value.via, "upload_slot");
    assert.strictEqual(r.value.version.seq, 4);
    assert.strictEqual(r.value.version.parent_version_id, v2.id);
    const res = await rest("GET", `${base}/attachments/${r.value.attachment.id}`);
    const got = crypto.createHash("sha256").update(Buffer.from(await res.arrayBuffer())).digest("hex");
    assert.strictEqual(got, crypto.createHash("sha256").update(bytes).digest("hex"));
  });

  await test("live: asset_get by attachment_id finds the asset and all four versions", async () => {
    const r = await srv.call("asset_get", { project_id: project, attachment_id: row.id });
    assert.ok(r.value, r.error);
    assert.strictEqual(r.value.asset.id, row.asset_id);
    assert.strictEqual(r.value.versions.length, 4);
    assert.strictEqual(r.value.attachment_version.seq, 1);
  });

  srv.child.kill();
}

(async () => {
  await stubTests();
  if (process.env.FOUNDRY_E2E_API_URL) await liveTests();
  else console.log("live stack: skipped (set FOUNDRY_E2E_API_URL, _TOKEN, _PROJECT, _STORY to run)");
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
