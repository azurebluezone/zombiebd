# ZombieBD local TLS — Caddy-issued certificate + full verification

Date: 2026-12-10
Project: `/home/sahon/zombiebd` (`zombiecoder` 3.2.1)
Server: Caddy v2.11.9 (`/usr/bin/caddy`)
Scope: local loopback edge on `127.0.0.1:8444`, served as `https://localhost:8444/`

## ফলাফল এক নজরে

| আইটেম | মান |
| --- | --- |
| `server.crt` | 1340 bytes, leaf `CN` খালি, issuer `Caddy Local Authority - ECC Intermediate` |
| `server.key` | ECDSA P-256, mode `600` |
| SAN | `DNS:localhost` (critical) |
| বৈধতা | notBefore `Dec 9 18:24:01 2026 GMT`, notAfter `Dec 16 18:24:01 2026 GMT` |
| Chain | leaf → Caddy intermediate → Caddy 2026 ECC Root (root ২০৩৬ পর্যন্ত) |
| লাইভ হ্যান্ডশেক | `Verify return code: 0 (ok)`, `TLSv1.3`, cipher `TLS_AES_128_GCM_SHA256` |
| HTTPS | `curl --cacert local-root-ca.crt https://localhost:8444/` → `200` |
| Negative test | CA ছাড়া ক্লায়েন্ট → `curl exit 60` (সার্টিফিকেট প্রত্যাখ্যান) |

## ধাপে ধাপে (ধাপ এক থেকে)

### ধাপ ১ — Caddy আছে কি না
```bash
caddy version          # v2.11.9
```

### ধাপ ২ — কনফিগ
`tls/caddy.json` — project-local file storage, `admin` বন্ধ, শুধু `127.0.0.1:8444`, host `localhost`, internal issuer।
কেন JSON: internal issuer-এর `lifetime` ফিল্ড Caddyfile সিনট্যাক্সে নেই; JSON-এ `"lifetime": "8760h"` দেওয়া যায়।
```bash
caddy validate --config tls/caddy.json
```

### ধাপ ৩ — ইস্যু ও এক্সপোর্ট
```bash
scripts/tls-local.sh provision
```
এই ধাপ Caddy চালায়, `tls/caddy-data/`-এ (project-local storage) local CA + leaf তৈরি করে, তারপর:
- `server.crt` — leaf
- `server.key` — private key, `chmod 600`
- `server-chain.crt` — leaf + intermediate
- `local-root-ca.crt` — root + intermediate verification bundle
- শেষে Caddy বন্ধ করে

### ধাপ ৪ — সার্ভার চালু
```bash
scripts/tls-local.sh up      # 127.0.0.1:8444
```

### ধাপ ৫ — পূর্ণ ভেরিফিকেশন
```bash
scripts/tls-local.sh verify
# অথবা: bash tests/tls-local-verify.sh
```
আউটপুট (আজকের বাস্তব):
```
PASS server.crt exists (1340 bytes)
PASS server.key exists
PASS local-root-ca.crt exists
PASS chain verifies: server.crt: OK
PASS explicit chain file verifies
PASS issuer is Caddy: CN = Caddy Local Authority - ECC Intermediate
PASS SAN covers localhost (DNS:localhost)
PASS server.key matches server.crt
PASS server.key mode 600
PASS certificate not expired
PASS live handshake verified (Verify return code: 0)
PASS negotiated Protocol:TLSv1.3
PASS HTTPS verified: 200
PASS negative: client without the local CA rejected (curl exit 60)
checks_failed=0
TLS_LOCAL_VERIFY_PASS
```

### ধাপ ৬ — Negative proof আলাদা করে
```bash
bash tests/tls-local-verify.sh --negative   # exit 0 = সঠিকভাবে প্রত্যাখ্যান
```

### ধাপ ৭ — বন্ধ
```bash
scripts/tls-local.sh down
```

### ধাপ ৮ — পুনর্নবীকরণ
```bash
scripts/tls-local.sh provision   # নতুন leaf, একই CA
```
কারণ leaf/intermediate-এর আয়ু সংক্ষিপ্ত (নিচে দেখো), তাই মেয়াদ শেষে এই কমান্ডই চালাতে হবে।

