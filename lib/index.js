/**
 * dsh-balance-hub — the host half.
 *
 * Owns three things and nothing else:
 *
 * - **Platform definitions** (where to ask, how to authenticate, where the
 *   number is in the JSON). Persisted as JSON under $DSH_HOME so the browser
 *   never has to hold the shape of somebody else's billing API.
 * - **The balance fetch**, including the Volcengine AK/SK request signing that
 *   the generic HTTP provider cannot express.
 * - **The `/api/balance-hub` route**, which is the only way the browser sees a
 *   balance. Secrets are resolved through `ctx.credentials` on every request
 *   and never leave this process: the route returns numbers, labels and a
 *   `configured` boolean, never a key.
 *
 * No `@deepseek-ai/*` import on purpose: an out-of-tree bundle that imports an
 * in-box package either resolves to a second copy (pnpm) or fails to resolve at
 * all. `credentialRef()` is a runtime no-op brand over a plain string, so a ref
 * here is just its environment-variable name.
 */

import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Stable Cordis plugin name. */
export const name = 'balance-hub'

/** Services required before the route can be claimed. */
export const inject = ['credentials', 'webServer']

/** Reported to the panel so a stale client bundle is visible on screen. */
const VERSION = (() => {
	try {
		return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
	} catch {
		return '0.0.0'
	}
})()

const ROUTE_PREFIX = '/api/balance-hub'

/** One upstream request may not hang the panel forever. */
const FETCH_TIMEOUT_MS = 12_000

/** Upstream bodies are read through this cap; a billing API answers in bytes. */
const MAX_UPSTREAM_BYTES = 256 * 1024

/** A request body from the browser is configuration, never a payload. */
const MAX_REQUEST_BYTES = 64 * 1024

/** The panel polls slower than this without a reason. */
const MIN_REFRESH_SECONDS = 20
const MAX_REFRESH_SECONDS = 24 * 60 * 60
const DEFAULT_REFRESH_SECONDS = 300

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
const SECRET_REF_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH'])
const AUTH_KINDS = new Set(['none', 'bearer', 'header', 'query'])

/**
 * Split a JSON path into keys. Handles `a.b[0].c`, `a["odd.key"]`,
 * `a['x']`, and a backslash escape for a literal `.` or `[`.
 *
 * The old implementation rewrote brackets to dots and then split on dots, so
 * `data["a.b"]` silently became two keys. A billing API with a dotted field
 * name is rare but a user typing a quoted key expects it to mean one key.
 *
 * @param path - the dotted/bracketed path.
 * @returns the key list.
 */
function tokenizePath(path) {
	const parts = []
	let buffer = ''
	let index = 0
	const flush = () => {
		if (buffer.length > 0) parts.push(buffer)
		buffer = ''
	}
	while (index < path.length) {
		const char = path[index]
		if (char === '.') {
			flush()
			index += 1
			continue
		}
		if (char === '[') {
			flush()
			let close = index + 1
			let quote = ''
			while (close < path.length) {
				const inner = path[close]
				if (quote.length > 0) {
					if (inner === '\\') close += 1
					else if (inner === quote) quote = ''
				} else if (inner === '"' || inner === "'") quote = inner
				else if (inner === ']') break
				close += 1
			}
			if (close >= path.length) {
				// Unbalanced bracket: keep the remainder as one key rather than losing it.
				buffer += path.slice(index)
				break
			}
			let key = path.slice(index + 1, close).trim()
			if (key.length >= 2 && (key[0] === '"' || key[0] === "'") && key[key.length - 1] === key[0]) {
				key = key.slice(1, -1).replace(/\\(.)/g, '$1')
			}
			if (key.length > 0) parts.push(key)
			index = close + 1
			continue
		}
		if (char === '\\' && index + 1 < path.length) {
			buffer += path[index + 1]
			index += 2
			continue
		}
		buffer += char
		index += 1
	}
	flush()
	return parts
}

/**
 * JSON path reader: `a.b[0].c`, `data.items[2].amount`, `["odd key"]`.
 * @param value - the parsed upstream body.
 * @param path - the dotted/bracketed path.
 * @returns the addressed value, or undefined.
 */
