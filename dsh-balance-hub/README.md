# dsh-balance-hub

A multi-provider balance panel for [DeepSeek Harness](https://github.com/deepseek-ai). A pill
at the bottom of the sidebar shows what is left on every account you use; click it for the full
panel. Any provider that returns JSON can be added from the UI — URL, auth mode, JSON path — so
you never wait for the plugin author to support it.

```text
● ¥140.91  DeepSeek        ● ¥33.44  火山引擎
```

| Panel | Display settings |
| --- | --- |
| ![Balance panel](docs/panel.png) | ![Display settings](docs/settings.png) |

![status](https://img.shields.io/badge/node-%E2%89%A520-informational)
![license](https://img.shields.io/badge/license-MIT-blue)

## What it does

- **Two presets, built in:** DeepSeek (`/user/balance`) and Volcengine (`QueryBalanceAcct`,
  AK/SK request signing done in the host process).
- **Anything else by configuration:** URL + method + optional headers/body + auth
  (`none` / `bearer` / custom header / query param) + a JSON path.
- **Paths that match real APIs:** `a.b[0].c`, `data["key.with.dots"]`, `a\.b`.
- **Remaining balance from a credit API:** fill in `subtractPath` and the panel shows
  `total − used` (OpenRouter's `total_credits` / `total_usage`, for example).
- **Unit scaling:** an upstream that reports cents gets `scale: 100`; a gateway that reports
  quota units gets `scale: 500000`.
- **Test before saving:** "测试取数" performs a real request with the draft plus the
  credentials you just typed, and shows the raw response. Nothing needs to be saved first.
- **Secrets never reach the browser:** the panel stores a ref name, the host resolves the value
  from the harness credential store, and the UI only ever learns `configured: true|false`.
- **Per-platform refresh** (20 s – 24 h, default 5 min) with a shared read cache.
- **Display settings** in *Settings → 余额面板*: one-line pill or one row per platform,
  primary platform, row limit, ordering, hide unconfigured/failed rows.

## Install

```bash
# from npm (after the package is published)
dsh plugin --profile web add dsh-balance-hub

# or straight from GitHub — no build step, so this works
dsh plugin --profile web add github:YG/dsh-balance-hub
```

Restart DSH Desktop once. `dsh plugin` forwards to `pnpm` inside the profile; the harness then
sees a new dependency that declares `dsh.bundle` and appends it to `dsh.profile.bundles`
automatically. The pill appears at the bottom of the sidebar after a page refresh.

Local development:

```bash
dsh plugin --profile web add link:/absolute/path/to/dsh-balance-hub
```

> The plugin is deliberately build-free: two plain `.js` files, no bundler, no `prepare`
> script. `pnpm` blocks `prepare` for git-hosted packages, so a compiled plugin cannot be
> installed with `github:user/repo`. Keep it that way.

## Use

1. Click the pill → the panel lists every platform with its number, currency and age.
2. **＋ 添加平台** → pick a preset, or fill a custom provider:
   - **名称 / 币种** — display only.
   - **接口 URL / 方法** — `GET`, or `POST` with an optional body.
   - **鉴权** — `none`, `bearer` (`Authorization: Bearer <secret>`), `header` (custom header
     name), `query` (appended to the URL).
   - **凭证名** — the ref in the credential store, e.g. `DEEPSEEK_API_KEY`. Uppercase letters,
     digits and underscores.
   - **余额路径** — JSON path to the number; optional currency path next to it.
   - **扣除字段** — optional; shown as `path − subtractPath`.
   - **换算** — divide by this to normalize units.
   - **刷新间隔** — 20–86400 s.
3. Credential fields appear under the form, one per ref. Paste and save — blank means
   "leave the stored value alone". Saving triggers a refresh immediately.
4. **测试取数** runs a real request before anything is saved.

Provider recipes (DeepSeek, Volcengine, Moonshot, OpenRouter, SiliconFlow, self-hosted
one-api/new-api/LiteLLM): **[docs/platforms.md](docs/platforms.md)**.

## Display settings

*Settings → 余额面板* (or the ⚙ button in the panel):

| Mode | Pill |
| --- | --- |
| Primary platform only | one line: dot + amount + name |
| List several platforms | one row per platform; overflow collapses into `+n` |

Also: primary platform (or "auto" = first platform with a number), rows 1–8, show/hide the
platform name, hide unconfigured or failing platforms, and row order. Preferences live in the
browser (`localStorage`, key `dsh-balance-hub:prefs`), so changing them never restarts the host.

## Where data lives

| Data | Location |
| --- | --- |
| Platform definitions | `$DSH_HOME/balance-hub/platforms.json` (atomic write: temp file + rename) |
| API keys | `$DSH_HOME/.credentials.yaml`, via the harness credential service, addressed by ref |
| Display preferences | browser `localStorage` only — never sent to the host |

## Security

- Every `/api/balance-hub/*` route requires a loopback `Host` (or the listener's bind address),
  a `Sec-Fetch-Site` that is not `cross-site`, and an `Origin` matching the host when present.
  A random page cannot read balances.
- `/secret` only accepts refs a saved platform already references — it is not a general writer
  into the credential store.
- Upstream URLs are fenced: cloud metadata endpoints are refused, and `http://` is limited to
  loopback/RFC1918 hosts so a key cannot travel in clear.
- Response bodies are capped at 256 KiB *while streaming*, requests at 64 KiB, upstream calls
  time out at 12 s, probes are limited to 30/minute.

Details and the threat model: [SECURITY.md](SECURITY.md).

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| Pill missing | Refresh the page. If it stays missing, check `dsh.profile.bundles` contains `dsh-balance-hub` and restart. |
| No "余额面板" section in settings | Refresh the page — a new client bundle does not hot-reload into an open tab. |
| Pill shows only one platform | Settings → 余额面板 → "list several platforms" → save. Preferences are per browser. |
| Row shows 未配置 | That ref has no value in `.credentials.yaml`, or the name is mistyped. |
| `未配置火山引擎 AK/SK，缺少：VOLC_ACCESS_KEY` | Both refs are required; AccessKey ID and Secret AccessKey are two separate entries. |
| Volcengine 401 / 403 | Bad key, or the AK lacks `BillingReadOnlyAccess`. |
| Stuck on `…` | The host has not fetched yet; it retries once after ~1.5 s. Click ↻ to force. |
| `在响应里找不到 <path>` | Wrong JSON path — use 测试取数 and read the raw response. |

## Development

No build, no dependencies. Host code is `lib/index.js`, browser code is `lib/client.js`
(one `window.__ModuleLoader__.load({...})` envelope). `lib/client.js` changes need a page
refresh; `lib/index.js` changes need a DSH Desktop restart.

```bash
npm test      # node --test test/*.test.js  (15 cases over the host helpers)
npm run check # node --check on both files
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the dev loop and what a PR must include.

## License

[MIT](LICENSE) © 2026 YG

[中文说明](README.zh-CN.md)
