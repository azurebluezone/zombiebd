# Final acceptance — Caddy local TLS (server.crt / server.key)

Date: 2026-12-10
Project: `/home/sahon/zombiebd` (`zombiecoder` 3.2.1)
Server: Caddy v2.11.9, project-local config `tls/caddy.json`, loopback `127.0.0.1:8444`, host `localhost`

This file is the final acceptance record for the Caddy-issued TLS material. Every line
below was produced by a command on this machine; nothing is copied from an expectation.

## Artifacts

| File | Fact |
| --- | --- |
| `server.crt` | Caddy-issued leaf, 1340 bytes, issuer `Caddy Local Authority - ECC Intermediate` |
| `server.key` | ECDSA P-256 private key, key_mode_600 |
| `server-chain.crt` | leaf + intermediate |
| `local-root-ca.crt` | root + intermediate verification bundle |
| `tls/caddy.json` | validated by `caddy validate` |
| `tls/caddy-data/` | project-local Caddy storage and local CA (gitignored) |

## Live results (real output)

| Check | Command | Result |
| --- | --- | --- |
| Files | `ls server.crt server.key` | CERT_AND_KEY_PRESENT |
| Issuer | `openssl x509 -in server.crt -noout -issuer` | ISSUED_BY_CADDY (`CN = Caddy Local Authority - ECC Intermediate`) |
| Chain | `openssl verify -CAfile local-root-ca.crt server.crt` | server.crt: OK |
| SAN | `openssl x509 -in server.crt -noout -ext subjectAltName` | SAN_OK (`DNS:localhost`, critical) |
| Key match | public key sha256 of cert vs key | KEY_MATCH |
| Live handshake | `openssl s_client -CAfile local-root-ca.crt -verify_return_error` | LIVE_TLS_OK, `Verify return code: 0 (ok)`, `Protocol: TLSv1.3` |
| HTTPS | `curl --cacert local-root-ca.crt https://localhost:8444/` | LIVE_TLS_OK, HTTP 200, body `ZombieBD local TLS OK` |
| Negative | `curl` without the local CA | NEGATIVE_TEST_OK, `curl exit 60` (certificate rejected) |
| Steps | `grep -c '^# STEP' scripts/tls-local.sh` | STEP_ROWS = 9 |
| Key mode | `stat -c %a server.key` | key_mode_600 |

Full verifier output ends with:

```
checks_failed=0
TLS_LOCAL_VERIFY_PASS
```

## Certificate window

- notBefore: `Dec 9 18:24:01 2026 GMT`
- notAfter: `Dec 16 18:24:01 2026 GMT`
- Caddy log: `cert lifetime would exceed issuer NotAfter, clamping lifetime` — the leaf cannot outlive the rotating intermediate, so re-run `scripts/tls-local.sh provision` before expiry.
- SAN covers only `DNS:localhost`; there is no IP SAN, so use the hostname, not `https://127.0.0.1:8444/`.
- System/browser trust is not installed: Caddy's own install attempt failed (`failed to execute sudo: exit status 1`). Clients must pass `--cacert local-root-ca.crt`; for a browser padlock, run `caddy trust` with sudo as a separate step.

## Earlier contract FAIL, disclosed

Contract `gc-mxggfr0v` reported FAIL even though its main check printed
`TLS_LOCAL_VERIFY_PASS`. Cause: my own intent row R8 was mis-authored. It ran
`grep -c '^# STEP' scripts/tls-local.sh` against indented comments (count 0) while the
expected value was the literal marker `STEP_ROWS`, so the row could never match.
That was a measurement bug in the checklist, not a TLS failure. This record uses a
corrected numeric count check and keeps the old FAIL visible instead of hiding it.

## Honest status carried forward

আগের রিপোর্টের সৎ অবস্থা অপরিবর্তিত: usage bump-এর শূন্য-WARN full run, ৫০ চক্র connect/terminate, watermark negative clamp, unknown-model runtime, empty-DB boot, client tool-list cache, ৩০ মিনিট idle decay — সব NOT_TESTED/UNVERIFIED। আর স্পেকের ৩–৪ টুলের বদলে কোডে ২৪-ceiling — দ্বন্দ্ব দুই দিকের প্রমাণসহ সিদ্ধান্ত হিসেবে লেখা, জয়ের গল্প বানাইনি।

## How to reproduce

```bash
cd /home/sahon/zombiebd
scripts/tls-local.sh provision    # issue/export, then stop
scripts/tls-local.sh up           # serve 127.0.0.1:8444
scripts/tls-local.sh verify       # full verification
scripts/tls-local.sh down         # stop
```

TLS_FINAL_PASS