function readPath(value, path) {
	if (typeof path !== 'string' || path.length === 0) return value
	const parts = tokenizePath(path)
	let current = value
	for (const part of parts) {
		if (current === null || current === undefined) return undefined
		if (typeof current !== 'object') return undefined
		current = current[part]
	}
	return current
}

/** Coerce a billing value (number, numeric string, `1,234.5`) into a number. */
function toAmount(value) {
	if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
	if (typeof value !== 'string') return undefined
	const cleaned = value.replace(/[,\s]/g, '')
	if (cleaned.length === 0) return undefined
	const parsed = Number(cleaned)
	return Number.isFinite(parsed) ? parsed : undefined
}

function sha256Hex(input) {
	return createHash('sha256').update(input).digest('hex')
}

function hmac(key, input) {
	return createHmac('sha256', key).update(input).digest()
}

/** Volcengine `X-Date`: `20261118T082000Z`. */
function volcDate(now) {
	return now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '')
}

/**
 * Signed `QueryBalanceAcct` call. Volcengine's request signing is its own
 * scheme (`HMAC-SHA256` prefix, `X-Date`, `X-Content-Sha256`), close to but not
 * identical to AWS SigV4, so it lives here instead of in the generic provider.
 * @param accessKey - AK id.
 * @param secretKey - SK.
 * @returns the parsed balance result body.
 */
async function volcQueryBalance(accessKey, secretKey) {
	const host = 'billing.volcengineapi.com'
	const region = 'cn-north-1'
	const service = 'billing'
	const query = 'Action=QueryBalanceAcct&Version=2022-01-01'
	const payload = ''
	const payloadHash = sha256Hex(payload)
	const xDate = volcDate(new Date())
	const shortDate = xDate.slice(0, 8)
	const signedHeaders = 'host;x-content-sha256;x-date'
	const canonicalHeaders = `host:${host}\nx-content-sha256:${payloadHash}\nx-date:${xDate}\n`
	const canonicalRequest = ['GET', '/', query, canonicalHeaders, signedHeaders, payloadHash].join('\n')
	const scope = `${shortDate}/${region}/${service}/request`
	const stringToSign = ['HMAC-SHA256', xDate, scope, sha256Hex(canonicalRequest)].join('\n')
	const kDate = hmac(secretKey, shortDate)
	const kRegion = hmac(kDate, region)
	const kService = hmac(kRegion, service)
	const kSigning = hmac(kService, 'request')
	const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')
	const authorization = `HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
	const response = await fetch(`https://${host}/?${query}`, {
		method: 'GET',
		headers: {
			host,
			'x-date': xDate,
			'x-content-sha256': payloadHash,
			authorization,
			accept: 'application/json'
		},
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
	})
	const text = await readTextBody(response, MAX_UPSTREAM_BYTES)
	let body
	try {
		body = JSON.parse(text)
	} catch {
		body = undefined
	}
	if (!response.ok) {
		const reason = body?.ResponseMetadata?.Error?.Message ?? body?.message ?? text.slice(0, 200)
		throw new Error(`火山引擎返回 ${String(response.status)}：${String(reason)}`)
	}
	if (body?.ResponseMetadata?.Error) {
		throw new Error(`火山引擎错误：${String(body.ResponseMetadata.Error.Message ?? body.ResponseMetadata.Error.Code)}`)
	}
	return body
}

/** Read at most `cap` bytes of a response body, then stop downloading. */
async function readTextBody(response, cap) {
	if (response.body === null || response.body === undefined) return ''
	const chunks = []
	let size = 0
	const reader = response.body.getReader()
	try {
		while (size < cap) {
			const { done, value } = await reader.read()
			if (done) break
			if (value === undefined) continue
			const room = cap - size
			const slice = value.byteLength > room ? value.subarray(0, room) : value
			chunks.push(slice)
			size += slice.byteLength
		}
	} finally {
		try {
			await reader.cancel()
		} catch {
			// The stream is already closed; cancelling again is a no-op.
		}
	}
	const merged = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		merged.set(chunk, offset)
		offset += chunk.byteLength
	}
	return new TextDecoder('utf-8').decode(merged)
}

