#!/usr/bin/env node
// ─── install-mcp.js — put the MCP client config where each editor looks ──────
//
// client.js knows WHAT to write; this knows WHERE. The question "where is the
// client installed — in the editor, or on the operating system?" has a precise
// answer, and it is the second one: the config file is written into the user's
// home directory, so the tools are callable from every folder on that machine.
//
//   node install-mcp.js                    # detect editors, install all found
//   node install-mcp.js --list             # show the destination table
//   node install-mcp.js --client vscode    # one editor (repeatable)
//   node install-mcp.js --all              # install paths even if not detected
//   node install-mcp.js --print vscode     # dump the JSON, change nothing
//   node install-mcp.js --uninstall        # remove only our server entry
//
// Nothing else in a config file is ever touched: the server is merged into
// whatever is already there, after a timestamped .bak copy.
const fs = require("fs");
const os = require("os");
const path = require("path");

// client.js reads MCP_PROXY_URL at require time, so the .env has to be in
// process.env before it is loaded — otherwise the installer writes the
// built-in default instead of the edge this deployment actually serves.
try {
  require("./lib/env.js").loadProcessEnv ? require("./lib/env.js").loadProcessEnv() : null;
} catch (_) {}
if (!process.env.MCP_PROXY_URL) {
  try {
    const raw = fs.readFileSync(path.join(__dirname, ".env"), "utf8");
    for (const line of raw.split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch (_) {}
}

const client = require("./client.js");

const HOME = os.homedir();
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const APPDATA = process.env.APPDATA || path.join(HOME, "AppData", "Roaming");

function joinHome(...parts) {
  return path.join(HOME, ...parts);
}

// Every destination is user-scoped (~/…). A project-scoped file would only be
// valid in that one checkout, which is exactly what "any folder" must not be.
const TARGETS = {
  vscode: {
    label: "VS Code (user scope)",
    paths: [
      WIN
        ? joinHome("AppData", "Roaming", "Code", "User", "mcp.json")
        : MAC
          ? joinHome("Library", "Application Support", "Code", "User", "mcp.json")
          : joinHome(".config", "Code", "User", "mcp.json"),
    ],
    format: "json",
  },
  copilot: {
    label: "VS Code Copilot (globalStorage)",
    paths: [
      WIN
        ? path.join(APPDATA, "Code", "User", "globalStorage", "mcp.json")
        : MAC
          ? joinHome("Library", "Application Support", "Code", "User", "globalStorage", "mcp.json")
          : joinHome(".config", "Code", "User", "globalStorage", "mcp.json"),
    ],
    format: "json",
  },
  cursor: {
    label: "Cursor",
    paths: [joinHome(".cursor", "mcp.json")],
    format: "json",
  },
  windsurf: {
    label: "Windsurf",
    paths: [joinHome(".codeium", "windsurf", "mcp_config.json")],
    format: "json",
  },
  claude: {
    label: "Claude Desktop",
    paths: [
      WIN
        ? path.join(APPDATA, "Claude", "claude_desktop_config.json")
        : MAC
          ? joinHome("Library", "Application Support", "Claude", "claude_desktop_config.json")
          : joinHome(".config", "Claude", "claude_desktop_config.json"),
    ],
    format: "json",
  },
  zed: {
    label: "Zed (context_servers)",
    paths: [joinHome(".config", "zed", "settings.json")],
    format: "json",
    rootKey: "context_servers",
    serverShape: "zed",
  },
  opencode: {
    label: "OpenCode",
    paths: [joinHome(".config", "opencode", "opencode.jsonc")],
    format: "json",
    rootKey: "mcp.servers",
    serverShape: "opencode",
  },
  continue: {
    label: "Continue",
    paths: [joinHome(".continue", "config.json")],
    format: "json",
    experimental: true,
  },
};

function nestedGet(obj, dotted) {
  return dotted.split(".").reduce((acc, k) => (acc && typeof acc === "object" ? acc[k] : undefined), obj);
}

function nestedSet(obj, dotted, value) {
  const keys = dotted.split(".");
  let cur = obj;
  for (const k of keys.slice(0, -1)) {
    if (!cur[k] || typeof cur[k] !== "object") cur[k] = {};
    cur = cur[k];
  }
  cur[keys[keys.length - 1]] = value;
}

function nestedDelete(obj, dotted) {
  const keys = dotted.split(".");
  let cur = obj;
  for (const k of keys.slice(0, -1)) {
    if (!cur || typeof cur[k] !== "object") return false;
    cur = cur[k];
  }
  const last = keys[keys.length - 1];
  if (cur && last in cur) {
    delete cur[last];
    return true;
  }
  return false;
}

function serverEntry(targetId) {
  const t = TARGETS[targetId];
  const base = client.clients.vscode; // same url/headers shape everywhere
  const def = client.clients[targetId === "copilot" || targetId === "claude" || targetId === "zed" || targetId === "continue" ? "vscode" : targetId] || base;
  const url = client.endpoint(client.PROXY_URL);
  const headers = client.clients[targetId] && client.clients[targetId].headers
    ? client.clients[targetId].headers
    : { "X-MCP-Client-Name": t.label };

  if (t.serverShape === "zed") return { url, headers };
  if (t.serverShape === "opencode") return { type: "remote", url, oauth: false, headers };
  if (targetId === "claude") return { type: "http", url, headers };
  // `dev` stands in for "unspecified" by the MCP spec; VS Code and Copilot
  // both accept plain url+headers.
  return { url, headers };
}

function rootKeyFor(targetId) {
  const t = TARGETS[targetId];
  if (t.rootKey) return t.rootKey;
  return "mcpServers"; // VS Code, Copilot, Cursor, Windsurf, Claude Desktop
}

function readJson(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    if (!text.trim()) return {};
    return JSON.parse(text);
  } catch (e) {
    if (e.code === "ENOENT") return {};
    throw new Error("cannot parse " + file + ": " + e.message);
  }
}

function writeJson(file, data, dryRun) {
  if (dryRun) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    fs.copyFileSync(file, file + ".bak-" + new Date().toISOString().replace(/[:.]/g, "-"));
  }
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

function install(targetId, opts) {
  const t = TARGETS[targetId];
  const file = t.paths[0];
  const data = readJson(file);
  const key = rootKeyFor(targetId);
  const entry = serverEntry(targetId);
  const entryPath = key === "mcp.servers" ? "mcp.servers." + client.SERVER_NAME : key + "." + client.SERVER_NAME;
  nestedSet(data, entryPath, entry);
  if (t.experimental) {
    nestedSet(data, "experimental.modelContextProtocolServers", [
      { transport: { type: "streamable-http", url: client.endpoint(client.PROXY_URL) } },
    ]);
  }
  writeJson(file, data, opts.dryRun);
  return { targetId, file, key: entryPath, entry };
}

function uninstall(targetId, opts) {
  const t = TARGETS[targetId];
  const file = t.paths[0];
  const data = readJson(file);
  const key = rootKeyFor(targetId);
  const entryPath = key === "mcp.servers" ? "mcp.servers." + client.SERVER_NAME : key + "." + client.SERVER_NAME;
  const removed = nestedDelete(data, entryPath);
  if (removed) writeJson(file, data, opts.dryRun);
  return { targetId, file, removed };
}

function detected(targetId) {
  const t = TARGETS[targetId];
  return t.paths.some((p) => fs.existsSync(p) || fs.existsSync(path.dirname(p)));
}

function parseArgs(argv) {
  const out = { clients: [], all: false, list: false, print: "", uninstall: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list") out.list = true;
    else if (a === "--all") out.all = true;
    else if (a === "--uninstall") out.uninstall = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--client") out.clients.push(argv[++i]);
    else if (a === "--print") out.print = argv[++i];
    else if (!a.startsWith("-")) out.clients.push(a);
  }
  return out;
}

function table() {
  const rows = Object.entries(TARGETS).map(([id, t]) => {
    const p = t.paths[0].replace(HOME, "~");
    return "  " + id.padEnd(9) + " " + (detected(id) ? "yes" : " no") + "   " + p;
  });
  console.log("client    found  config file");
  console.log(rows.join("\n"));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("node install-mcp.js [--list] [--all] [--client <id>]... [--print <id>] [--uninstall]");
    table();
    return 0;
  }
  if (args.list) {
    table();
    return 0;
  }
  if (args.print) {
    const id = args.print;
    if (!TARGETS[id]) {
      console.error("unknown client: " + id);
      return 2;
    }
    console.log(JSON.stringify({ [rootKeyFor(id)]: { [client.SERVER_NAME]: serverEntry(id) } }, null, 2));
    return 0;
  }
  let ids = args.clients.filter(Boolean);
  if (!ids.length) ids = Object.keys(TARGETS).filter((id) => detected(id));
  if (!ids.length && !args.all) {
    console.log("no editor detected. Use --all to install every destination, or --client <id>.");
    table();
    return 0;
  }
  if (args.all) ids = Object.keys(TARGETS);
  let failed = 0;
  for (const id of ids) {
    if (!TARGETS[id]) {
      console.error("unknown client: " + id);
      failed++;
      continue;
    }
    try {
      if (args.uninstall) {
        const r = uninstall(id, { dryRun: false });
        console.log((r.removed ? "removed " : "absent  ") + id.padEnd(9) + " " + r.file);
      } else {
        const r = install(id, { dryRun: false });
        console.log("installed " + id.padEnd(9) + " " + r.file + "  (" + r.key + ")");
      }
    } catch (e) {
      console.error("failed    " + id.padEnd(9) + " " + e.message);
      failed++;
    }
  }
  console.log("\n" + (failed ? "done with " + failed + " failure(s)" : "done") +
    " — restart the editor so it reloads its MCP servers.");
  return failed ? 1 : 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { TARGETS, install, uninstall, detected, rootKeyFor, serverEntry };
