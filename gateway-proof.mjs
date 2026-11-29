import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:https";
import { createServer as createNetServer } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { zstdDecompressSync, gunzipSync } from "node:zlib";
import assert from "node:assert/strict";
const exec = promisify(execFile);
const [repo, root, exitArg] = process.argv.slice(2);
const exit = Number(exitArg);
assert([0, 7].includes(exit));
await fs.mkdir(root, { recursive: false, mode: 0o700 });
const space = path.join(root, "workspace"),
  home = path.join(root, "home"),
  state = path.join(root, "state"),
  conf = path.join(root, "config.json");
for (const dir of [space, home, state, path.join(home, ".codex")])
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
assert(path.isAbsolute(repo) && path.isAbsolute(root), "both paths must be absolute");
const token = randomUUID(),
  sessionKey = "agent:main:yield-proof",
  baseTime = Date.now();
const log = (event, details = {}) =>
  console.log(JSON.stringify({ event, ms: Date.now() - baseTime, ...details }));
let marker;
const statusText = "Your original command is still running.";
let handle,
  launches = 0,
  yields = 0,
  wakes = 0,
  statusReplies = 0,
  replyId = 0,
  serverError;
const alive = async (name) =>
  fs.stat(path.join(space, name)).then(
    () => true,
    () => false,
  );
const flatten = (tools, ns) =>
  tools.flatMap((t) =>
    t.type === "namespace" ? flatten(t.tools || [], t.name) : [{ name: t.name || "", ns }],
  );
function textOf(v) {
  return typeof v === "string" ? v : JSON.stringify(v);
}
const cert = path.join(root, "loopback.crt"),
  key = path.join(root, "loopback.key");
await exec("openssl", [
  "req",
  "-x509",
  "-newkey",
  "rsa:2048",
  "-nodes",
  "-days",
  "1",
  "-subj",
  "/CN=localhost",
  "-addext",
  "subjectAltName=IP:127.0.0.1,DNS:localhost",
  "-keyout",
  key,
  "-out",
  cert,
]);
const ca = path.join(root, "ca.crt"),
  cak = path.join(root, "ca.key"),
  csr = path.join(root, "server.csr"),
  ext = path.join(root, "server.ext");
