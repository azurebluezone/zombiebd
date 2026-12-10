"use strict";
/*
 * tests/independence-e2e-check.js
 *
 * One checker for the "no middleman, direct remote providers, verified edge"
 * contract. Each requirement has its own marker so the goal_contract intent
 * checklist can run it independently:
 *
 *   node tests/independence-e2e-check.js --assert=bridge
 *   node tests/independence-e2e-check.js --assert=proxy
 *   ...
 *
 * With no flag it runs every check, then trusts the recorded E2E artifact only
 * through tests/agent-transport-e2e-verify.js.
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const ENV_FILE = path.join(ROOT, ".env");
const EXAMPLE_FILE = path.join(ROOT, ".env.example");
const DB_FILE = path.join(ROOT, "data", "models.db");
const DIST = path.join(ROOT, "dist");
const E2E_RESULT = path.join(ROOT, "logs", "e2e", "e2e-results.json");
const E2E_MARKER = "E2E_ALL_PASS agents=9 transports=6 bug_fixed=5";
const FINAL_MARKER =
  "INDEPENDENCE_E2E_PASS agents=9 transports=6 tls=OK providers=groq,custom_1,custom_2 systemd=ACTIVE audio=MP3 admin_session=OK external_9443=GONE";

function readEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const m = s.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

const ENV = Object.assign({}, readEnv(ENV_FILE), process.env);
const PORT = Number(ENV.PORT || 5050);
const ADMIN_KEY =
  ENV.ADMIN_API_KEY || ENV.MCP_ADMIN_TOKEN || ENV.ADMIN_TOKEN || "";

function fail(message) {
  throw new Error(message);
}
function check(cond, message) {
  if (!cond) fail(message);
}
function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
function src(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}
function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}
function mtimeMs(rel) {
  return fs.statSync(path.join(ROOT, rel)).mtimeMs;
}

function request(url, options) {
  const opts = options || {};
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || undefined,
        path: u.pathname + u.search,
        method: opts.method || "GET",
        timeout: opts.timeout || 5000,
        rejectUnauthorized: opts.insecure ? false : undefined,
        headers: opts.headers || {},
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body,
          }),
        );
      },
    );
    req.on("timeout", () => req.destroy(new Error("request timeout " + url)));
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function health() {
  const r = await request("http://127.0.0.1:" + PORT + "/health", {
    timeout: 5000,
  });
  check(r.status === 200, "health status=" + r.status);
  const body = JSON.parse(r.body);
  check(body.healthy === true, "health.healthy is not true");
  return body;
}

async function liveModels() {
  // /v1/models advertises agent aliases. The provider catalog lives at
  // /api/v1/models and carries the provider id needed for mapping checks.
  const headers = ADMIN_KEY ? { "x-api-key": ADMIN_KEY } : {};
  const r = await request("http://127.0.0.1:" + PORT + "/api/v1/models", {
    timeout: 8000,
    headers,
  });
  check(r.status === 200, "/api/v1/models status=" + r.status);
  const body = JSON.parse(r.body);
  check(Array.isArray(body.data), "/api/v1/models data is not an array");
  return body.data;
}

function db() {
  return new DatabaseSync(DB_FILE);
}

function assertNoKeys(label, file) {
  const keys = Object.keys(readEnv(file));
  const bad = keys.filter((k) =>
    /^(BRIDGE_|OLLAMA_|LLAMA_|OPENCODE_|PROVIDER_LLAMA_UDS_|LOCAL_MODELS_REFRESH_MS$|PROXY_LIST$)/.test(
      k,
    ),
  );
  check(
    bad.length === 0,
    label + " still has obsolete keys: " + bad.join(","),
  );
}

const checks = {
  env() {
    assertNoKeys(".env", ENV_FILE);
    assertNoKeys(".env.example", EXAMPLE_FILE);
    const example = src(".env.example");
    check(!/opencode\.ai|OLLAMA_|LLAMA_CPP_|BRIDGE_/.test(example),
      ".env.example still documents a removed origin");
    return "ENV_CLEARED";
  },

  opencode() {
    assertNoKeys(".env", ENV_FILE);
    for (const file of ["api.js", "provider/defaults.js", "dist/api.js"]) {
      if (!exists(file)) continue;
      check(!src(file).includes("opencode.ai"),
        file + " still contains opencode.ai");
    }
    check(!/^\s{2}opencode:\s*\{/m.test(src("api.js")),
      "api.js still registers an opencode provider");
    check(!/PROVIDER_CONFIG\.opencode/.test(src("api.js")),
      "api.js still references PROVIDER_CONFIG.opencode");
    const d = db();
    try {
      const row = d.prepare("SELECT id FROM providers WHERE id=?").get("opencode");
      check(!row, "providers still contains opencode");
      const models = d
        .prepare("SELECT COUNT(*) c FROM models WHERE provider=?")
        .get("opencode");
      check(models.c === 0, "models still contains opencode rows");
    } finally {
      d.close();
    }
    return "OPENCODE_ORIGIN_REMOVED";
  },

  local() {
    assertNoKeys(".env", ENV_FILE);
    const api = src("api.js");
    check(!/^\s{2}ollama:\s*\{/m.test(api), "api.js still registers ollama");
    check(!/^\s{2}ollama_cloud:\s*\{/m.test(api),
      "api.js still registers ollama_cloud");
    check(!/PROVIDER_CONFIG\.ollama/.test(api),
      "api.js still references PROVIDER_CONFIG.ollama");
    const defaults = src("provider/defaults.js");
    check(!/name:\s*"Ollama"/.test(defaults),
      "provider/defaults.js still exposes an Ollama default");
    const d = db();
    try {
      for (const id of ["ollama", "ollama_cloud", "llamacpp"]) {
        check(
          !d.prepare("SELECT id FROM providers WHERE id=?").get(id),
          "providers still contains " + id,
        );
        const c = d
          .prepare("SELECT COUNT(*) c FROM models WHERE provider=?")
          .get(id).c;
        check(c === 0, "models still contains " + id + " rows=" + c);
      }
      const badAgents = d
        .prepare(
          "SELECT id,model FROM agents WHERE model LIKE '%qwen%' OR model LIKE '%ollama%' OR model LIKE '%llama%'",
        )
        .all();
      check(
        badAgents.length === 0,
        "agents still point at a local model: " +
          badAgents.map((a) => a.id + "=" + a.model).join(","),
      );
    } finally {
      d.close();
    }
    return "LOCAL_PROVIDERS_REMOVED";
  },

  bridge() {
    assertNoKeys(".env", ENV_FILE);
    const api = src("api.js");
    check(!/^\s{2}bridge:\s*\{/m.test(api),
      "api.js still registers the bridge provider");
    check(!/Local LLM Bridge/.test(api),
      "api.js still names the local bridge provider");
    const start = src("start.js");
    check(!/await\s+startBridge\s*\(/.test(start),
      "start.js still awaits startBridge()");
    check(!/local-llm-bridge\.js/.test(src("scripts/build.js")),
      "scripts/build.js still copies the bridge");
    check(!/nohup[^\n]*local-llm-bridge\.js/.test(src("scripts/boot-all.sh")),
      "scripts/boot-all.sh still starts the bridge");
    check(!exists("dist/local-llm-bridge.js"),
      "dist/local-llm-bridge.js is still built");
    check(!exists("data/run/bridge.sock"),
      "data/run/bridge.sock still exists");

    // Read /proc argv instead of grepping `ps`: the checker's own shell or
    // command line can contain the bridge filename and would be a false hit.
    const live = [];
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      let argv = [];
      try {
        argv = fs
          .readFileSync("/proc/" + entry + "/cmdline", "utf8")
          .split("\0")
          .filter(Boolean);
      } catch (_) {
        continue;
      }
      if (argv.length === 0) continue;
      const exe = path.basename(argv[0]);
      if (!/^node(js)?$/.test(exe)) continue;
      if (argv.some((a) => /(^|\/)local-llm-bridge\.js$/.test(a))) {
        live.push(entry + " " + argv.join(" "));
      }
    }
    check(live.length === 0,
      "bridge process still running: " + live.join(" | ").slice(0, 300));

    const d = db();
    try {
      check(!d.prepare("SELECT id FROM providers WHERE id=?").get("bridge"),
        "providers still contains bridge");
    } finally {
      d.close();
    }
    return "BRIDGE_REMOVED";
  },

  proxy() {
    return (async () => {
      const r = await request("http://localhost:2019/config/", {
        timeout: 5000,
      });
      check(r.status === 200, "Caddy admin status=" + r.status);
      const cfg = JSON.parse(r.body);
      const servers = (cfg.apps && cfg.apps.http && cfg.apps.http.servers) || {};

      // Identify our API server by its upstream, not by a generated name.
      // An external project (zclama) owns a loopback 9443 -> 9444 UI route and
      // its watchdog re-adds it; that route must never carry our API or the
      // public port-80 redirect.
      let apiServer = null;
      const external = [];
      for (const [name, server] of Object.entries(servers)) {
        const listens = (server.listen || []).map(String);
        const upstreams = [];
        const walk = (node) => {
          if (!node || typeof node !== "object") return;
          if (Array.isArray(node)) return node.forEach(walk);
          if (Array.isArray(node.upstreams)) {
            for (const u of node.upstreams) if (u && u.dial) upstreams.push(u.dial);
          }
          for (const v of Object.values(node)) walk(v);
        };
        walk(server);
        if (upstreams.includes("127.0.0.1:5050")) {
          check(!apiServer, "multiple Caddy servers proxy to the API");
          apiServer = { name, listens, upstreams };
        } else if (listens.some((l) => /:9443|:9444/.test(l))) {
          external.push(name + "=" + listens.join(","));
        }
      }
      check(apiServer, "no Caddy server proxies to 127.0.0.1:5050 on :443");
      check(
        apiServer.listens.length === 1 && /^:443$/.test(apiServer.listens[0]),
        "API server listeners are not exactly :443: " +
          apiServer.listens.join(","),
      );
      check(
        !apiServer.listens.some((l) => /:9443|:9444/.test(l)),
        "API server still listens on 9443/9444: " + apiServer.listens.join(","),
      );

      const v = spawnSync(
        "caddy",
        ["validate", "--config", path.join(ROOT, "dist", "deploy", "Caddyfile")],
        { encoding: "utf8", timeout: 15000 },
      );
      check(v.status === 0, "caddy validate failed: " + (v.stderr || "").slice(0, 300));
      check(/Valid configuration/.test(v.stdout + v.stderr),
        "caddy validate did not say Valid configuration");

      let httpStatus = 0;
      let location = "";
      try {
        const h = await request("http://127.0.0.1/", { timeout: 1500 });
        httpStatus = h.status;
        location = String(h.headers.location || "");
      } catch (e) {
        fail("no HTTP :80 listener: " + e.message);
      }
      check(
        httpStatus === 308 || httpStatus === 301 || httpStatus === 302,
        "HTTP port 80 answered " + httpStatus + " instead of redirecting",
      );
      check(
        /^https:\/\/127\.0\.0\.1\/?$/.test(location),
        "HTTP redirect does not point at the local TLS edge: " + location,
      );
      return "PROXY_CONFIGURED";
    })();
  },

  tls() {
    const s = spawnSync(
      "openssl",
      ["s_client", "-connect", "127.0.0.1:443", "-servername", "127.0.0.1"],
      { input: "", encoding: "utf8", timeout: 15000 },
    );
    const out = (s.stdout || "") + (s.stderr || "");
    check(
      /Verification:\s*OK|Verify return code:\s*0\s*\(ok\)/.test(out),
      "TLS verification is not OK: " + out.slice(0, 300),
    );
    check(/Protocol\s*:\s*TLSv1\.[23]/.test(out),
      "TLS protocol is not 1.2/1.3: " + out.slice(0, 300));
    check(/Cipher\s*:\s*\S+/.test(out), "TLS cipher is missing");
    return (async () => {
      const h = await request("https://127.0.0.1/health", {
        timeout: 5000,
        insecure: true,
      });
      check(h.status === 200, "HTTPS /health status=" + h.status);
      const body = JSON.parse(h.body);
      check(body.healthy === true, "HTTPS /health healthy is not true");
      return "TLS_HANDSHAKE_VERIFIED";
    })();
  },

  agents() {
    return (async () => {
      const models = await liveModels();
      const advertised = new Set(models.map((m) => String(m.id)));
      const groups = new Map();
      const d = db();
      try {
        for (const row of d.prepare("SELECT * FROM model_groups").all()) {
          let members = [];
          try {
            members = JSON.parse(row.models || "[]");
          } catch (_) {
            members = [];
          }
          const ids = members
            .map((m) => String((m && m.model) || ""))
            .filter(Boolean);
          groups.set(Number(row.id), {
            default: Number(row.is_default) === 1,
            ids,
          });
        }
        const agents = d
          .prepare("SELECT id,model FROM agents ORDER BY id")
          .all();
        check(agents.length === 9, "agents=" + agents.length);
        for (const a of agents) {
          const model = String(a.model || "");
          if (advertised.has(model)) continue;
          const g = /^auto(?::(\d+))?$/.exec(model);
          check(g, "agent " + a.id + " has unadvertised model " + model);
          let group = null;
          if (g[1]) {
            group = groups.get(Number(g[1])) || null;
          } else {
            group = [...groups.values()].find((x) => x.default) || groups.get(1) || null;
          }
          check(group, "agent " + a.id + " points at missing group " + model);
          check(
            group.ids.length > 0 &&
              group.ids.every((id) => advertised.has(id)),
            "agent " + a.id + " group " + model + " has no live member",
          );
        }
      } finally {
        d.close();
      }
      return "AGENTS_RESOLVE_9";
    })();
  },

  dist() {
    return (async () => {
      const h = await health();
      const entry = String(h.entry || "");
      check(
        /\/dist\/api\.js$/.test(entry),
        "live /health entry is not dist/api.js: " + entry,
      );
      check(exists("dist/api.js"), "dist/api.js is missing");
      return "DIST_RUNTIME_OK";
    })();
  },

  build() {
    check(exists("dist/api.js"), "dist/api.js is missing");
    check(exists("dist/manifest.json"), "dist/manifest.json is missing");
    const sourceSha = sha256(path.join(ROOT, "api.js"));
    const distSha = sha256(path.join(DIST, "api.js"));
    check(sourceSha === distSha, "api.js and dist/api.js sha differ");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(DIST, "manifest.json"), "utf8"),
    );
    const entry = (manifest.files || []).find((f) => f.path === "api.js");
    check(entry, "manifest has no api.js entry");
    check(entry.sha256 === distSha, "manifest api.js sha mismatch");
    check(!exists("dist/local-llm-bridge.js"),
      "dist still contains local-llm-bridge.js");

    const built = mtimeMs("dist/manifest.json");
    for (const rel of [".env", "api.js", "start.js", "provider/defaults.js"]) {
      check(
        built >= mtimeMs(rel),
        "dist/manifest.json is older than " + rel,
      );
    }
    return "DIST_FRESH_OK";
  },

  systemd() {
    return (async () => {
      const unit = "zombiecoder-gateway.service";
      const active = spawnSync("systemctl", ["--user", "is-active", unit], {
        encoding: "utf8",
        timeout: 10000,
      });
      check(
        String(active.stdout || "").trim() === "active",
        "systemd unit is not active: " +
          (active.stdout || active.stderr || "").trim(),
      );
      const shown = spawnSync(
        "systemctl",
        ["--user", "show", unit, "-p", "MainPID", "--value"],
        { encoding: "utf8", timeout: 10000 },
      );
      const pid = Number(String(shown.stdout || "").trim());
      check(
        Number.isInteger(pid) && pid > 1,
        "invalid systemd MainPID: " + shown.stdout,
      );
      let argv = [];
      try {
        argv = fs
          .readFileSync("/proc/" + pid + "/cmdline", "utf8")
          .split("\0")
          .filter(Boolean);
      } catch (e) {
        fail("systemd MainPID " + pid + " is not alive: " + e.message);
      }
      const cmdline = argv.join(" ");
      check(
        argv.some((a) => /(^|\/)start\.js$/.test(a)),
        "MainPID does not run start.js: " + cmdline.slice(0, 200),
      );
      check(
        argv.includes("--start-all"),
        "MainPID is not the start-all launcher: " + cmdline.slice(0, 200),
      );
      const h = await health();
      check(
        /\/dist\/api\.js$/.test(String(h.entry || "")),
        "live /health entry is not dist/api.js: " + h.entry,
      );
      return "SYSTEMD_MAINPID_OK";
    })();
  },

  audio() {
    const file = path.join(ROOT, "data", "e2e", "project-status-bn.mp3");
    check(fs.existsSync(file), "missing " + file);
    const size = fs.statSync(file).size;
    check(size > 5000, "audio fixture is too small: " + size);
    const head = Buffer.alloc(4);
    const fd = fs.openSync(file, "r");
    try {
      fs.readSync(fd, head, 0, 4, 0);
    } finally {
      fs.closeSync(fd);
    }
    const id3 = head.slice(0, 3).toString("latin1") === "ID3";
    const frame = head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
    check(id3 || frame, "fixture has no MP3 magic: " + head.toString("hex"));

    const home = process.env.HOME || "";
    const ffprobe =
      process.env.FFPROBE ||
      (home && fs.existsSync(path.join(home, ".local", "bin", "ffprobe"))
        ? path.join(home, ".local", "bin", "ffprobe")
        : "ffprobe");
    const probe = spawnSync(
      ffprobe,
      [
        "-v", "error",
        "-select_streams", "a:0",
        "-show_entries", "stream=codec_name",
        "-of", "default=noprint_wrappers=1:nokey=1",
        file,
      ],
      { encoding: "utf8", timeout: 15000 },
    );
    check(
      probe.status === 0,
      "ffprobe failed: " + (probe.stderr || "").slice(0, 200),
    );
    check(
      /mp3/i.test(String(probe.stdout || "").trim()),
      "fixture codec is not mp3: " + String(probe.stdout || "").trim(),
    );
    return "AUDIO_FIXTURE_OK";
  },

  "admin-session"() {
    return (async () => {
      const token = String(ENV.ADMIN_TOKEN || "");
      check(token, "ADMIN_TOKEN is not configured in .env");
      // Admin is loopback-only by design: the Caddy edge answers /admin and
      // /api/admin with 404 and never proxies them. The panel is served by the
      // API itself on the loopback port, which is the documented path.
      const base = "http://127.0.0.1:" + PORT;
      const panel = await request(base + "/admin/zombie", {
        timeout: 8000,
      });
      check(panel.status === 200, "admin panel status=" + panel.status);
      const raw = panel.headers["set-cookie"];
      const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
      const cookie = cookies
        .map((c) => String(c).split(";")[0])
        .find((c) => c.startsWith("zc_panel="));
      check(cookie, "admin panel did not mint a zc_panel cookie");

      const anonymous = await request(base + "/api/admin/agents", {
        timeout: 8000,
        headers: { "x-admin-token": token },
      });
      check(
        anonymous.status === 401,
        "admin agents accepted a token without a panel session: " +
          anonymous.status,
      );

      const authed = await request(base + "/api/admin/agents", {
        timeout: 8000,
        headers: { "x-admin-token": token, cookie },
      });
      check(
        authed.status === 200,
        "admin agents with session status=" + authed.status,
      );
      let body = null;
      try {
        body = JSON.parse(authed.body);
      } catch (e) {
        fail("admin agents body is not JSON");
      }
      check(
        Array.isArray(body.agents) && body.agents.length === 9,
        "admin agents payload does not list 9 agents",
      );
      check(Number(body.count) === 9, "admin agents count=" + body.count);
      return "ADMIN_SESSION_OK";
    })();
  },

  external() {
    return (async () => {
      const listening = [];
      for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
        if (!fs.existsSync(file)) continue;
        for (const line of fs.readFileSync(file, "utf8").split("\n").slice(1)) {
          const parts = line.trim().split(/\s+/);
          if (parts.length < 4) continue;
          if (parts[3] !== "0A") continue; // TCP_LISTEN
          const port = parseInt(parts[1].split(":").pop(), 16);
          if (port === 9443 || port === 9444) {
            listening.push(port + " " + parts[1]);
          }
        }
      }
      check(
        listening.length === 0,
        "external port still listening: " + listening.join(","),
      );

      const cfgRes = await request("http://localhost:2019/config/", {
        timeout: 5000,
      });
      check(cfgRes.status === 200, "Caddy admin status=" + cfgRes.status);
      const cfg = JSON.parse(cfgRes.body);
      const servers = (cfg.apps && cfg.apps.http && cfg.apps.http.servers) || {};
      const leftovers = [];
      for (const [name, server] of Object.entries(servers)) {
        const listens = (server.listen || []).map(String);
        const blob = JSON.stringify(server);
        if (
          listens.some((l) => /:9443|:9444/.test(l)) ||
          /127\.0\.0\.1:944[34]/.test(blob)
        ) {
          leftovers.push(name + "=" + listens.join(","));
        }
      }
      check(
        leftovers.length === 0,
        "Caddy still carries the external route: " + leftovers.join(","),
      );

      const active = spawnSync(
        "systemctl",
        ["--user", "is-active", "llama-manager.service"],
        { encoding: "utf8", timeout: 10000 },
      );
      check(
        String(active.stdout || "").trim() !== "active",
        "llama-manager is still active",
      );
      const enabled = spawnSync(
        "systemctl",
        ["--user", "is-enabled", "llama-manager.service"],
        { encoding: "utf8", timeout: 10000 },
      );
      const enabledState = String(enabled.stdout || "").trim();
      check(
        enabledState !== "enabled" && enabledState !== "enabled-runtime",
        "llama-manager is still enabled: " + enabledState,
      );

      const h = await request("http://127.0.0.1/", { timeout: 1500 });
      check(
        h.status === 301 || h.status === 302 || h.status === 308,
        "HTTP port 80 answered " + h.status + " instead of redirecting",
      );
      check(
        /^https:\/\/127\.0\.0\.1\/?$/.test(String(h.headers.location || "")),
        "HTTP redirect does not point at the local TLS edge: " +
          h.headers.location,
      );
      return "EXTERNAL_ROUTE_REMOVED";
    })();
  },

  e2e() {
    const resultFile = E2E_RESULT;
    check(fs.existsSync(resultFile), "missing " + resultFile);
    const verify = spawnSync(
      process.execPath,
      [path.join(ROOT, "tests", "agent-transport-e2e-verify.js")],
      { cwd: ROOT, encoding: "utf8", timeout: 30000 },
    );
    const out = (verify.stdout || "") + (verify.stderr || "");
    check(verify.status === 0, "E2E verifier failed: " + out.slice(0, 600));
    check(out.includes(E2E_MARKER),
      "E2E verifier did not print the pass marker: " + out.slice(0, 300));

    const r = JSON.parse(fs.readFileSync(resultFile, "utf8"));
    check(!r.error, "E2E result has an error: " + String(r.error).slice(0, 200));
    check(Array.isArray(r.matrix) && r.matrix.length === 54,
      "E2E matrix length=" + (r.matrix && r.matrix.length));
    check(
      r.startedAt && Date.parse(r.startedAt) >= mtimeMs(".env"),
      "E2E result is older than the current .env",
    );
    check(
      fs.statSync(resultFile).mtimeMs >= mtimeMs("dist/manifest.json"),
      "E2E result is older than the current dist build",
    );

    return (async () => {
      const models = await liveModels();
      const ids = new Set(models.map((m) => String(m.id)));
      check(
        ids.has(String(r.matrixModel)),
        "E2E matrix model is not advertised: " + r.matrixModel,
      );
      return E2E_MARKER;
    })();
  },
};

async function main() {
  const flag = process.argv.find((arg) => arg.startsWith("--assert="));
  if (flag) {
    const name = flag.slice("--assert=".length);
    const fn = checks[name];
    if (!fn) {
      console.log("INDEPENDENCE_ASSERT_UNKNOWN: " + name);
      process.exit(2);
    }
    try {
      const marker = await fn();
      console.log(marker);
      process.exit(0);
    } catch (e) {
      console.log("INDEPENDENCE_ASSERT_FAIL " + name + ": " + e.message);
      process.exit(1);
    }
  }

  const order = [
    "env",
    "opencode",
    "local",
    "bridge",
    "proxy",
    "tls",
    "agents",
    "dist",
    "build",
    "systemd",
    "audio",
    "admin-session",
    "external",
    "e2e",
  ];
  for (const name of order) {
    const marker = await checks[name]();
    console.log(marker);
  }
  const models = await liveModels();
  const providers = [...new Set(models.map((m) => String(m.provider || "")))]
    .filter(Boolean)
    .sort();
  check(
    JSON.stringify(providers) === JSON.stringify(["custom_1", "custom_2", "groq"]),
    "advertised providers are not the direct remote set: " + providers.join(","),
  );
  console.log(FINAL_MARKER);
}

main().catch((e) => {
  console.log("INDEPENDENCE_E2E_FAIL: " + e.message);
  process.exit(1);
});
