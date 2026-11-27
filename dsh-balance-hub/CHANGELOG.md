# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] — 2026-11-27

First public release. The panel itself is unchanged in shape: one sidebar pill,
one overlay panel, one settings section.

### Added

- `extract.subtractPath`: show `total − used` instead of the raw field, so
  credit-limit APIs (OpenRouter `total_credits`/`total_usage`) report a
  remaining balance. The form gained a third column for it.
- "测试取数" now sends the credentials typed into the form, so a provider can be
  probed before anything is saved. Values never leave the host process.
- `/state` reports the plugin version; the panel footer shows it, so a stale
  client bundle is visible on screen instead of guessed.
- JSON paths accept quoted keys with dots (`data["a.b"]`) and backslash escapes
  (`a\.b`), not just `a.b[0].c`.
- `test/host.test.js` with 15 cases over the pure host helpers, plus a CI
  workflow running them on Node 20 / 22 / 24.
- `LICENSE` (MIT), `CONTRIBUTING.md`, `SECURITY.md`, `docs/platforms.md`,
  English `README.md` and Chinese `README.zh-CN.md`.
- Screenshots in `docs/` (panel and display settings), referenced from both
  READMEs.

### Fixed

- One rejected save permanently broke every later save: the serialized write
  queue kept the rejected promise. The queue now survives a failure.
- A blank credential field deleted the stored secret, contradicting the hint
  that says blank means "leave it alone". Blank now means no change; deletion
  needs an explicit `clear: true`.
- `/secret` accepted any ref name, making the route a generic writer into
  `.credentials.yaml`. It now only accepts refs a saved platform references.
- Upstream bodies were read in full and then sliced to 256 KiB. The read now
  stops at the cap, so a hostile or broken endpoint cannot balloon host memory.
- `http://` upstreams are limited to loopback and RFC1918 hosts; public hosts
  must use https, so an API key cannot travel in clear.
- Cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`,
  `100.100.100.200`, `fd00:ec2::254`) are refused at save time.

### Security

- The probe route is rate limited (30 calls/minute per process).
- Route access still requires loopback Host plus a same-origin `Origin` and a
  non-`cross-site` `Sec-Fetch-Site`; a cross-site page cannot read balances.

## [0.1.0] — 2026-11-18

- First working build: DeepSeek preset, Volcengine AK/SK signing, generic
  HTTP provider (URL + method + headers + body + auth), JSON path extraction,
  per-platform refresh, sidebar pill, overlay panel, settings section.