/** Hosts a balance fetch must never touch: cloud metadata services. */
const METADATA_HOSTS = new Set([
	'169.254.169.254',
	'metadata',
	'metadata.google.internal',
	'metadata.tencentyun.com',
	'100.100.100.200',
	'fd00:ec2::254'
])

const PRIVATE_V4 = /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/

/** Loopback, RFC1918, or IPv6 ULA/link-local. */
function isPrivateHost(hostname) {
	const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
	if (isLoopback(hostname)) return true
	if (PRIVATE_V4.test(bare)) return true
	if (/^f[cd][0-9a-f]{2}:/i.test(bare)) return true
	if (/^fe80:/i.test(bare)) return true
	return false
}

/**
 * Fence a user-supplied upstream URL.
 *
 * The panel accepts any URL by design; the only hosts worth refusing are the
 * ones that turn a balance fetch into a metadata read, plus plaintext http to
 * a public host (an API key would travel in clear). http to loopback or
 * RFC1918 stays allowed: self-hosted gateways (one-api, new-api, LiteLLM)
 * live there.
 *
 * @param parsedUrl - a URL already parsed by the caller.
 * @returns the same URL, when it passes.
 */
function guardUpstreamUrl(parsedUrl) {
	const hostname = parsedUrl.hostname.toLowerCase()
	if (hostname.length === 0) throw new Error('请求地址缺少主机名')
	if (METADATA_HOSTS.has(hostname)) throw new Error('不允许访问云元数据地址')
	if (/^169\.254\./.test(hostname)) throw new Error('不允许访问链路本地地址')
	if (parsedUrl.protocol === 'http:' && !isPrivateHost(hostname)) {
		throw new Error('公网地址请用 https；明文 http 只允许本机或内网地址')
	}
	return parsedUrl
}

