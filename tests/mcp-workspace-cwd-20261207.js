"use strict";

/**
 * tests/mcp-workspace-cwd-20261207.js — live proof that a roots-less MCP
 * initialize still registers a working directory.
 *
 * Steps:
 *   1. initialize with no roots and no X-MCP-Client-Dir -> the stable checkout
 *      root is registered, x-zc-workspace-id is returned, working_dir is set.
 *   2. initialize with X-MCP-Client-Dir -> that directory is the working_dir
 *      and roots_detected is true.
 *   3. .missionbarisal/jetbrains-ai.json carries the MCP url, the
 *      X-MCP-Client-Dir header and a timeout.
 *
 * Run: node tests/mcp-workspace-cwd-20261207.js
 * Prints MCP_WORKSPACE_CWD_OK only when every step passes.
 */

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");

function readEnvValue(key) {
  try {
    const text = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && m[1] === key) return m[2].replace(/^["']|["']$/g, "");
    }
  } catch (_) {
    /* .env is optional; defaults apply */
  }
  return "";
}

function request(port, body, headers) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/mcp",
        headers: Object.assign(
          {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          headers || {},
        ),
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch (_) {
            /* non-JSON body stays null */
          }
          resolve({ status: res.statusCode, headers: res.headers, json });
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(15000, () => req.destroy(new Error("request timeout")));
    req.write(payload);
    req.end();
  });
}

function initBody(name, id) {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      clientInfo: { name, version: "3.2.1" },
    },
  };
}

(async () => {
  const port = Number(process.env.PORT || readEnvValue("PORT") || 5050);

  // 1. No roots, no header: the stable checkout root must be registered.
  const cwdInit = await request(port, initBody("zc-workspace-cwd", 1));
  assert.strictEqual(cwdInit.status, 200, "cwd initialize HTTP status");
  assert.strictEqual(
    cwdInit.headers["mcp-protocol-version"],
    "2025-11-25",
    "cwd initialize negotiates 2025-11-25",
  );
  const cwdWorkspaceId = String(cwdInit.headers["x-zc-workspace-id"] || "");
  assert.match(cwdWorkspaceId, /^[0-9a-f]{12}$/, "cwd workspace id is 12 hex");
  const cwdWorkingDir =
    cwdInit.json &&
    cwdInit.json.result &&
    cwdInit.json.result.serverInfo &&
    cwdInit.json.result.serverInfo.working_dir;
  assert.strictEqual(cwdWorkingDir, ROOT, "cwd working_dir is the checkout root");

  // 2. X-MCP-Client-Dir is the explicit client project.
  const headerInit = await request(port, initBody("zc-workspace-header", 2), {
    "x-mcp-client-dir": ROOT,
  });
  assert.strictEqual(headerInit.status, 200, "header initialize HTTP status");
  const headerWorkingDir =
    headerInit.json &&
    headerInit.json.result &&
    headerInit.json.result.serverInfo &&
    headerInit.json.result.serverInfo.working_dir;
  assert.strictEqual(headerWorkingDir, ROOT, "header working_dir is the client dir");
  assert.strictEqual(
    headerInit.json.result.serverInfo.roots_detected,
    true,
    "header counts as a detected root",
  );

  // 3. The generated JetBrains AI Assistant config.
  const jbPath = path.join(ROOT, ".missionbarisal", "jetbrains-ai.json");
  assert.ok(fs.existsSync(jbPath), "jetbrains-ai.json exists");
  const jb = JSON.parse(fs.readFileSync(jbPath, "utf8"));
  const server = jb.mcpServers && jb.mcpServers["mission-barisal"];
  assert.ok(server, "jetbrains-ai.json has the mission-barisal server");
  assert.ok(
    typeof server.url === "string" && server.url.endsWith("/mcp"),
    "server url ends with /mcp",
  );
  assert.strictEqual(
    server.headers && server.headers["X-MCP-Client-Dir"],
    ROOT,
    "X-MCP-Client-Dir header is the project root",
  );
  assert.ok(
    typeof server.timeout === "number" && server.timeout > 0,
    "server timeout is set",
  );

  console.log(
    "MCP_WORKSPACE_CWD_OK workspace=" +
      cwdWorkspaceId +
      " working_dir=" +
      cwdWorkingDir,
  );
})().catch((err) => {
  console.error(
    "MCP_WORKSPACE_CWD_FAIL " + (err && err.message ? err.message : String(err)),
  );
  process.exit(1);
});
