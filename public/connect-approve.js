// ─── /connect/approve/:id — the browser half of the device handshake ─────────
// An MCP client that arrives with no browser session is parked. Its response
// carries a link to this page. The page asks for the API key exactly the way
// an editor asks for a sign-in, then hands the live browser session to that
// one client. Nothing is stored in the browser beyond the session cookie it
// already had, which is why "clear the cache / log out" really does end it.
const PAGE = "approve";

function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function shell(title, body) {
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root{--bg:#0d1117;--panel:#161b22;--line:#262d36;--fg:#e6edf3;--dim:#8b949e;
        --accent:#3fb950;--warn:#d29922;--bad:#f85149;--blue:#4493f8}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;background:var(--bg);color:var(--fg);
       font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
       display:flex;align-items:center;justify-content:center;padding:24px}
  .card{width:100%;max-width:560px;background:var(--panel);border:1px solid var(--line);
        border-radius:14px;padding:26px 26px 20px}
  .brand{display:flex;align-items:center;gap:10px;margin-bottom:18px}
  .dot{width:10px;height:10px;border-radius:50%;background:var(--accent);
       box-shadow:0 0 0 4px rgba(63,185,80,.18)}
  h1{font-size:19px;margin:0;font-weight:600}
  .sub{color:var(--dim);font-size:13px;margin:0 0 20px}
  .row{border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin:0 0 12px;
       display:flex;justify-content:space-between;gap:12px;font-size:13px}
  .row b{font-weight:600}
  .row span{color:var(--dim);text-align:right;word-break:break-all}
  label{display:block;font-size:13px;color:var(--dim);margin:16px 0 6px}
  input{width:100%;padding:11px 12px;border-radius:8px;border:1px solid var(--line);
        background:#0d1117;color:var(--fg);font:14px/1.4 ui-monospace,SFMono-Regular,monospace}
  input:focus{outline:2px solid var(--blue);outline-offset:1px}
  button{margin-top:16px;width:100%;padding:11px 14px;border:0;border-radius:8px;
         background:var(--accent);color:#04130a;font-weight:600;font-size:14px;cursor:pointer}
  button:disabled{opacity:.55;cursor:progress}
  button.ghost{background:transparent;border:1px solid var(--line);color:var(--fg);margin-top:8px}
  .msg{margin-top:14px;font-size:13px;min-height:18px}
  .msg.ok{color:var(--accent)} .msg.bad{color:var(--bad)} .msg.warn{color:var(--warn)}
  code{background:#0d1117;border:1px solid var(--line);border-radius:6px;padding:2px 6px;
       font:12px/1.4 ui-monospace,monospace}
  .foot{margin-top:18px;color:var(--dim);font-size:12px;text-align:center}
  details{margin-top:12px;font-size:13px;color:var(--dim)}
  summary{cursor:pointer}
</style></head>
<body><main class="card">
  <div class="brand"><span class="dot"></span><h1>Connect an MCP client</h1></div>
  ${body}
  <div class="foot">ZombieCoder · Mission Barisal · device handshake</div>
</main></body></html>`;
}

function renderApprovePage(info) {
  const i = info || {};
  const state = String(i.state || "pending");
  const details =
    `<div class="row"><b>Client</b><span>${esc(i.client_hint || "unknown")}</span></div>` +
    `<div class="row"><b>Origin</b><span>${esc(i.declared_origin || "not declared")}</span></div>` +
    `<div class="row"><b>Transport</b><span>${esc(i.transport || "http")}</span></div>` +
    `<div class="row"><b>Tool count</b><span>${esc(i.tools_count || 0)}</span></div>` +
    (i.workspace_dir
      ? `<div class="row"><b>Working dir</b><span>${esc(i.workspace_dir)}</span></div>`
      : "");

  if (state === "approved") {
    return shell("Client connected", `
      <p class="sub">This client is now bound to your session.</p>
      ${details}
      <div class="msg ok">Handled. The client's next request will be served as
        <b>${esc(i.user_name || "you")}</b>.</div>
      <button class="ghost" onclick="window.close()">Close this tab</button>
      <div class="foot"><code>${esc(i.device_key_prefix || "")}…</code> issued</div>`);
  }

  const dead = state !== "pending";
  const reason =
    state === "expired"
      ? "This link expired. Reconnect the client to get a fresh one."
      : state === "revoked"
        ? "This link was revoked."
        : "";

  return shell("Approve MCP client", `
    <p class="sub">A program on this machine asked to use your account.
      Confirm it is the editor or agent you just opened, then sign in.</p>
    ${details}
    <div id="whoami" class="msg ${i.session_user ? "ok" : "warn"}">${
      i.session_user
        ? "Signed in as <b>" + esc(i.session_user) + "</b>"
        : "Not signed in — enter your API key below."
    }</div>
    ${dead ? `<div class="msg bad">${esc(reason)}</div>` : ""}
    <form id="f" ${dead ? "hidden" : ""} autocomplete="off">
      <label for="key">API key</label>
      <input id="key" name="api_key" type="password" spellcheck="false"
             placeholder="mb_…" autocomplete="off">
      <button id="go" type="submit">Connect this client</button>
      <button id="skip" class="ghost" type="button">I'm already signed in — use my session</button>
      <div id="out" class="msg"></div>
    </form>
    <script>
    (function () {
      var linkId = ${JSON.stringify(String((i && i.link_id) || ""))};
      var out = document.getElementById("out");
      var go = document.getElementById("go");
      var key = document.getElementById("key");
      function say(kind, text) { out.className = "msg " + kind; out.innerHTML = text; }
      function approve(extra) {
        go.disabled = true;
        say("warn", "Connecting…");
        fetch("/api/connect/approve", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(Object.assign({ link_id: linkId }, extra || {})),
        })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
        .then(function (res) {
          if (!res.ok) { say("bad", res.j.error || "approval failed"); go.disabled = false; return; }
          // The key is shown once, in this tab, for copy/paste into the client.
          say("ok", "Approved. Device key (copy it into the client now):<br>" +
            "<code style='margin-top:6px;display:inline-block'>" + res.j.device_key + "</code>" +
            "<br><span style='color:var(--dim)'>Verified as " + (res.j.user && res.j.user.name || "user") + ".</span>");
          go.disabled = true;
        })
        .catch(function (e) { say("bad", String(e)); go.disabled = false; });
      }
      document.getElementById("f").addEventListener("submit", function (ev) {
        ev.preventDefault();
        var v = key.value.trim();
        if (!v) { say("bad", "Enter the API key or use the button below."); return; }
        approve({ api_key: v });
      });
      var skip = document.getElementById("skip");
      if (skip) skip.addEventListener("click", function () { approve({}); });
    })();
    </script>
    <details><summary>Where do I find the key?</summary>
      <p>Admin panel → Users → your row → <b>API key</b>. A key is minted per
      user and works on every desktop (any OS, any folder).</p>
    </details>`);
}

module.exports = { PAGE, renderApprovePage, esc, shell };