/** Persisted platform shape, as stored on disk. */
function normalizePlatform(input) {
	if (input === null || typeof input !== 'object') throw new Error('platform 必须是一个对象')
	const id = String(input.id ?? '').trim()
	if (!ID_PATTERN.test(id)) throw new Error('平台 id 只能是小写字母、数字和连字符（1-32 位）')
	const label = String(input.label ?? '').trim().slice(0, 40)
	if (label.length === 0) throw new Error('请填写平台名称')
	const currency = String(input.currency ?? 'CNY').trim().slice(0, 8) || 'CNY'
	const kind = input.kind === 'volc' ? 'volc' : 'http'
	const refreshSeconds = Math.min(
		MAX_REFRESH_SECONDS,
		Math.max(MIN_REFRESH_SECONDS, Number.isFinite(Number(input.refreshSeconds)) ? Math.round(Number(input.refreshSeconds)) : DEFAULT_REFRESH_SECONDS)
	)
	const extractInput = input.extract !== null && typeof input.extract === 'object' ? input.extract : {}
	const path = String(extractInput.path ?? '').trim().slice(0, 200)
	const currencyPath = String(extractInput.currencyPath ?? '').trim().slice(0, 200)
	const subtractPath = String(extractInput.subtractPath ?? '').trim().slice(0, 200)
	const scaleValue = Number(extractInput.scale)
	const scale = Number.isFinite(scaleValue) && scaleValue > 0 && scaleValue <= 1e9 ? scaleValue : 1
	const extract = {
		path,
		...(currencyPath.length > 0 ? { currencyPath } : {}),
		...(subtractPath.length > 0 ? { subtractPath } : {}),
		...(scale === 1 ? {} : { scale }),
		...(typeof extractInput.note === 'string' && extractInput.note.trim().length > 0 ? { note: extractInput.note.trim().slice(0, 200) } : {})
	}
	const enabled = input.enabled !== false
	if (kind === 'volc') {
		const source = input.source !== null && typeof input.source === 'object' ? input.source : {}
		const accessKeyRef = String(source.accessKeyRef ?? 'VOLC_ACCESS_KEY').trim().toUpperCase()
		const secretKeyRef = String(source.secretKeyRef ?? 'VOLC_SECRET_KEY').trim().toUpperCase()
		for (const ref of [accessKeyRef, secretKeyRef]) {
			if (!SECRET_REF_PATTERN.test(ref)) throw new Error(`凭证引用 "${ref}" 只能是大写字母、数字和下划线`)
		}
		return {
			id,
			label,
			currency,
			kind,
			enabled,
			refreshSeconds,
			extract: { ...extract, path: extract.path.length > 0 ? extract.path : 'Result.AvailableBalance' },
			source: { accessKeyRef, secretKeyRef }
		}
	}
	const sourceInput = input.source !== null && typeof input.source === 'object' ? input.source : {}
	const url = String(sourceInput.url ?? '').trim()
	let parsedUrl
	try {
		parsedUrl = new URL(url)
	} catch {
		throw new Error('请求地址必须是完整的 http(s) URL')
	}
	if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') throw new Error('请求地址只支持 http(s)')
	guardUpstreamUrl(parsedUrl)
	const method = String(sourceInput.method ?? 'GET').toUpperCase()
	if (!METHODS.has(method)) throw new Error('请求方法只支持 GET / POST / PUT / PATCH')
	const rawHeaders = Array.isArray(sourceInput.headers) ? sourceInput.headers : []
	if (rawHeaders.length > 20) throw new Error('自定义请求头最多 20 条')
	const headers = []
	for (const entry of rawHeaders) {
		const headerName = String(entry?.name ?? '').trim()
		const headerValue = String(entry?.value ?? '')
		if (headerName.length === 0 && headerValue.length === 0) continue
		if (!HEADER_NAME_PATTERN.test(headerName)) throw new Error(`请求头名称 "${headerName}" 不合法`)
		if (headerValue.length > 2000) throw new Error(`请求头 "${headerName}" 的值过长`)
		headers.push({ name: headerName, value: headerValue })
	}
	const authInput = sourceInput.auth !== null && typeof sourceInput.auth === 'object' ? sourceInput.auth : {}
	const authKind = String(authInput.kind ?? (headers.length > 0 ? 'none' : 'bearer'))
	if (!AUTH_KINDS.has(authKind)) throw new Error('鉴权方式不合法')
	const authRef = String(authInput.ref ?? '').trim().toUpperCase()
	if (authKind !== 'none') {
		if (!SECRET_REF_PATTERN.test(authRef)) throw new Error('凭证引用只能是大写字母、数字和下划线，例如 MY_PLATFORM_API_KEY')
	}
	const authName = String(authInput.name ?? '').trim().slice(0, 64)
	if (authKind === 'header' && authName.length === 0) throw new Error('放在请求头里时需要填写请求头名称')
	if (authKind === 'query' && authName.length === 0) throw new Error('放在查询参数里时需要填写参数名称')
	const body = typeof sourceInput.body === 'string' && sourceInput.body.length > 0 ? sourceInput.body.slice(0, 16 * 1024) : ''
	return {
		id,
		label,
		currency,
		kind,
		enabled,
		refreshSeconds,
		extract,
		source: {
			url,
			method,
			...(headers.length > 0 ? { headers } : {}),
			...(body.length > 0 ? { body } : {}),
			auth: { kind: authKind, ...(authKind === 'none' ? {} : { ref: authRef }), ...(authName.length > 0 ? { name: authName } : {}) }
		}
	}
}

/** Preset rows offered by the "添加平台" form. */
function presets() {
	return [
		{
			id: 'deepseek',
			label: 'DeepSeek',
			currency: 'CNY',
			kind: 'http',
			enabled: true,
			refreshSeconds: 300,
			extract: { path: 'balance_infos[0].total_balance', currencyPath: 'balance_infos[0].currency', note: '官方余额接口；也可看 granted_balance / topped_up_balance' },
			source: { url: 'https://api.deepseek.com/user/balance', method: 'GET', auth: { kind: 'bearer', ref: 'DEEPSEEK_API_KEY' } }
		},
		{
			id: 'volcengine',
			label: '火山引擎',
			currency: 'CNY',
			kind: 'volc',
			enabled: true,
			refreshSeconds: 300,
			extract: { path: 'Result.AvailableBalance', note: '账单 QueryBalanceAcct 的可用余额 Cash/信用额度可在原始响应里看' },
			source: { accessKeyRef: 'VOLC_ACCESS_KEY', secretKeyRef: 'VOLC_SECRET_KEY' }
		}
	]
}

