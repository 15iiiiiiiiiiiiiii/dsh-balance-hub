# Contributing

Thanks for looking. This plugin is two plain JavaScript files with no build
step, on purpose: `pnpm` blocks `prepare` scripts for git-hosted packages, so a
package that needs compiling cannot be installed with `github:user/repo`. Keep
it that way.

## Layout

| Path | What it is |
| --- | --- |
| `cordis.patch.yml` | One row, inserted into the profile tree: `{ id: balance-hub, name: dsh-balance-hub }` |
| `lib/index.js` | Host half: credential resolution, upstream fetch, `/api/balance-hub/*` routes, `platforms.json` persistence |
| `lib/client.js` | Browser half: one `window.__ModuleLoader__.load({...})` envelope, no bundler, no JSX |
| `test/host.test.js` | `node:test` suite over the pure host helpers exported as `internal` |
| `docs/platforms.md` | Provider recipes (endpoint + path + auth) |

The browser half imports nothing. `h` is the harness's hyperscript, and React
hooks arrive through the module envelope, so `lib/client.js` must stay a single
self-contained file.

## Dev loop

```bash
# once: link the working copy into the web profile
dsh plugin --profile web add link:D:/path/to/dsh-balance-hub
```

- Editing `lib/client.js` → refresh the page.
- Editing `lib/index.js` → restart DSH Desktop (route and host service code
  lives in the host process).
- Editing `platforms.json` by hand is fine; invalid rows are dropped on load,
  not fatal.

## Before a pull request

```bash
npm test        # node --test test/*.test.js
npm run check   # node --check on both files
```

Both must pass on Node 20+. Add a test when you touch path parsing, URL
validation, or the extraction math; those are the parts users cannot debug by
looking at the panel.

## Adding a provider

Do not hard-code a provider in the host. A provider is a row in
`docs/platforms.md` with an endpoint, an auth mode, and a JSON path. If a
provider needs real arithmetic (totals minus usage), use `extract.subtractPath`
before proposing a new field.

If a provider cannot be expressed that way, open an issue with the raw response
body and the number that should be displayed. That is the only input needed to
decide whether an existing knob is enough.

## Style

- Tabs, no semicolons, single quotes — match the surrounding code.
- No new runtime dependencies. The host half uses `node:crypto`,
  `node:fs/promises` and global `fetch` only.
- Comments explain *why* a line exists (usually a trap), never *what* it does.
- Never log or return a credential value. The browser may only learn
  `configured: true | false`.