## যাচাই ম্যাট্রিক্স

| চেক | কমান্ড | ফল |
| --- | --- | --- |
| চেইন | `openssl verify -CAfile local-root-ca.crt server.crt` | `server.crt: OK` |
| ইস্যুয়ার | `openssl x509 -in server.crt -noout -issuer` | `Caddy Local Authority - ECC Intermediate` |
| SAN | `openssl x509 -in server.crt -noout -ext subjectAltName` | `DNS:localhost` |
| কী মিল | `openssl x509 ... -pubkey \| sha256` vs `openssl pkey ... -pubout \| sha256` | সমান |
| পারমিশন | `stat -c %a server.key` | `600` |
| মেয়াদ | `openssl x509 -checkend 0` | exit 0 |
| লাইভ TLS | `openssl s_client -CAfile local-root-ca.crt -verify_return_error` | `Verify return code: 0 (ok)`, TLSv1.3 |
| HTTPS | `curl --cacert local-root-ca.crt https://localhost:8444/` | `200` |
| নেতিবাচক | `curl` (CA ছাড়া) | `exit 60` |

## সীমা ও সৎ নোট

- **SAN শুধু `DNS:localhost`**, IP SAN নেই। তাই `https://127.0.0.1:8444/` hostname verification-এ ব্যর্থ হবে; `localhost` নামেই ব্যবহার করতে হবে।
- **Leaf/ইন্টারমিডিয়েট আয়ু সাত দিন** (Caddy intermediate rotates)। `lifetime 8760h` দিলেও Caddy লগে বলেছে `cert lifetime would exceed issuer NotAfter, clamping lifetime` — অর্থাৎ ইন্টারমিডিয়েটের NotAfter-এই সীমা। তাই মেয়াদ শেষে `scripts/tls-local.sh provision` চালাতে হবে।
- **সিস্টেম/ব্রাউজার ট্রাস্ট এখনো ইনস্টল হয়নি।** Caddy নিজেই root ইনস্টল করার চেষ্টা করেছিল (`installing root certificate (you might be prompted for password)`) কিন্তু `failed to execute sudo: exit status 1`। তাই ক্লায়েন্টকে `--cacert local-root-ca.crt` দিতে হবে; ব্রাউজারে সবুজ তালা চাইলে `caddy trust` (sudo) বা `local-root-ca.crt` সিস্টেম ট্রাস্টে যোগ করতে হবে — সেটা আলাদা, এখনো করা হয়নি।
- **"100% verification" বলতে এখানে বোঝানো হয়েছে:** chain, SAN/hostname, key match, key permission, expiry, live handshake with verification enforced, TLS 1.3, HTTPS 200, এবং negative rejection — এই নয়টি দিক একসাথে পাস। পাবলিক ACME/ব্রাউজার-ট্রাস্টেড সার্টিফিকেট নয়।
- আগের রিপোর্টের সৎ অবস্থা অপরিবর্তিত: usage bump-এর শূন্য-WARN full run, ৫০ চক্র connect/terminate, watermark negative clamp, unknown-model runtime, empty-DB boot, client tool-list cache, ৩০ মিনিট idle decay — সব NOT_TESTED/UNVERIFIED। আর স্পেকের ৩–৪ টুলের বদলে কোডে ২৪-ceiling — দ্বন্দ্ব দুই দিকের প্রমাণসহ সিদ্ধান্ত হিসেবে লেখা, জয়ের গল্প বানাইনি।

## ফাইল তালিকা

| পাথ | কাজ |
| --- | --- |
| `server.crt` | Caddy-issued leaf certificate |
| `server.key` | matching private key, mode 600 |
| `server-chain.crt` | leaf + intermediate |
| `local-root-ca.crt` | root + intermediate verification bundle |
| `tls/caddy.json` | project-local Caddy config (validated) |
| `tls/caddy-data/` | project-local Caddy storage + local CA (gitignored) |
| `scripts/tls-local.sh` | provision/up/down/status/verify |
| `tests/tls-local-verify.sh` | full verification + `--negative` mode |
| `.gitignore` | key, cert, CA state ignored |