await exec("openssl", [
  "req",
  "-x509",
  "-newkey",
  "rsa:2048",
  "-nodes",
  "-days",
  "1",
  "-subj",
  "/CN=Local Proof CA",
  "-addext",
  "basicConstraints=critical,CA:TRUE",
  "-keyout",
  cak,
  "-out",
  ca,
]);
await exec("openssl", ["req", "-new", "-key", key, "-subj", "/CN=localhost", "-out", csr]);
await fs.writeFile(
  ext,
  "basicConstraints=CA:FALSE\nsubjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n",
);
await exec("openssl", [
  "x509",
  "-req",
  "-in",
  csr,
  "-CA",
  ca,
  "-CAkey",
  cak,
  "-CAcreateserial",
  "-days",
  "1",
  "-sha256",
  "-extfile",
  ext,
  "-out",
  cert,
]);
const provider = createServer(
  { key: await fs.readFile(key), cert: await fs.readFile(cert) },
  async (req, res) => {
    try {
      if (!req.url.includes("responses")) {
        res.writeHead(404);
        res.end();
        return;
      }
      let pieces = [];
      for await (const c of req) pieces.push(c);
      let buf = Buffer.concat(pieces);
      if (req.headers["content-encoding"] === "zstd") buf = zstdDecompressSync(buf);
      if (req.headers["content-encoding"] === "gzip") buf = gunzipSync(buf);
      const body = JSON.parse(buf),
        input = body.input || [],
        toolset = flatten(body.tools || []),
        latestUser = input.findLast((x) => x.role === "user"),
        user = textOf(latestUser?.content) || "";
      replyId++;
      const out = input.filter((x) => x.type?.endsWith("call_output")).map((x) => textOf(x.output));
      const latestOut = out.at(-1) || "";
      const matched = [...out]
        .reverse()
        .map((o) => o.match(/(?:session ID|session_id|session handle)\D{0,12}(\d+)/i))
        .find(Boolean);
      if (matched && !handle) {
        handle = matched[1];
        log("native_handle", { handle });
      }
      const isWake = /Command session \d+ exited with code/i.test(user);
      let target, args, answer;
      if (isWake) {
        wakes++;
        const reportedExit = Number(user.match(/exited with code (\d+)/i)[1]);
        assert.equal(reportedExit, exit);
        assert(await alive("exits"), "gateway resumed before the native command finished");
        const original = user.match(/NATIVE_OUTPUT_[0-9a-f-]{36}/i);
        assert(original, "original command output absent from Gateway wake");
        assert(
          user.includes("EXTERNAL_UNTRUSTED_CONTENT"),
          "expected a clearly marked tool-output boundary",
        );
        marker = original[0];
        answer = "Collected " + marker + " exit " + reportedExit;
        log("gateway_wake_received", {
          exitCode: reportedExit,
          source: "native exit receipt",
          originalOutput: marker,
        });
      } else if (/PROOF_STATUS/.test(user)) {
        answer = statusText;
        statusReplies++;
      } else if (!launches) {
        target = "exec_command";
        args = {
          cmd:
            "echo start >> starts; for i in $(seq 1 85); do test -f finish && break; sleep 1; done; echo exit >> exits; v=NATIVE_OUTPUT_$(cat /proc/sys/kernel/random/uuid); echo $v > expected-marker; echo $v; exit " +
            exit,
          workdir: space,
          yield_time_ms: 100,
          max_output_tokens: 120,
        };
        launches++;
      } else if (handle && !yields) {
        target = "sessions_yield";
        args = { commandSessionId: handle, message: "Waiting for the original command." };
        yields++;
      } else {
        log("foreground_model_held_open", { yieldReceipt: /yielded/.test(latestOut) });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        return;
      }
      const resp = {
          id: "resp_" + replyId,
          object: "response",
          status: "in_progress",
          model: body.model,
          output: [],
        },
        id = "item_" + replyId;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      let seq = 0;
      const event = (type, data) =>
        res.write(
          "event: " +
            type +
            "\ndata: " +
            JSON.stringify({ type, sequence_number: ++seq, ...data }) +
            "\n\n",
        );
      event("response.created", { response: resp });
      let item;
      if (target) {
        const t = toolset.find((t) => t.name === target || t.name.endsWith("__" + target));
        assert(
          t,
          "Missing " + target + "; available " + toolset.map((t) => t.ns + "." + t.name).join(","),
        );
        item = {
          type: "function_call",
          id,
          call_id: "call_" + replyId,
          name: t.name,
          ...(t.ns ? { namespace: t.ns } : {}),
          arguments: JSON.stringify(args),
          status: "completed",
        };
        event("response.output_item.added", {
          output_index: 0,
          item: { ...item, arguments: "", status: "in_progress" },
        });
        event("response.function_call_arguments.delta", {
          output_index: 0,
          item_id: id,
          delta: item.arguments,
        });
        event("response.function_call_arguments.done", {
          output_index: 0,
          item_id: id,
          arguments: item.arguments,
        });
        log("model_tool", { target });
      } else {
        item = {
          id,
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: answer, annotations: [] }],
        };
        event("response.output_item.added", {
          output_index: 0,
          item: { ...item, status: "in_progress", content: [] },
        });
        event("response.content_part.added", {
          output_index: 0,
          item_id: id,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        });
        event("response.output_text.delta", {
          output_index: 0,
          item_id: id,
          content_index: 0,
          delta: answer,
        });
        event("response.output_text.done", {
          output_index: 0,
          item_id: id,
          content_index: 0,
          text: answer,
        });
        event("response.content_part.done", {
          output_index: 0,
          item_id: id,
          content_index: 0,
          part: item.content[0],
        });
      }
      event("response.output_item.done", { output_index: 0, item });
      event("response.completed", {
        response: {
          ...resp,
          status: "completed",
          output: [item],
          usage: { input_tokens: 128, output_tokens: 16, total_tokens: 144 },
        },
      });
      res.end();
    } catch (e) {
      serverError = e;
      console.error("SCRIPTED PROVIDER", String(e));
      res.destroy();
    }
  },
);
provider.listen(0, "127.0.0.1");
await once(provider, "listening");
const baseUrl = "https://127.0.0.1:" + provider.address().port + "/v1";
const tmp = createNetServer();
tmp.listen(0, "127.0.0.1");
await once(tmp, "listening");
const port = tmp.address().port;
await new Promise((r) => tmp.close(r));
const codexBin =
  process.env.PROOF_CODEX_BIN ||
  path.join(
    repo,
    "node_modules/.pnpm/@openai+codex@0.172.0-linux-x64/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex",
  );