/** Resolve a credential ref into its value, or undefined when unset. */
async function resolveSecret(ctx, ref, overrides) {
	if (overrides !== undefined && overrides !== null && Object.hasOwn(overrides, ref)) {
		// A value typed into the form, for "测试取数" before anything is saved.
		const injected = overrides[ref]
		return typeof injected === 'string' && injected.length > 0 ? injected : undefined
	}
	if (typeof ctx.credentials?.resolve !== 'function') return undefined
	const resolved = await ctx.credentials.resolve(ref)
	if (resolved === undefined || resolved === null) return undefined
	if (typeof resolved === 'string') return resolved.length > 0 ? resolved : undefined
	const value = resolved.value
	return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Build the upstream request for one platform and reduce its body to an amount.
 * @param ctx - the host context (`credentials` service).
 * @param platform - a normalized platform row.
 * @param overrides - optional ref→value map used by the pre-save probe.
 */
async function fetchBalance(ctx, platform, overrides) {
	if (platform.kind === 'volc') {
		const accessKey = await resolveSecret(ctx, platform.source.accessKeyRef, overrides)
		const secretKey = await resolveSecret(ctx, platform.source.secretKeyRef, overrides)
		const absent = []
		if (accessKey === undefined) absent.push(platform.source.accessKeyRef)
		if (secretKey === undefined) absent.push(platform.source.secretKeyRef)
		if (absent.length > 0) {
			return { skipped: true, error: '未配置火山引擎 AK/SK，缺少：' + absent.join('、') }
		}
		const body = await volcQueryBalance(accessKey, secretKey)
		return finish(platform, body, 200)
	}
	const source = platform.source
	const headers = {}
	for (const header of source.headers ?? []) headers[header.name] = header.value
	let url = source.url
	const auth = source.auth ?? { kind: 'none' }
	if (auth.kind !== 'none') {
		const secret = await resolveSecret(ctx, auth.ref, overrides)
		if (secret === undefined) {
			return { skipped: true, error: `未配置凭证 ${String(auth.ref)}` }
		}
		if (auth.kind === 'bearer') headers.authorization = `Bearer ${secret}`
		else if (auth.kind === 'header') headers[auth.name] = secret
		else if (auth.kind === 'query') {
			const withQuery = new URL(url)
			withQuery.searchParams.set(auth.name, secret)
			url = withQuery.toString()
		}
	}
	const init = {
		method: source.method,
		headers: { accept: 'application/json', ...headers },
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
	}
	if (source.body !== undefined && source.body.length > 0) {
		init.body = source.body
		if (init.headers['content-type'] === undefined) init.headers['content-type'] = 'application/json'
	}
	const response = await fetch(url, init)
	const text = await readTextBody(response, MAX_UPSTREAM_BYTES)
	let body
	try {
		body = JSON.parse(text)
	} catch {
		body = undefined
	}
	if (!response.ok) {
		throw new Error(`上游返回 ${String(response.status)}：${text.slice(0, 200)}`)
	}
	return finish(platform, body, response.status, text)
}

/** Reduce one upstream body to the panel's account row. */
function finish(platform, body, status, text) {
	const raw = readPath(body, platform.extract.path)
	const currency = platform.extract.currencyPath === undefined
		? platform.currency
		: String(readPath(body, platform.extract.currencyPath) ?? platform.currency).slice(0, 8)
	const scale = platform.extract.scale ?? 1
	const previewOf = () =>
		typeof text === 'string' && text.length > 0 ? text.slice(0, 300) : JSON.stringify(body ?? null)?.slice(0, 300) ?? ''
	const amount = toAmount(raw)
	if (amount === undefined) {
		const preview = previewOf()
		return {
			skipped: false,
			error: `在响应里找不到 ${platform.extract.path || '(根)'}，原始响应：${preview}`,
			preview
		}
	}
	// `subtractPath` turns a credit-limit API into a remaining balance:
	// OpenRouter reports total_credits and total_usage, not what is left.
	let net = amount
	const subtractPath = platform.extract.subtractPath
	if (subtractPath !== undefined && subtractPath.length > 0) {
		const used = toAmount(readPath(body, subtractPath))
		if (used === undefined) {
			const preview = previewOf()
			return {
				skipped: false,
				error: `在响应里找不到扣除字段 ${subtractPath}，原始响应：${preview}`,
				preview
			}
		}
		net = amount - used
	}
	return {
		skipped: false,
		value: scale === 1 ? net : net / scale,
		currency,
		status
	}
}

/** The plugin's persisted state file. */
function statePath() {
	const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
	return join(home, 'balance-hub', 'platforms.json')
}

/** Read the platform list; a missing or unreadable file is an empty list. */
async function loadState() {
	let text
	try {
		text = await readFile(statePath(), 'utf8')
	} catch {
		return { version: 1, platforms: [] }
	}
	let parsed
	try {
		parsed = JSON.parse(text)
	} catch {
		return { version: 1, platforms: [] }
	}
	const platforms = Array.isArray(parsed?.platforms) ? parsed.platforms : []
	const normalized = []
	for (const platform of platforms) {
		try {
			normalized.push(normalizePlatform(platform))
		} catch {
			// A hand-edited row that no longer validates is dropped, not fatal.
		}
	}
	return { version: 1, platforms: normalized }
}

/** Write the platform list atomically, so a crash cannot truncate it. */
async function saveState(state) {
	const target = statePath()
	await mkdir(dirname(target), { recursive: true })
	const temp = `${target}.${String(process.pid)}.tmp`
	await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
	await rename(temp, target)
}

function sendJson(res, status, body) {
	const payload = JSON.stringify(body)
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store'
	})
	res.end(payload)
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '[::1]'])

