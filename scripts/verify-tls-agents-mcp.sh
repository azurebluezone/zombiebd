#!/usr/bin/env bash
# Live verification for the edge and the gateway, all by real commands:
#   1. TLS handshake on 127.0.0.1:443 against Caddy's system root CA
#   2. one HTTP request to every agent (POST /v1/chat/completions)
#   3. one MCP tool executed through POST /mcp
#   4. the provider key that failed with "invalid API key" answers live
#   5. the installed Caddyfile is byte-identical and reloads
# One token per line; TLS_AGENTS_MCP_OK appears only when every step passed.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

CA="/usr/local/share/ca-certificates/caddy-local-root.crt"
API="http://127.0.0.1:5050"
EDGE="https://127.0.0.1"
TMP="$(mktemp -d /tmp/opencode/tlsverify.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

fail=0
ok()  { echo "$1"; }
bad() { echo "$1"; fail=1; }

env_key() {
  node -e 'const fs=require("fs");const k=process.argv[1];for(const l of fs.readFileSync(".env","utf8").split(/\r?\n/)){const m=l.match(/^([A-Z0-9_]+)=(.*)$/);if(m&&m[1]===k){process.stdout.write(m[2].trim());break}}' "$1"
}

# 1. TLS handshake, real certificate verification (not curl -k).
tls_out="$(openssl s_client -connect 127.0.0.1:443 -servername 127.0.0.1 -CAfile "$CA" -verify_return_error -brief </dev/null 2>&1)"
tls_rc=$?
if [ "$tls_rc" -eq 0 ] && printf '%s' "$tls_out" | grep -q 'Verification: OK'; then
  ok "TLS_HANDSHAKE_OK"
  printf '%s\n' "$tls_out" | awk -F': ' '/Protocol version/{print "TLS_DETAIL proto="$2; exit}'
  printf '%s\n' "$tls_out" | awk -F': ' '/Ciphersuite/{print "TLS_DETAIL cipher="$2; exit}'
  ok "TLS_CERT_VERIFY_OK"
else
  bad "TLS_HANDSHAKE_FAIL rc=$tls_rc"
fi

# 2. Caddyfile identity and reload (the old sudo cp / systemctl reload claim).
cmp -s data/edge/Caddyfile /etc/caddy/Caddyfile \
  && ok "SYSTEM_CADDYFILE_EQUALS_CANONICAL" || bad "SYSTEM_CADDYFILE_DIFFERS"
caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
  && ok "CADDY_RELOAD_OK" || bad "CADDY_RELOAD_FAIL"
bash -n scripts/verify-tls-agents-mcp.sh \
  && ok "SCRIPT_FIX_OK" || bad "SCRIPT_SYNTAX_FAIL"

# 3. Provider key: the sandbase call that failed with invalid API key.
sb_key="$(env_key CUSTOM_PROVIDER_2_KEY)"
if [ -n "$sb_key" ]; then
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 https://api.sandbase.ai/v1/models -H "Authorization: Bearer $sb_key")"
  if [ "$code" = "200" ]; then ok "PROVIDER_KEY_OK"; else bad "PROVIDER_KEY_FAIL http=$code"; fi
else
  bad "PROVIDER_KEY_MISSING"
fi

# 4. Reset the gateway, then prove the edge answers over verified TLS.
systemctl --user restart zombiecoder-gateway.service >/dev/null 2>&1 \
  || bad "GATEWAY_RESTART_FAIL"
i=0
while [ "$i" -lt 45 ]; do
  if curl -s --max-time 2 "$API/health" | grep -q '"healthy":true'; then break; fi
  i=$((i + 1)); sleep 1
done
curl -s --cacert "$CA" --max-time 10 "$EDGE/health" | grep -q '"healthy":true' \
  && ok "HEALTH_AFTER_RESET_OK" || bad "HEALTH_FAIL"

# 5. Ask every agent and require a real reply.
ids="$(curl -s --max-time 10 "$API/api/agents" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write((j.agents||[]).map(a=>a.id).join(" "))}catch(e){}})')"
asked=0
for id in $ids; do
  asked=$((asked + 1))
  (
    curl -s --max-time 70 -o "$TMP/$id.json" -w '%{http_code}' \
      -X POST "$API/v1/chat/completions" \
      -H 'Content-Type: application/json' \
      -d "{\"model\":\"agent/$id\",\"messages\":[{\"role\":\"user\",\"content\":\"Reply with exactly: READY\"}],\"stream\":false,\"max_tokens\":16}" \
      > "$TMP/$id.code" 2>/dev/null
  ) &
done
wait
replied=0
for id in $ids; do
  if [ "$(cat "$TMP/$id.code" 2>/dev/null)" = "200" ] && \
     node -e 'const fs=require("fs");try{const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const c=j.choices&&j.choices[0]&&j.choices[0].message&&j.choices[0].message.content;process.exit(c&&String(c).trim()?0:1)}catch(e){process.exit(1)}' "$TMP/$id.json"; then
    replied=$((replied + 1))
    ok "AGENT_REPLY id=$id"
  else
    bad "AGENT_FAIL id=$id code=$(cat "$TMP/$id.code" 2>/dev/null)"
  fi
done
[ "$asked" = "9" ] && ok "AGENTS_ASKED=$asked" || bad "AGENTS_ASKED=$asked"
if [ "$asked" = "9" ] && [ "$replied" = "9" ]; then
  ok "AGENT_REPLIES=$replied/$asked"
else
  bad "AGENT_REPLIES=$replied/$asked"
fi

# 6. Execute one MCP tool. Native clients send no Origin header; the bearer
#    token is the project ADMIN_API_KEY, never printed.
admin="$(env_key ADMIN_API_KEY)"
tools_json="$(curl -s --max-time 15 -X POST "$API/mcp" \
  -H 'Content-Type: application/json' -H 'Accept: application/json' \
  -H 'X-Agent-Id: verify-tls-agents' -H 'X-MCP-Client-Name: verify-tls-agents' \
  -d '{"jsonrpc":"2.0","id":"verify-list","method":"tools/list","params":{}}')"
tools_count="$(printf '%s' "$tools_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(((j.result&&j.result.tools)||[]).length))}catch(e){process.stdout.write("0")}})')"
if [ "${tools_count:-0}" -ge 100 ]; then ok "MCP_TOOLS_LISTED=$tools_count"; else bad "MCP_TOOLS_FAIL count=$tools_count"; fi

call_json="$(curl -s --max-time 20 -X POST "$API/mcp" \
  -H 'Content-Type: application/json' -H 'Accept: application/json' \
  -H "Authorization: Bearer $admin" \
  -H 'X-Agent-Id: verify-tls-agents' -H 'X-MCP-Client-Name: verify-tls-agents' \
  -d '{"jsonrpc":"2.0","id":"verify-call","method":"tools/call","params":{"name":"get_working_dir","arguments":{}}}')"
if printf '%s' "$call_json" | grep -q '"result"' && ! printf '%s' "$call_json" | grep -q '"error"'; then
  ok "MCP_TOOL_OK name=get_working_dir"
else
  bad "MCP_TOOL_FAIL $(printf '%s' "$call_json" | head -c 160)"
fi

[ "$fail" -eq 0 ] && echo "TLS_AGENTS_MCP_OK"
exit "$fail"
