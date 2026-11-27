/**
 * dsh-balance-hub — the browser half.
 *
 * Two seats: a pill in `sidebar.footer.action` (always visible, shows the
 * primary balance) and the panel itself in `shell.overlay` (a fixed popover
 * anchored to that pill). Everything is fetched from the plugin's own
 * same-origin route; no credential ever reaches this file.
 *
 * The bundle is the module-system envelope itself: the host serves these exact
 * bytes, `react` comes from the shell's module table, and nothing here needs a
 * build step.
 */
window.__ModuleLoader__.load({
	id: 'dsh-balance-hub',
	factory(require) {
		var module = { exports: {} }

		const react = require('react')
		const h = react.createElement
		const { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } = react

		const ENDPOINT = '/api/balance-hub'
		const POLL_MS = 60 * 1000
		const STYLE_ID = 'dsh-balance-hub-style'
		const SETTINGS_ID = 'balance-hub'
		const PREFS_KEY = 'dsh-balance-hub:prefs'

		/** How the pill is laid out before the user chooses anything. */
		const DEFAULT_PREFS = {
			mode: 'primary',
			primaryId: '',
			maxRows: 3,
			hideUnconfigured: false,
			showLabel: true,
			order: []
		}

		// ---------------------------------------------------------------- store

		const empty = { status: 'idle', data: null, error: null, open: false, anchor: null, form: null, probe: null, busy: null, prefs: null }
		const store = {
			state: { ...empty, prefs: readPrefs() },
			listeners: new Set(),
			set(patch) {
				store.state = { ...store.state, ...patch }
				for (const listener of [...store.listeners]) listener()
			},
			subscribe(listener) {
				store.listeners.add(listener)
				return () => {
					store.listeners.delete(listener)
				}
			},
			snapshot() {
				return store.state
			}
		}

		function useStore() {
			return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot)
		}

		// ------------------------------------------------------------------ api

		async function api(path, body) {
			const init =
				body === undefined
					? { cache: 'no-store' }
					: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
			const response = await fetch(ENDPOINT + path, init)
			const payload = await response.json().catch(() => ({}))
			if (!response.ok) throw new Error(payload.error ?? `HTTP ${String(response.status)}`)
			return payload
		}

		let inFlight = false
		let retryTimer

		async function load() {
			if (inFlight) return
			inFlight = true
			try {
				const data = await api('/state')
				store.set({ status: 'ready', data, error: null })
				// The first snapshot races the background fetch: keep asking
				// until every row has settled, then fall back to the poll.
				if ((data.rows ?? []).some((row) => row.pending)) {
					clearTimeout(retryTimer)
					retryTimer = setTimeout(() => {
						retryTimer = undefined
						void load()
					}, 1500)
				}
			} catch (error) {
				store.set({ status: 'error', error: error instanceof Error ? error.message : String(error) })
			} finally {
				inFlight = false
			}
		}

		async function mutate(path, body) {
			store.set({ busy: body?.id ?? body?.platform?.id ?? 'saving' })
			try {
				const data = await api(path, body)
				store.set({ status: 'ready', data, error: null, busy: null })
				return { ok: true }
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error)
				store.set({ error: message, busy: null })
				return { ok: false, error: message }
			}
		}

		// ---------------------------------------------------------- formatting

		const CURRENCY_SYMBOL = { CNY: '¥', RMB: '¥', USD: '$', EUR: '€', GBP: '£', JPY: '¥', HKD: 'HK$' }

		function formatMoney(value, currency) {
			if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
			const symbol = CURRENCY_SYMBOL[String(currency ?? 'CNY').toUpperCase()]
			const digits = Math.abs(value) >= 1000 ? 2 : Math.abs(value) >= 1 ? 2 : 3
			const text = value.toFixed(digits).replace(/\.?0+$/, (match) => (match.includes('.') ? '' : match))
			return symbol === undefined ? `${text} ${String(currency ?? '')}`.trim() : `${symbol}${text}`
		}

		function formatAge(timestamp) {
			if (typeof timestamp !== 'number') return ''
			const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000))
			if (seconds < 45) return '刚刚'
			if (seconds < 3600) return `${String(Math.round(seconds / 60))} 分钟前`
			if (seconds < 86400) return `${String(Math.round(seconds / 3600))} 小时前`
			return `${String(Math.round(seconds / 86400))} 天前`
		}

		function primaryRow(rows) {
			if (!Array.isArray(rows)) return undefined
			return rows.find((row) => row.value !== undefined) ?? rows[0]
		}

		// ------------------------------------------------------------- prefs

		/** Coerce anything stored (or posted) into the shape the pill expects. */
		function normalizePrefs(input) {
			const prefs = input !== null && typeof input === 'object' ? input : {}
			return {
				mode: prefs.mode === 'stacked' ? 'stacked' : 'primary',
				primaryId: typeof prefs.primaryId === 'string' ? prefs.primaryId : '',
				maxRows: Number.isFinite(Number(prefs.maxRows)) ? Math.min(8, Math.max(1, Math.round(Number(prefs.maxRows)))) : DEFAULT_PREFS.maxRows,
				hideUnconfigured: prefs.hideUnconfigured === true,
				showLabel: prefs.showLabel !== false,
				order: Array.isArray(prefs.order) ? prefs.order.filter((id) => typeof id === 'string').slice(0, 64) : []
			}
		}

		/**
		 * Preferences live in this browser rather than in the host: the pill is a
		 * pure client concern, and localStorage keeps the choice working without a
		 * host restart. A blocked store simply means the choice lasts one session.
		 */
		function readPrefs() {
			try {
				const text = window.localStorage?.getItem(PREFS_KEY)
				if (typeof text !== 'string' || text.length === 0) return normalizePrefs(DEFAULT_PREFS)
				return normalizePrefs(JSON.parse(text))
			} catch {
				return normalizePrefs(DEFAULT_PREFS)
			}
		}

		function writePrefs(prefs) {
			try {
				window.localStorage?.setItem(PREFS_KEY, JSON.stringify(prefs))
			} catch {
				// A full or blocked store must not break the pill.
			}
		}

		function prefsOf(state) {
			return normalizePrefs(state?.prefs ?? DEFAULT_PREFS)
		}

		/** Rows the pill is allowed to show: enabled, and optionally only healthy ones. */
		function visibleRows(rows, prefs) {
			const list = Array.isArray(rows) ? rows.filter((row) => row.platform?.enabled !== false) : []
			if (!prefs.hideUnconfigured) return list
			return list.filter((row) => {
				const flags = Array.isArray(row.credentials) ? row.credentials : []
				return row.error === undefined && flags.every((item) => item.configured === true)
			})
		}

		/** The row the single-line pill shows: the named platform, else the first with a number. */
		function pickPrimary(rows, prefs) {
			if (prefs.primaryId.length > 0) {
				const named = rows.find((row) => row.platform.id === prefs.primaryId)
				if (named !== undefined) return named
			}
			return rows.find((row) => typeof row.value === 'number') ?? primaryRow(rows)
		}

		/** Apply an explicit id order to a list, keeping unnamed entries behind it. */
		function applyOrder(items, order) {
			const map = new Map(items.map((item) => [item.id, item]))
			const numbered = []
			for (const id of order) {
				const item = map.get(id)
				if (item === undefined) continue
				numbered.push(item)
				map.delete(id)
			}
			for (const item of items) if (map.has(item.id)) numbered.push(item)
			return numbered
		}

		/** Same ordering, for /state rows where the id sits on row.platform.id. */
		function orderRows(rows, order) {
			const keyed = rows.map((row) => ({ id: row.platform?.id ?? '', row }))
			return applyOrder(keyed, order).map((entry) => entry.row)
		}

		function amountText(row, state) {
			if (row === undefined) return state.status === 'error' ? '错误' : '…'
			if (typeof row.value === 'number') return formatMoney(row.value, row.currency ?? row.platform.currency)
			const missing = Array.isArray(row.credentials) ? row.credentials.some((item) => !item.configured) : false
			if (missing) return '未配置'
			if (row.pending) return '…'
			return row.error === undefined ? '…' : '—'
		}

		function slugify(label, fallback) {
			const ascii = String(label)
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, '-')
				.replace(/^-+|-+$/g, '')
			return ascii.length > 0 ? ascii.slice(0, 32) : fallback
		}

		function blankForm(preset) {
			const base = preset ?? {
				id: '',
				label: '',
				currency: 'CNY',
				kind: 'http',
				enabled: true,
				refreshSeconds: 300,
				extract: { path: '' },
				source: { url: '', method: 'GET', headers: [], body: '', auth: { kind: 'bearer', ref: '' } }
			}
			return {
				mode: preset === undefined ? 'create' : 'preset',
				platform: {
					id: base.id,
					label: base.label,
					currency: base.currency ?? 'CNY',
					kind: base.kind ?? 'http',
					enabled: base.enabled !== false,
					refreshSeconds: base.refreshSeconds ?? 300,
					extract: {
						path: base.extract?.path ?? '',
						currencyPath: base.extract?.currencyPath ?? '',
						subtractPath: base.extract?.subtractPath ?? '',
						scale: base.extract?.scale ?? '',
						note: base.extract?.note ?? ''
					},
					source:
						base.kind === 'volc'
							? { accessKeyRef: base.source?.accessKeyRef ?? 'VOLC_ACCESS_KEY', secretKeyRef: base.source?.secretKeyRef ?? 'VOLC_SECRET_KEY' }
							: {
									url: base.source?.url ?? '',
									method: base.source?.method ?? 'GET',
									headers: base.source?.headers ?? [],
									body: base.source?.body ?? '',
									auth: { kind: base.source?.auth?.kind ?? 'bearer', ref: base.source?.auth?.ref ?? '', name: base.source?.auth?.name ?? '' }
								}
				},
				secrets: {}
			}
		}

		function formFromPlatform(platform) {
			const draft = blankForm({
				...platform,
				extract: { ...platform.extract, scale: platform.extract?.scale ?? '' },
				source:
					platform.kind === 'volc'
						? { accessKeyRef: platform.source?.accessKeyRef, secretKeyRef: platform.source?.secretKeyRef }
						: {
								url: platform.source?.url,
								method: platform.source?.method,
								headers: platform.source?.headers ?? [],
								body: platform.source?.body ?? '',
								auth: platform.source?.auth ?? { kind: 'none' }
							}
			})
			draft.mode = 'edit'
			draft.secrets = {}
			return draft
		}

		function toPayload(form) {
			const platform = form.platform
			const extract = {
				path: platform.extract.path,
				...(platform.extract.currencyPath.length > 0 ? { currencyPath: platform.extract.currencyPath } : {}),
				...(String(platform.extract.subtractPath ?? '').length > 0 ? { subtractPath: platform.extract.subtractPath } : {}),
				...(String(platform.extract.scale).trim().length > 0 ? { scale: Number(platform.extract.scale) } : {}),
				...(String(platform.extract.note ?? '').length > 0 ? { note: platform.extract.note } : {})
			}
			const source =
				platform.kind === 'volc'
					? { accessKeyRef: platform.source.accessKeyRef, secretKeyRef: platform.source.secretKeyRef }
					: {
							url: platform.source.url,
							method: platform.source.method,
							headers: (platform.source.headers ?? []).filter((header) => String(header.name).length > 0),
							body: platform.source.body,
							auth: platform.source.auth
						}
			return {
				id: platform.id.length > 0 ? platform.id : slugify(platform.label, `platform-${String(Date.now()).slice(-4)}`),
				label: platform.label,
				currency: platform.currency,
				kind: platform.kind,
				enabled: platform.enabled,
				refreshSeconds: Number(platform.refreshSeconds) || 300,
				extract,
				source
			}
		}

		// ------------------------------------------------------------------ css

		const CSS = `
.dbh-pill{display:flex;align-items:center;gap:6px;width:100%;min-height:32px;padding:0 8px;border:0;border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.9));font:inherit;font-size:12px;cursor:pointer;text-align:left;transition:background .12s ease,color .12s ease}
.dbh-pill:hover{background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,#111)}
.dbh-pill[data-open="true"]{background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,#111)}
.dbh-pill-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#1a7f37);flex:none}
.dbh-pill-dot[data-state="error"]{background:var(--dsw-alias-state-error-primary,#c62828)}
.dbh-pill-dot[data-state="pending"]{background:var(--dsw-alias-state-warn-primary,#b26a00)}
.dbh-pill-value{font-variant-numeric:tabular-nums;font-weight:600;color:var(--dsw-alias-label-primary,#111)}
.dbh-pill-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dbh-pill-line{display:flex;align-items:center;gap:6px;min-width:0;width:100%}
.dbh-pill-line .dbh-pill-label{flex:1;min-width:0}
.dbh-pill[data-mode="stacked"]{flex-direction:column;align-items:stretch;gap:3px;padding:6px 8px;min-height:0}
.dbh-pill-more{align-self:flex-end;font-size:10.5px;line-height:1.2;color:var(--dsw-alias-label-tertiary,rgba(127,127,127,.8))}
.dbh-panel{position:fixed;z-index:80;width:380px;max-width:calc(100vw - 24px);max-height:min(72vh,600px);display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.24));border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-base,#fff);box-shadow:0 12px 32px rgba(0,0,0,.18);pointer-events:auto;overflow:hidden}
.dbh-head{flex:0 0 auto;display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16))}
.dbh-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#111);flex:1}
.dbh-body{overflow:auto;padding:6px;flex:1;min-height:0}
.dbh-row{padding:8px 10px;border-radius:var(--dsw-radius-md,8px)}
.dbh-row+.dbh-row{margin-top:2px}
.dbh-row:hover{background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.09))}
.dbh-row-top{display:flex;align-items:baseline;gap:8px}
.dbh-row-label{font-size:12.5px;color:var(--dsw-alias-label-primary,#111);flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dbh-row-value{font-size:15px;font-weight:650;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,#111)}
.dbh-row-meta{font-size:11px;color:var(--dsw-alias-label-tertiary,rgba(127,127,127,.8));margin-top:2px;display:flex;gap:8px;align-items:center}
.dbh-row-error{font-size:11px;color:var(--dsw-alias-state-error-primary,#c62828);margin-top:3px;word-break:break-word;line-height:1.45}
.dbh-actions{display:flex;gap:2px;opacity:0;transition:opacity .12s ease}
.dbh-row:hover .dbh-actions,.dbh-actions:focus-within{opacity:1}
.dbh-icon{width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,rgba(127,127,127,.9));font-size:12px;cursor:pointer}
.dbh-icon:hover{background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,#111)}
.dbh-foot{flex:0 0 auto;display:flex;gap:8px;padding:8px 10px;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16))}
.dbh-btn{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px;border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.28));border-radius:var(--dsw-radius-xs,6px);background:transparent;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.95));font:inherit;font-size:12px;cursor:pointer}
.dbh-btn:hover{background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,#111)}
.dbh-btn[data-primary="true"]{background:var(--dsw-alias-label-primary,#111);border-color:transparent;color:var(--dsw-alias-bg-base,#fff)}
.dbh-btn[data-primary="true"]:hover{opacity:.88}
.dbh-btn:disabled{opacity:.5;cursor:default}
.dbh-form{display:flex;flex-direction:column;gap:8px;padding:10px 12px 12px}
.dbh-field{display:flex;flex-direction:column;gap:4px}
.dbh-field>label{font-size:11px;color:var(--dsw-alias-label-tertiary,rgba(127,127,127,.9))}
.dbh-input{height:28px;padding:0 8px;border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.3));border-radius:6px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06));color:var(--dsw-alias-label-primary,#111);font:inherit;font-size:12px;outline:none;width:100%;box-sizing:border-box}
.dbh-input:focus{border-color:var(--dsw-alias-label-secondary,rgba(127,127,127,.7))}
textarea.dbh-input{height:auto;min-height:52px;padding:6px 8px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}
.dbh-grid2{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.dbh-grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px}
.dbh-ver{margin-left:auto;align-self:center;font-size:10.5px;color:var(--dsw-alias-label-tertiary,rgba(127,127,127,.75));font-variant-numeric:tabular-nums}
.dbh-note{font-size:11px;color:var(--dsw-alias-label-tertiary,rgba(127,127,127,.8));line-height:1.5}
.dbh-probe{margin-top:2px;padding:8px;border-radius:6px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.08));font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.95));word-break:break-word;max-height:150px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap}
.dbh-probe[data-ok="true"]{color:var(--dsw-alias-state-success-primary,#1a7f37)}
.dbh-empty{padding:22px 12px;text-align:center;font-size:12px;color:var(--dsw-alias-label-tertiary,rgba(127,127,127,.9));line-height:1.7}
.dbh-settings{display:flex;flex-direction:column;gap:12px;max-width:560px;padding:2px 2px 10px}
.dbh-sec{display:flex;flex-direction:column;gap:8px;padding:12px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16));border-radius:var(--dsw-radius-md,10px)}
.dbh-sec-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary,#111)}
.dbh-choice{display:flex;gap:8px}
.dbh-choice>button{flex:1;display:flex;flex-direction:column;gap:2px;align-items:flex-start;padding:8px 10px;border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.28));border-radius:var(--dsw-radius-xs,6px);background:transparent;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.95));font:inherit;font-size:12px;cursor:pointer;text-align:left}
.dbh-choice>button[data-active="true"]{border-color:var(--dsw-alias-label-primary,#111);background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.1));color:var(--dsw-alias-label-primary,#111)}
.dbh-check{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.95));cursor:pointer}
.dbh-check input{accent-color:var(--dsw-alias-label-primary,#111)}
.dbh-order{display:flex;flex-direction:column;gap:4px}
.dbh-order-row{display:flex;align-items:center;gap:6px;padding:4px 6px;border-radius:6px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.08))}
.dbh-order-name{flex:1;font-size:12px;color:var(--dsw-alias-label-primary,#111);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dbh-saved{font-size:11.5px;color:var(--dsw-alias-state-success-primary,#1a7f37)}
`

		function ensureStyle() {
			if (document.getElementById(STYLE_ID) !== null) return
			const style = document.createElement('style')
			style.id = STYLE_ID
			style.dataset.plugin = 'dsh-balance-hub'
			style.textContent = CSS
			document.head.appendChild(style)
		}

		// ----------------------------------------------------------- components

		function Pill() {
			const state = useStore()
			const prefs = prefsOf(state)
			const rows = orderRows(visibleRows(state.data?.rows, prefs), prefs.order)
			const stacked = prefs.mode === 'stacked'
			const shown = stacked
				? rows.slice(0, prefs.maxRows)
				: [pickPrimary(rows, prefs)].filter((row) => row !== undefined)
			const hasError = rows.some((row) => row.error !== undefined)
			const pending = rows.some((row) => row.pending)
			const dotState = hasError ? 'error' : pending ? 'pending' : 'ok'
			const title =
				rows.length === 0
					? '查看各平台余额'
					: rows.map((row) => `${row.platform.label} ${amountText(row, state)}`).join('\n')
			const toggle = useCallback((event) => {
				const rect = event.currentTarget.getBoundingClientRect()
				const open = !store.state.open
				store.set({ open, anchor: { left: rect.left, bottom: Math.max(8, window.innerHeight - rect.top + 8) } })
				if (open) void load()
				event.currentTarget.blur()
			}, [])
			const more =
				stacked && rows.length > shown.length
					? h('span', { className: 'dbh-pill-more' }, `+${String(rows.length - shown.length)}`)
					: null
			return h(
				'button',
				{
					type: 'button',
					className: 'dbh-pill',
					'data-open': state.open ? 'true' : 'false',
					'data-mode': stacked ? 'stacked' : 'single',
					title,
					onClick: toggle
				},
				shown.length === 0
					? h(
							'span',
							{ className: 'dbh-pill-line' },
							h('span', { className: 'dbh-pill-dot', 'data-state': dotState }),
							h('span', { className: 'dbh-pill-label' }, '余额'),
							h('span', { className: 'dbh-pill-value' }, amountText(undefined, state))
						)
					: shown.map((row) =>
							h(
								'span',
								{ key: row.platform.id, className: 'dbh-pill-line' },
								h('span', {
									className: 'dbh-pill-dot',
									'data-state': row.error !== undefined ? 'error' : row.pending ? 'pending' : 'ok'
								}),
								prefs.showLabel ? h('span', { className: 'dbh-pill-label' }, row.platform.label) : null,
								h('span', { className: 'dbh-pill-value' }, amountText(row, state))
							)
						),
				more
			)
		}

		function Panel({ ctx }) {
			const state = useStore()
			const panelRef = useRef(null)

			useEffect(() => {
				if (!state.open) return undefined
				const onKey = (event) => {
					if (event.key === 'Escape') store.set({ open: false, form: null, probe: null })
				}
				const onDown = (event) => {
					const node = panelRef.current
					if (node === null) return
					if (node.contains(event.target)) return
					if (event.target instanceof Element && event.target.closest('.dbh-pill') !== null) return
					store.set({ open: false, form: null, probe: null })
				}
				document.addEventListener('keydown', onKey)
				document.addEventListener('mousedown', onDown, true)
				return () => {
					document.removeEventListener('keydown', onKey)
					document.removeEventListener('mousedown', onDown, true)
				}
			}, [state.open])

			if (!state.open) return null
			const anchor = state.anchor ?? { left: 12, bottom: 96 }
			const viewport = Number.isFinite(window.innerWidth) ? window.innerWidth : 480
			const left = Math.min(Math.max(8, anchor.left), Math.max(8, viewport - 396))
			const style = { left, bottom: anchor.bottom }

			const form = state.form
			return h(
				'div',
				{ className: 'dbh-panel', style, ref: panelRef, role: 'dialog', 'aria-label': '余额面板' },
				h(
					'div',
					{ className: 'dbh-head' },
					h('span', { className: 'dbh-title' }, form === null ? '余额面板' : form.mode === 'edit' ? '编辑平台' : '添加平台'),
					form === null
						? h(
								'button',
								{
									type: 'button',
									className: 'dbh-icon',
									title: '刷新',
									disabled: state.busy !== null,
									onClick: () => {
										void mutate('/refresh', {})
									}
								},
								'↻'
							)
						: null,
					h(
						'button',
						{
							type: 'button',
							className: 'dbh-icon',
							title: '显示设置',
							onClick: () => {
								store.set({ open: false, form: null, probe: null })
								openSettingsSection(ctx)
							}
						},
						'⚙'
					),
					h(
						'button',
						{
							type: 'button',
							className: 'dbh-icon',
							title: '关闭',
							onClick: () => store.set({ open: false, form: null, probe: null })
						},
						'×'
					)
				),
				form === null ? h(List, { state }) : h(PlatformForm, { form, probe: state.probe, busy: state.busy }),
				form === null
					? h(
							'div',
							{ className: 'dbh-foot' },
							h(PresetPicker),
							typeof state.data?.version === 'string' && state.data.version.length > 0
								? h('span', { className: 'dbh-ver', title: 'dsh-balance-hub' }, `v${state.data.version}`)
								: null
						)
					: null
			)
		}

		function List({ state }) {
			const data = state.data
			const rows = orderRows(data?.rows ?? [], prefsOf(state).order)
			if (state.status === 'error') {
				return h('div', { className: 'dbh-empty' }, `读取失败：${state.error ?? ''}`)
			}
			if (data === null) {
				return h('div', { className: 'dbh-empty' }, '正在读取余额…')
			}
			return h(
				'div',
				{ className: 'dbh-body' },
				rows.length === 0
					? h('div', { className: 'dbh-empty' }, '还没有任何平台。', h('br'), '点下面的「添加平台」，填上接口地址和余额字段就能接一个。')
					: rows.map((row) => h(Row, { key: row.platform.id, row })),
				state.error !== null && rows.length > 0 ? h('div', { className: 'dbh-row-error' }, state.error) : null
			)
		}

		function Row({ row }) {
			const missing = Array.isArray(row.credentials) ? row.credentials.filter((item) => !item.configured) : []
			const hasValue = typeof row.value === 'number'
			return h(
				'div',
				{ className: 'dbh-row' },
				h(
					'div',
					{ className: 'dbh-row-top' },
					h('span', { className: 'dbh-row-label', title: row.platform.label }, row.platform.label),
					h('span', { className: 'dbh-row-value' }, hasValue ? formatMoney(row.value, row.currency ?? row.platform.currency) : row.pending ? '…' : '—'),
					h(
						'div',
						{ className: 'dbh-actions' },
						h(
							'button',
							{
								type: 'button',
								className: 'dbh-icon',
								title: '刷新',
								onClick: () => {
									void mutate('/refresh', { id: row.platform.id })
								}
							},
							'↻'
						),
						h(
							'button',
							{ type: 'button', className: 'dbh-icon', title: '编辑', onClick: () => store.set({ form: formFromPlatform(row.platform), probe: null }) },
							'✎'
						),
						h(
							'button',
							{
								type: 'button',
								className: 'dbh-icon',
								title: '删除',
								onClick: () => {
									void mutate('/platforms/delete', { id: row.platform.id })
								}
							},
							'🗑'
						)
					)
				),
				h(
					'div',
					{ className: 'dbh-row-meta' },
					h('span', null, row.platform.kind === 'volc' ? '火山引擎 AK/SK' : row.platform.source.url.replace(/^https?:\/\//, '').slice(0, 42)),
					row.fetchedAt === undefined ? null : h('span', null, formatAge(row.fetchedAt)),
					row.pending ? h('span', null, '刷新中…') : null
				),
				missing.length > 0
					? h(
							'div',
							{ className: 'dbh-row-meta' },
							h(
								'span',
								{ style: { color: 'var(--dsw-alias-state-warn-primary,#b26a00)' } },
								(row.platform.kind === 'volc' ? '未配置火山引擎 AK/SK：' : '未配置凭证：') + missing.map((item) => item.ref).join('、')
							),
							h(
								'button',
								{
									type: 'button',
									className: 'dbh-icon',
									title: '填写凭证',
									style: { width: 'auto', padding: '0 6px', fontSize: '11px' },
									onClick: () => store.set({ form: formFromPlatform(row.platform), probe: null })
								},
								'去填写'
							)
						)
					: null,
				row.error === undefined ? null : h('div', { className: 'dbh-row-error' }, row.error)
			)
		}

		function Field({ label, hint, children }) {
			return h('div', { className: 'dbh-field' }, h('label', null, label), children, hint === undefined ? null : h('div', { className: 'dbh-note' }, hint))
		}

		function TextInput({ value, onChange, placeholder, mono }) {
			return h('input', {
				className: 'dbh-input',
				value: value ?? '',
				placeholder: placeholder ?? '',
				style: mono ? { fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace', fontSize: '11.5px' } : undefined,
				onChange: (event) => onChange(event.target.value)
			})
		}

		function Select({ value, onChange, options }) {
			return h(
				'select',
				{ className: 'dbh-input', value, onChange: (event) => onChange(event.target.value) },
				options.map((option) => h('option', { key: option.value, value: option.value }, option.label))
			)
		}

		function PlatformForm({ form, probe, busy }) {
			const [draft, setDraft] = useState(form)
			const [secrets, setSecrets] = useState(form.secrets ?? {})
			useEffect(() => {
				setDraft(form)
				setSecrets(form.secrets ?? {})
			}, [form])

			const platform = draft.platform
			const update = (patch) => setDraft({ ...draft, platform: { ...platform, ...patch } })
			const updateSource = (patch) => update({ source: { ...platform.source, ...patch } })
			const updateExtract = (patch) => update({ extract: { ...platform.extract, ...patch } })
			const refs =
				platform.kind === 'volc'
					? [platform.source.accessKeyRef, platform.source.secretKeyRef].filter((ref) => typeof ref === 'string' && ref.length > 0)
					: platform.source.auth !== undefined && platform.source.auth.kind !== 'none' && platform.source.auth.ref.length > 0
						? [platform.source.auth.ref]
						: []

			const save = async () => {
				const payload = toPayload(draft)
				// Platform first: the host only accepts a credential whose ref some
				// platform already references, so the row has to exist before the key.
				const result = await mutate('/platforms', { platform: payload })
				if (!result.ok) return
				for (const [rawRef, rawValue] of Object.entries(secrets)) {
					const ref = String(rawRef).trim().toUpperCase()
					const value = String(rawValue ?? '').trim()
					if (ref.length === 0 || value.length === 0) continue
					const written = await mutate('/secret', { ref, value })
					if (!written.ok) return
				}
				// The platform row was saved before the key, so its first fetch ran
				// without one. Fetch again now that the credential is in place.
				await mutate('/refresh', {})
				store.set({ form: null, probe: null })
			}

			const runProbe = async () => {
				store.set({ probe: { loading: true } })
				try {
					const payload = toPayload(draft)
					const result = await api('/probe', { platform: payload, secrets })
					store.set({
						probe: {
							loading: false,
							ok: result.ok === true,
							text:
								result.ok === true
									? `取到 ${formatMoney(result.value, result.currency ?? payload.currency)}（路径 ${payload.extract.path || '(根)'}${payload.extract.scale === undefined ? '' : ` ÷ ${String(payload.extract.scale)}`}）`
									: String(result.error ?? '失败'),
							preview: result.preview ?? ''
						}
					})
				} catch (error) {
					store.set({ probe: { loading: false, ok: false, text: error instanceof Error ? error.message : String(error) } })
				}
			}

			return h(
				'div',
				{ className: 'dbh-form' },
				h(
					Field,
					{ label: '平台名称' },
					h(TextInput, {
						value: platform.label,
						placeholder: '例如 硅基流动 / OpenAI / 某代理商',
						onChange: (value) => {
							const wasAuto = platform.id.length === 0 || platform.id === slugify(platform.label, '')
							const nextId = wasAuto ? slugify(value, platform.id) : platform.id
							update({ label: value, id: nextId })
						}
					})
				),
				h(
					Field,
					{ label: '类型' },
					h(Select, {
						value: platform.kind,
						onChange: (value) => {
							store.set({ form: blankForm(value === 'volc' ? { ...toPayload(draft), kind: 'volc', source: {} } : { ...toPayload(draft), kind: 'http', source: {} }) })
						},
						options: [
							{ value: 'http', label: '通用 HTTP 接口（URL + 鉴权 + JSON 字段）' },
							{ value: 'volc', label: '火山引擎（AK/SK 签名）' }
						]
					})
				),
				platform.label.length > 0 || platform.id.length > 0
					? null
					: h(
							'div',
							{ className: 'dbh-note' },
							'填名称、地址、鉴权方式和余额字段即可。余额路径支持 a.b[0].c 和 ["带点的键"] 写法；上游以「分」为单位时在换算里填 100；额度类接口把已用额度填进「扣除字段」，面板会显示总额减已用。'
						),
				platform.kind === 'http'
					? h(
							Field,
							{ label: '请求地址' },
							h(TextInput, { value: platform.source.url, placeholder: 'https://api.example.com/v1/balance', mono: true, onChange: (value) => updateSource({ url: value }) })
						)
					: null,
				platform.kind === 'http'
					? h(
							'div',
							{ className: 'dbh-grid2' },
							h(Field, { label: '方法' }, h(Select, { value: platform.source.method, onChange: (value) => updateSource({ method: value }), options: ['GET', 'POST', 'PUT', 'PATCH'].map((value) => ({ value, label: value })) })),
							h(Field, { label: '刷新间隔（秒）' }, h(TextInput, { value: String(platform.refreshSeconds), onChange: (value) => update({ refreshSeconds: value }) }))
						)
					: null,
				platform.kind === 'http'
					? h(
							Field,
							{ label: '鉴权方式' },
							h(Select, {
								value: platform.source.auth.kind,
								onChange: (value) => updateSource({ auth: { ...platform.source.auth, kind: value } }),
								options: [
									{ value: 'bearer', label: 'Authorization: Bearer <key>' },
									{ value: 'header', label: '自定义请求头' },
									{ value: 'query', label: '查询参数' },
									{ value: 'none', label: '不需要鉴权' }
								]
							})
						)
					: h(
							'div',
							{ className: 'dbh-grid2' },
							h(Field, { label: 'AK 凭证名' }, h(TextInput, { value: platform.source.accessKeyRef, onChange: (value) => updateSource({ accessKeyRef: value.toUpperCase() }) })),
							h(Field, { label: 'SK 凭证名' }, h(TextInput, { value: platform.source.secretKeyRef, onChange: (value) => updateSource({ secretKeyRef: value.toUpperCase() }) }))
						),
				platform.kind === 'http' && platform.source.auth.kind !== 'none'
					? h(
							Field,
							{ label: '凭证名（存在本机凭证库里的变量名）' },
							h(TextInput, {
								value: platform.source.auth.ref,
								placeholder: '例如 SILICONFLOW_API_KEY',
								mono: true,
								onChange: (value) => {
									const ref = value.toUpperCase().replace(/[^A-Z0-9_]/g, '_')
									updateSource({ auth: { ...platform.source.auth, ref } })
								}
							})
						)
					: null,
				platform.kind === 'http' && (platform.source.auth.kind === 'header' || platform.source.auth.kind === 'query')
					? h(Field, { label: '请求头/参数名' }, h(TextInput, { value: platform.source.auth.name ?? '', placeholder: 'X-API-Key', mono: true, onChange: (value) => updateSource({ auth: { ...platform.source.auth, name: value } }) }))
					: null,
				h(
					'div',
					{ className: 'dbh-grid2' },
					h(Field, { label: '余额字段路径' }, h(TextInput, { value: platform.extract.path, placeholder: 'data.available', mono: true, onChange: (value) => updateExtract({ path: value }) })),
					h(Field, { label: '币种' }, h(TextInput, { value: platform.currency, placeholder: 'CNY', onChange: (value) => update({ currency: value.toUpperCase() }) }))
				),
				platform.kind === 'http'
					? h(
							'div',
							{ className: 'dbh-grid3' },
							h(Field, { label: '币种字段（可选）' }, h(TextInput, { value: platform.extract.currencyPath, placeholder: 'data.currency', mono: true, onChange: (value) => updateExtract({ currencyPath: value }) })),
							h(Field, { label: '扣除字段（可选）' }, h(TextInput, { value: platform.extract.subtractPath ?? '', placeholder: 'data.total_usage', mono: true, onChange: (value) => updateExtract({ subtractPath: value }) })),
							h(Field, { label: '换算（可选）' }, h(TextInput, { value: String(platform.extract.scale ?? ''), placeholder: '100 = 上游用分', mono: true, onChange: (value) => updateExtract({ scale: value }) }))
						)
					: null,
				refs.length === 0
					? null
					: refs.map((ref) =>
							h(
								Field,
								{ key: ref, label: `凭证值（${ref}）` },
								h(TextInput, {
									value: secrets[ref] ?? '',
									placeholder:
										platform.kind === 'volc'
											? ref === platform.source.accessKeyRef
												? '粘贴火山引擎 AccessKey'
												: '粘贴火山引擎 SecretKey'
											: '粘贴 API Key（写入本机凭证库，不回显）',
									mono: true,
									onChange: (value) => setSecrets({ ...secrets, [ref]: value })
								})
							)
						),
				h('div', { className: 'dbh-note' }, '留空表示不改动已存的凭证。凭证保存到 $DSH_HOME/.credentials.yaml，取数在宿主进程里完成，浏览器只看得到数字。'),
				probe === null || probe === undefined
					? null
					: h(
							'div',
							{ className: 'dbh-probe', 'data-ok': probe.loading ? undefined : probe.ok ? 'true' : 'false' },
							probe.loading === true ? '正在请求…' : probe.text ?? '',
							probe.preview === undefined || probe.preview.length === 0 ? '' : `\n\n原始响应：${probe.preview}`
						),
				h(
					'div',
					{ style: { display: 'flex', gap: '8px', marginTop: '2px' } },
					h('button', { type: 'button', className: 'dbh-btn', disabled: busy !== null, onClick: () => void runProbe() }, '测试取数'),
					h('button', { type: 'button', className: 'dbh-btn', disabled: busy !== null, onClick: () => store.set({ form: null, probe: null }) }, '取消'),
					h('button', { type: 'button', className: 'dbh-btn', 'data-primary': 'true', disabled: busy !== null, onClick: () => void save() }, busy === null ? '保存' : '保存中…'),
					h('div', { style: { flex: '1' } }),
					form.mode === 'edit'
						? h(
								'button',
								{
									type: 'button',
									className: 'dbh-btn',
									onClick: () => {
										void mutate('/platforms/delete', { id: platform.id })
										store.set({ form: null, probe: null })
									}
								},
								'删除'
							)
						: null
				)
			)
		}

		/** Jump to this plugin's own settings page, whatever shell shape is live. */
		function openSettingsSection(ctx) {
			try {
				for (const entry of ctx.slots.entries('sidebar.settings')) {
					const candidate = entry.store ?? entry.options?.store
					if (candidate === undefined || typeof candidate.create !== 'function') continue
					const shell = candidate.create()
					const actions = shell?.actions
					if (actions !== undefined && typeof actions.openSection === 'function') {
						actions.openSection(SETTINGS_ID)
						return true
					}
				}
			} catch {
				// A shell we do not recognise: the page is still reachable from Settings.
			}
			return false
		}

		function SettingsSection({ ctx }) {
			const state = useStore()
			const data = state.data
			const [draft, setDraft] = useState(() => prefsOf(state))
			const [message, setMessage] = useState('')

			useEffect(() => {
				void load()
			}, [])

			const platforms = Array.isArray(data?.platforms) ? data.platforms : []
			const ordered = applyOrder(platforms, draft.order)
			const set = (patch) => {
				setDraft({ ...draft, ...patch })
				setMessage('')
			}
			const move = (index, delta) => {
				const target = index + delta
				if (target < 0 || target >= ordered.length) return
				const ids = ordered.map((item) => item.id)
				const [moved] = ids.splice(index, 1)
				ids.splice(target, 0, moved)
				set({ order: ids })
			}
			const save = () => {
				const next = normalizePrefs(draft)
				writePrefs(next)
				store.set({ prefs: next })
				setDraft(next)
				setMessage('已保存，侧边栏胶囊已更新')
			}

			return h(
				'div',
				{ className: 'dbh-settings' },
				h(
					'div',
					{ className: 'dbh-sec' },
					h('div', { className: 'dbh-sec-title' }, '侧边栏胶囊'),
					h(
						'div',
						{ className: 'dbh-choice' },
						h(
							'button',
							{ type: 'button', 'data-active': draft.mode === 'primary' ? 'true' : 'false', onClick: () => set({ mode: 'primary' }) },
							h('span', null, '只显示首选平台'),
							h('span', { className: 'dbh-note' }, '一行，点开看全部')
						),
						h(
							'button',
							{ type: 'button', 'data-active': draft.mode === 'stacked' ? 'true' : 'false', onClick: () => set({ mode: 'stacked' }) },
							h('span', null, '直接列出多个平台'),
							h('span', { className: 'dbh-note' }, '不用点开就能看余额')
						)
					),
					draft.mode === 'primary'
						? h(
								Field,
								{ label: '首选平台', hint: '没选或该平台还没有读数时，自动用第一个有余额的平台。' },
								h(Select, {
									value: draft.primaryId,
									onChange: (value) => set({ primaryId: value }),
									options: [{ value: '', label: '自动' }].concat(platforms.map((platform) => ({ value: platform.id, label: platform.label })))
								})
							)
						: h(
								Field,
								{ label: '最多显示几行', hint: '超出的行折叠成「+n」，点开面板仍能看到全部。' },
								h(TextInput, {
									value: String(draft.maxRows),
									mono: true,
									onChange: (value) => {
										const parsed = Number(value)
										set({ maxRows: Number.isFinite(parsed) ? Math.min(8, Math.max(1, Math.round(parsed))) : 1 })
									}
								})
							),
					h(
						'label',
						{ className: 'dbh-check' },
						h('input', { type: 'checkbox', checked: draft.showLabel, onChange: (event) => set({ showLabel: event.target.checked }) }),
						'显示平台名（关掉只显示金额）'
					),
					h(
						'label',
						{ className: 'dbh-check' },
						h('input', {
							type: 'checkbox',
							checked: draft.hideUnconfigured,
							onChange: (event) => set({ hideUnconfigured: event.target.checked })
						}),
						'隐藏未配置凭证或取数失败的平台'
					)
				),
				h(
					'div',
					{ className: 'dbh-sec' },
					h('div', { className: 'dbh-sec-title' }, '显示顺序'),
					h('div', { className: 'dbh-note' }, '胶囊和面板都按这个顺序排列；未列出的平台排在后面。'),
					ordered.length === 0
						? h('div', { className: 'dbh-note' }, '还没有平台，先在面板里添加一个。')
						: h(
								'div',
								{ className: 'dbh-order' },
								ordered.map((platform, index) =>
									h(
										'div',
										{ key: platform.id, className: 'dbh-order-row' },
										h('span', { className: 'dbh-order-name', title: platform.label }, `${String(index + 1)}. ${platform.label}`),
										h('button', { type: 'button', className: 'dbh-icon', title: '上移', disabled: index === 0, onClick: () => move(index, -1) }, '↑'),
										h('button', {
											type: 'button',
											className: 'dbh-icon',
											title: '下移',
											disabled: index === ordered.length - 1,
											onClick: () => move(index, 1)
										}, '↓')
									)
								)
							)
				),
				h(
					'div',
					{ style: { display: 'flex', alignItems: 'center', gap: '8px' } },
					h('button', { type: 'button', className: 'dbh-btn', 'data-primary': 'true', onClick: save }, '保存'),
					h(
						'button',
						{ type: 'button', className: 'dbh-btn', onClick: () => setDraft(prefsOf(state)) },
						'还原'
					),
					message.length === 0 ? null : h('span', { className: 'dbh-saved' }, message)
				),
				h(
					'div',
					{ className: 'dbh-note' },
					'这些偏好存在这台电脑的浏览器里（localStorage），保存后侧边栏胶囊立刻生效；平台本身（接口地址、取值路径、凭证）在侧边栏面板里点「＋ 添加平台」维护。'
				)
			)
		}

		function PresetPicker() {			const state = useStore()
			const presets = state.data?.presets ?? []
			const [open, setOpen] = useState(false)
			if (presets.length === 0) return null
			if (!open) {
				return h('button', { type: 'button', className: 'dbh-btn', onClick: () => setOpen(true) }, '＋ 添加平台')
			}
			return h(
				'div',
				{ style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
				presets.map((preset) =>
					h(
						'button',
						{
							key: preset.id,
							type: 'button',
							className: 'dbh-btn',
							onClick: () => {
								store.set({ form: blankForm(preset), probe: null })
								setOpen(false)
							}
						},
						preset.label
					)
				),
				h(
					'button',
					{
						type: 'button',
						className: 'dbh-btn',
						onClick: () => {
							store.set({ form: blankForm(), probe: null })
							setOpen(false)
						}
					},
					'自定义'
				)
			)
		}

		// The footer row: pill plus, when the panel is closed, nothing else.
		function Footer() {
			useEffect(() => {
				void load()
				const timer = setInterval(() => {
					if (document.visibilityState === 'hidden') return
					void load()
				}, POLL_MS)
				return () => clearInterval(timer)
			}, [])
			return h(Pill)
		}

		// --------------------------------------------------------------- apply

		function apply(ctx) {
			ensureStyle()
			ctx.slots.inject('sidebar.footer.action', () =>
				ctx.slots.register(
					{
						name: 'sidebar.footer.action',
						id: 'dsh-balance-hub',
						order: 40,
						label: () => '余额面板'
					},
					Footer
				)
			)
			ctx.slots.inject('shell.overlay', () =>
				ctx.slots.register(
					{
						name: 'shell.overlay',
						id: 'dsh-balance-hub-panel',
						order: 40
					},
					(props) => h(Panel, { ctx })
				)
			)
			ctx.slots.inject('settings.section', () =>
				ctx.slots.register(
					{
						name: 'settings.section',
						id: SETTINGS_ID,
						order: 95,
						label: () => '余额面板'
					},
					(props) => h(SettingsSection, { ctx })
				)
			)
		}

		module.exports = { inject: ['slots'], apply, name: 'balance-hub' }
		return module.exports
	}
})