function isLoopback(hostname) {
	if (LOOPBACK_HOSTS.has(hostname)) return true
	return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
}

/**
 * Same-origin fence, copied in spirit from the in-box usage plugin: the Host
 * header must be loopback (or the listener's own bind address), a cross-site
 * fetch is refused, and a supplied Origin must match the Host authority. A
 * balance route that answers any caller would be a credential oracle.
 */
function isTrustedRequest(req, bindHost) {
	const host = req.headers.host
	if (typeof host !== 'string' || host.length === 0) return false
	const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
	if (!isLoopback(hostname)) {
		const bind = typeof bindHost === 'string' ? bindHost : undefined
		if (bind === undefined || bind.length === 0) return false
		const bindName = bind.startsWith('[') ? bind.slice(0, bind.indexOf(']') + 1) : bind.split(':')[0]
		if (hostname !== bindName) return false
	}
	if (req.headers['sec-fetch-site'] === 'cross-site') return false
	const origin = req.headers.origin
	if (typeof origin === 'string' && origin.length > 0 && origin !== 'null') {
		let originHost
		try {
			originHost = new URL(origin).host
		} catch {
			return false
		}
		if (originHost !== host) return false
	}
	return true
}

/** Read a bounded JSON request body. */
async function readJsonBody(req) {
	const chunks = []
	let size = 0
	for await (const chunk of req) {
		size += chunk.length
		if (size > MAX_REQUEST_BYTES) throw new Error('请求体过大')
		chunks.push(chunk)
	}
	if (size === 0) return {}
	const text = Buffer.concat(chunks).toString('utf8')
	const parsed = JSON.parse(text)
	if (parsed === null || typeof parsed !== 'object') throw new Error('请求体必须是 JSON 对象')
	return parsed
}

/** Every credential ref the given platforms read. */
function secretRefsOf(platforms) {
	const refs = new Set()
	for (const platform of platforms) {
		if (platform.kind === 'volc') {
			refs.add(platform.source.accessKeyRef)
			refs.add(platform.source.secretKeyRef)
			continue
		}
		const auth = platform.source.auth
		if (auth !== undefined && auth.kind !== 'none' && typeof auth.ref === 'string') refs.add(auth.ref)
	}
	return refs
}

/**
 * Fixed-window limiter for the probe route, so one stuck form cannot hammer
 * an upstream (or burn an API quota) with repeated test clicks.
 * @param limit - allowed calls per window.
 * @param windowMs - window length in milliseconds.
 */
