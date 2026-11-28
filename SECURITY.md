# Security

## Model

The plugin holds API keys, so the whole design is about who can reach them.

- **Secrets live in the harness credential store** (`$DSH_HOME/.credentials.yaml`),
  addressed by ref name (`DEEPSEEK_API_KEY`, `VOLC_SECRET_KEY`, …). The plugin
  never writes a key anywhere else, and `platforms.json` only stores the ref
  name, never the value.
- **The browser never receives a secret.** `/state` reports
  `{ ref, configured: true|false }` per platform. There is no read-back route.
- **Extraction happens in the host process.** The browser posts a URL, an auth
  mode and a JSON path; the host resolves the credential, performs the request
  and returns one number.
- **`/secret` writes only refs a saved platform already references.** It is not
  a general writer into the credential store.
- **Route access requires a same-origin browser context**: the `Host` header
  must be loopback (or the listener's own bind address), `Sec-Fetch-Site` must
  not be `cross-site`, and a supplied `Origin` must match `Host`. A random web
  page cannot read balances or set credentials.
- **Upstream URLs are fenced**: cloud metadata endpoints are refused
  (`169.254.169.254`, `metadata.google.internal`, `100.100.100.200`,
  `fd00:ec2::254`, any `169.254.0.0/16`), and plaintext `http://` is limited to
  loopback and RFC1918 hosts so a key cannot travel in clear to the internet.
- **Reads are bounded**: 12 s timeout per upstream call, 256 KiB body cap
  enforced while streaming, 64 KiB request body cap, 30 probe calls/minute.

## Non-goals

A local process running as the same user can read `.credentials.yaml` directly.
That is the harness credential store's own boundary, not this plugin's, and no
route-level fence changes it.

The URL fence checks the literal hostname at save time. A public hostname that
later resolves to a private or metadata address (DNS rebinding) is not caught,
because the host does not resolve names itself before the request.

## Reporting

Open a [private security advisory](https://github.com/YG/dsh-balance-hub/security/advisories/new)
with the affected version, a reproduction, and what an attacker gains. If the
advisory flow is unavailable, open an issue that says only "security report,
details on request" and the maintainer will move it to a private channel.

Please do not attach real API keys to a report; a redacted request and a
description of the response shape are enough.