const cli = path.join(repo, "dist/entry.js");
const model = "gpt-5.5";
const config = {
  gateway: {
    mode: "local",
    bind: "loopback",
    port,
    auth: { mode: "token", token },
    controlUi: { enabled: false },
  },
  plugins: {
    allow: ["codex", "openai"],
    entries: {
      codex: {
        enabled: true,
        config: {
          discovery: { enabled: false },
          appServer: { command: codexBin, homeScope: "user" },
        },
      },
      openai: { enabled: true },
    },
  },
  models: {
    providers: {
      fixture: {
        baseUrl,
        agentRuntime: { id: "codex" },
        api: "openai-responses",
        auth: "native-command",
        models: [{ id: model, name: model }],
      },
    },
  },
  agents: {
    defaults: { workspace: space, model: { primary: "fixture/" + model }, thinkingDefault: "off" },
  },
  tools: { profile: "full", toolSearch: { enabled: false }, codeMode: false },
};
await fs.writeFile(conf, JSON.stringify(config), { mode: 0o600 });
const auth = path.join(root, "proof-token");
await fs.writeFile(auth, '#!/bin/sh\nprintf "%s\\n" synthetic-proof-key\n', { mode: 0o700 });
await fs.writeFile(
  path.join(home, ".codex", "config.toml"),
  `model = "gpt-5.5"
model_provider = "fixture"
[model_providers.fixture]
name = "Fixture"
base_url = "${baseUrl}"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
[model_providers.fixture.auth]
command = "${auth}"
[features]
code_mode = false
unified_exec = true
[analytics]
enabled = false
`,
);
const env = {
  NODE_EXTRA_CA_CERTS: ca,
  SSL_CERT_FILE: ca,
  PATH: path.dirname(process.execPath) + ":/usr/local/bin:/usr/bin:/bin",
  LANG: "C.UTF-8",
  HOME: home,
  CODEX_HOME: path.join(home, ".codex"),
  OPENCLAW_HOME: home,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: conf,
  OPENCLAW_GATEWAY_TOKEN: token,
  OPENAI_API_KEY: "synthetic-proof-key",
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_SKIP_CRON: "1",
  OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
  OPENCLAW_SKIP_CANVAS_HOST: "1",
  NO_COLOR: "1",
};
const gateway = spawn(process.execPath, [cli, "gateway", "run", "--port", String(port)], {
  cwd: space,
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
const gwlog = createWriteStream(path.join(root, "gateway.log"));
gateway.stdout.pipe(gwlog, { end: false });
gateway.stderr.pipe(gwlog, { end: false });
async function rpc(method, params = {}) {
  const out = await exec(
    process.execPath,
    [
      cli,
      "gateway",
      "call",
      method,
      "--params",
      JSON.stringify(params),
      "--timeout",
      "12000",
      "--json",
    ],
    { env, cwd: space, timeout: 19000, maxBuffer: 8e6 },
  );
  return JSON.parse(out.stdout.slice(out.stdout.search(/^[{[]/m)));
}
async function waitFor(fn, ms, description) {
  const until = Date.now() + ms;
  let last;
  while (Date.now() < until) {
    if (serverError) throw serverError;
    if (gateway.exitCode !== null) throw Error("gateway exited " + gateway.exitCode);
    try {
      const ret = await fn();
      if (ret) return ret;
    } catch (e) {
      last = e;
    }
    await delay(300);
  }
  throw Error("timeout " + description + " " + (last?.message || ""));
}
const send = (message) => rpc("chat.send", { sessionKey, message, idempotencyKey: randomUUID() });
const history = async () => {
  const h = await rpc("chat.history", { sessionKey, limit: 60 });
  return h.messages
    .filter((x) => x.role === "assistant")
    .map((x) =>
      Array.isArray(x.content)
        ? x.content
            .filter((c) => c.type === "text")
            .map((c) => c.text)
            .join("")
        : x.content,
    );
};
try {
  await waitFor(() => rpc("health"), 65000, "gateway ready");
  log("gateway_ready");
  await send("PROOF_START: Start the proof command, then yield to its original handle.");
  log("origin_submitted");
  await waitFor(() => yields, 48000, "native call and yield");
  await delay(600);
  await send("PROOF_STATUS: Is the original command still running?");
  log("status_submitted");
  await waitFor(
    async () => (await history()).some((x) => x?.includes(statusText)),
    19000,
    "status reply before exit",
  );
  assert(await alive("starts"));
  assert(!(await alive("exits")));
  log("status_delivered_before_exit");
  log("release_original_shell");
  await fs.writeFile(path.join(space, "finish"), "release command");
  await waitFor(() => alive("exits"), 5000, "exit");
  await waitFor(
    async () => {
      const a = await history();
      return (
        a.filter((x) => x?.includes("Collected " + marker + " exit " + exit)).length === 1 && a
      );
    },
    45000,
    "one automatic continuation with original output",
  );
  await delay(4000);
  const final = await history();
  assert.equal(final.filter((x) => x?.includes("Collected " + marker)).length, 1);
  assert.equal(marker, (await fs.readFile(path.join(space, "expected-marker"), "utf8")).trim());
  assert.equal(launches, 1);
  assert.equal(wakes, 1);
  assert.equal(yields, 1);
  assert.equal(statusReplies, 1);
  assert.equal((await fs.readFile(path.join(space, "starts"), "utf8")).trim(), "start");
  assert.equal((await fs.readFile(path.join(space, "exits"), "utf8")).trim(), "exit");
  assert.equal(final.filter((x) => x?.includes(statusText)).length, 1);
  const transcript = new DatabaseSync(path.join(state, "agents/main/agent/openclaw-agent.sqlite"), {
    readOnly: true,
  });
  try {
    const failure = transcript
      .prepare(
        "SELECT count(*) AS n FROM transcript_events WHERE navigation_custom_type='run-failed-before-reply' OR json_extract(event_json,'$.customType')='run-failed-before-reply'",
      )
      .get();
    assert.equal(failure.n, 0, "Gateway recorded a failed initiating turn");
  } finally {
    transcript.close();
  }
  log("verified", {
    foregroundFailureRecords: 0,
    exitCode: exit,
    userMessagesSent: 2,
    shellLaunches: launches,
    nativeYields: yields,
    gatewayWakes: wakes,
    finalRepliesWithOriginalOutput: 1,
    statusBeforeExit: true,
    terminalOutputVerified: true,
  });
} finally {
  await fs.writeFile(path.join(space, "finish"), "cleanup");
  gateway.kill("SIGTERM");
  provider.closeAllConnections();
  provider.close();
  await Promise.race([once(gateway, "close"), delay(4500)]);
  gwlog.end();
}