function createRateLimiter(limit, windowMs) {
	let starts = []
	return {
		take(now = Date.now()) {
			starts = starts.filter((start) => now - start < windowMs)
			if (starts.length >= limit) return false
			starts.push(now)
			return true
		}
	}
}

function apply(ctx) {
	/** Last successful (or failed) reading per platform id. */
	const readings = new Map()
	/** In-flight fetch per platform id, so concurrent polls share one request. */
	const inFlight = new Map()
	/** The platform list, loaded once and mutated by the route. */
	let statePromise
	/** Serialize writes so two forms cannot interleave. */
	let writeChain = Promise.resolve()
	/**
	 * Queue one write. A rejected write must not poison the queue — otherwise a
	 * single bad form makes every later save fail forever.
	 */
	const withWrite = (task) => {
		const run = writeChain.then(task, task)
		writeChain = run.then(
			() => undefined,
			() => undefined
		)
		return run
	}
	/** Shared by every probe click in this process. */
	const probeLimiter = createRateLimiter(30, 60_000)

	const state = () => {
		statePromise ??= loadState()
		return statePromise
	}

	const publicPlatform = (platform) => ({
		id: platform.id,
		label: platform.label,
		currency: platform.currency,
		kind: platform.kind,
		enabled: platform.enabled,
		refreshSeconds: platform.refreshSeconds,
		extract: platform.extract,
		source: platform.kind === 'volc'
			? { accessKeyRef: platform.source.accessKeyRef, secretKeyRef: platform.source.secretKeyRef }
			: {
					url: platform.source.url,
					method: platform.source.method,
					headers: platform.source.headers ?? [],
					body: platform.source.body ?? '',
					auth: platform.source.auth ?? { kind: 'none' }
				}
	})

	/** Whether a platform's credential is present, without learning its value. */
	const configuredOf = async (platform) => {
		const refs = platform.kind === 'volc'
			? [platform.source.accessKeyRef, platform.source.secretKeyRef]
			: platform.source.auth?.kind && platform.source.auth.kind !== 'none'
				? [platform.source.auth.ref]
				: []
		const flags = []
		for (const ref of refs) flags.push({ ref, configured: (await resolveSecret(ctx, ref)) !== undefined })
		return flags
	}

	const startFetch = (platform) => {
		const existing = inFlight.get(platform.id)
		if (existing !== undefined) return existing
		const startedAt = Date.now()
		const task = (async () => {
			try {
				const result = await fetchBalance(ctx, platform)
				readings.set(platform.id, { ...result, id: platform.id, fetchedAt: startedAt })
			} catch (error) {
				readings.set(platform.id, {
					id: platform.id,
					fetchedAt: startedAt,
					error: error instanceof Error ? error.message : String(error)
				})
			} finally {
				inFlight.delete(platform.id)
			}
		})()
		inFlight.set(platform.id, task)
		return task
	}

	const ensureFresh = (platform) => {
		const reading = readings.get(platform.id)
		const stale = reading === undefined || Date.now() - reading.fetchedAt > platform.refreshSeconds * 1000
		if (stale && !inFlight.has(platform.id)) void startFetch(platform)
		return reading
	}

	const snapshot = async () => {
		const current = await state()
		const rows = []
		for (const platform of current.platforms) {
			if (!platform.enabled) continue
			const reading = ensureFresh(platform)
			rows.push({
				platform: publicPlatform(platform),
				pending: inFlight.has(platform.id),
				credentials: await configuredOf(platform),
				...(reading === undefined
					? {}
					: {
							value: reading.value,
							currency: reading.currency,
							fetchedAt: reading.fetchedAt,
							...(reading.error === undefined ? {} : { error: reading.error }),
							...(reading.skipped === true ? { skipped: true } : {})
						})
			})
		}
		return {
			version: VERSION,
			platforms: current.platforms.map(publicPlatform),
			rows,
			presets: presets()
		}
	}

	ctx.effect(
		() =>
			ctx.webServer.register({
				kind: 'prefix',
				path: ROUTE_PREFIX,
				handler: async (req, res) => {
					if (!isTrustedRequest(req, ctx.webServer?.host)) {
						sendJson(res, 403, { error: 'forbidden' })
						return
					}
					const url = new URL(req.url ?? '/', 'http://localhost')
					const route = url.pathname.slice(ROUTE_PREFIX.length) || '/'
					try {
						if (req.method === 'GET' && route === '/state') {
							sendJson(res, 200, await snapshot())
							return
						}
						if (req.method === 'POST' && route === '/refresh') {
							const body = await readJsonBody(req)
							const current = await state()
							const target = typeof body.id === 'string' ? current.platforms.find((platform) => platform.id === body.id) : undefined
							if (target !== undefined) {
								readings.delete(target.id)
								await startFetch(target)
							} else {
								for (const platform of current.platforms) {
									if (!platform.enabled) continue
									readings.delete(platform.id)
									void startFetch(platform)
								}
							}
							sendJson(res, 200, await snapshot())
							return
						}
						if (req.method === 'POST' && route === '/probe') {
							const body = await readJsonBody(req)
							if (!probeLimiter.take()) {
								sendJson(res, 429, { error: '测试太频繁，请一分钟后再试' })
								return
							}
							const draft = normalizePlatform({ ...body.platform, id: body.platform?.id ?? 'probe' })
							const overrides = body.secrets !== null && typeof body.secrets === 'object' ? body.secrets : undefined
							try {
								const result = await fetchBalance(ctx, draft, overrides)
								sendJson(res, 200, {
									ok: result.error === undefined,
									value: result.value,
									currency: result.currency,
									error: result.error,
									preview: result.preview
								})
							} catch (error) {
								sendJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) })
							}
							return
						}
						if (req.method === 'POST' && route === '/platforms') {
							const body = await readJsonBody(req)
							const platform = normalizePlatform(body.platform)
							await withWrite(async () => {
								const current = await state()
								const next = current.platforms.filter((entry) => entry.id !== platform.id)
								next.push(platform)
								const saved = { version: 1, platforms: next }
								await saveState(saved)
								statePromise = Promise.resolve(saved)
								readings.delete(platform.id)
							})
							void startFetch(platform)
							sendJson(res, 200, await snapshot())
							return
						}
						if (req.method === 'POST' && route === '/platforms/delete') {
							const body = await readJsonBody(req)
							const id = String(body.id ?? '')
							await withWrite(async () => {
								const current = await state()
								const saved = { version: 1, platforms: current.platforms.filter((entry) => entry.id !== id) }
								await saveState(saved)
								statePromise = Promise.resolve(saved)
								readings.delete(id)
							})
							sendJson(res, 200, await snapshot())
							return
						}
						if (req.method === 'POST' && route === '/secret') {
							const body = await readJsonBody(req)
							const ref = String(body.ref ?? '').trim().toUpperCase()
							if (!SECRET_REF_PATTERN.test(ref)) {
								sendJson(res, 400, { error: '凭证引用只能是大写字母、数字和下划线' })
								return
							}
							// Only refs a platform actually asks for. Without this fence the route
							// is a generic writer into .credentials.yaml, and one same-origin page
							// could overwrite any secret the harness owns.
							const known = secretRefsOf((await state()).platforms)
							if (!known.has(ref)) {
								sendJson(res, 400, { error: `${ref} 还没有被任何平台引用，请先保存平台再填凭证` })
								return
							}
							const value = typeof body.value === 'string' ? body.value.trim() : ''
							if (body.clear === true) await ctx.credentials.unset(ref)
							else if (value.length > 0) await ctx.credentials.set(ref, value)
							// A blank value means "leave the stored credential alone": the panel
							// never echoes secrets back, so blank is the normal state of the field.
							readings.clear()
							sendJson(res, 200, await snapshot())
							return
						}
						sendJson(res, 404, { error: 'not found' })
					} catch (error) {
						sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
					}
				}
			}),
		'balance-hub: /api/balance-hub route'
	)
}

export { apply }

/** Pure helpers, exported for the test suite only; not part of the plugin API. */
export const internal = {
	tokenizePath,
	readPath,
	toAmount,
	normalizePlatform,
	guardUpstreamUrl,
	isPrivateHost,
	isTrustedRequest,
	secretRefsOf,
	createRateLimiter,
	readTextBody,
	finish,
	presets,
	VERSION
}
