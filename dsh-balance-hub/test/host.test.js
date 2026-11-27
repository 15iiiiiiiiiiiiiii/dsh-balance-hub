import assert from 'node:assert/strict'
import { test } from 'node:test'

import { internal } from '../lib/index.js'

const {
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
} = internal

const httpPlatform = (patch = {}) => ({
	id: 'demo',
	label: 'Demo',
	currency: 'CNY',
	kind: 'http',
	enabled: true,
	refreshSeconds: 300,
	extract: { path: 'data.balance' },
	source: { url: 'https://api.example.com/v1/balance', method: 'GET', auth: { kind: 'bearer', ref: 'DEMO_API_KEY' } },
	...patch
})

test('tokenizePath splits dots, indexes and quoted keys', () => {
	assert.deepEqual(tokenizePath('a.b[0].c'), ['a', 'b', '0', 'c'])
	assert.deepEqual(tokenizePath('data["odd.key"]'), ['data', 'odd.key'])
	assert.deepEqual(tokenizePath("data['x']"), ['data', 'x'])
	assert.deepEqual(tokenizePath('balance_infos[0].total_balance'), ['balance_infos', '0', 'total_balance'])
	assert.deepEqual(tokenizePath('a\\.b'), ['a.b'])
	assert.deepEqual(tokenizePath('a..b'), ['a', 'b'])
	assert.deepEqual(tokenizePath('a[b'), ['a', '[b'])
	assert.deepEqual(tokenizePath(''), [])
})

test('readPath walks objects, arrays and dotted keys', () => {
	const body = { data: { balance: '12.5' }, items: [{ amount: 3 }], odd: { 'a.b': 7 } }
	assert.equal(readPath(body, 'data.balance'), '12.5')
	assert.equal(readPath(body, 'items[0].amount'), 3)
	assert.equal(readPath(body, 'odd["a.b"]'), 7)
	assert.equal(readPath(body, ''), body)
	assert.equal(readPath(body, 'missing.deep'), undefined)
	assert.equal(readPath(body, 'data.balance.deeper'), undefined)
})

test('toAmount accepts numbers, numeric strings and thousands separators', () => {
	assert.equal(toAmount(12.5), 12.5)
	assert.equal(toAmount('1,234.50'), 1234.5)
	assert.equal(toAmount(' 42 '), 42)
	assert.equal(toAmount(''), undefined)
	assert.equal(toAmount('abc'), undefined)
	assert.equal(toAmount(true), undefined)
	assert.equal(toAmount(Number.NaN), undefined)
})

test('normalizePlatform rejects bad ids and unsafe URLs', () => {
	assert.throws(() => normalizePlatform(httpPlatform({ id: 'Demo' })), /小写字母/)
	assert.throws(() => normalizePlatform(httpPlatform({ id: '' })), /小写字母/)
	assert.throws(() => normalizePlatform(httpPlatform({ label: '' })), /平台名称/)
	assert.throws(
		() => normalizePlatform(httpPlatform({ source: { url: 'http://169.254.169.254/latest/meta-data', method: 'GET' } })),
		/元数据|链路本地/
	)
	assert.throws(() => normalizePlatform(httpPlatform({ source: { url: 'http://api.example.com/balance', method: 'GET' } })), /https/)
	assert.throws(() => normalizePlatform(httpPlatform({ source: { url: 'ftp://api.example.com/x', method: 'GET' } })), /http\(s\)/)
	assert.throws(() => normalizePlatform(httpPlatform({ source: { url: 'https://a.com', method: 'DELETE' } })), /GET \/ POST/)
	assert.throws(
		() => normalizePlatform(httpPlatform({ source: { url: 'https://a.com', method: 'GET', auth: { kind: 'bearer', ref: 'bad-ref' } } })),
		/大写字母/
	)
})

test('normalizePlatform keeps subtractPath, scale and clamps refresh', () => {
	const platform = normalizePlatform(
		httpPlatform({
			refreshSeconds: 1,
			extract: { path: 'data.total', subtractPath: 'data.used', scale: 100 }
		})
	)
	assert.equal(platform.refreshSeconds, 20)
	assert.equal(platform.extract.subtractPath, 'data.used')
	assert.equal(platform.extract.scale, 100)
	const clamped = normalizePlatform(httpPlatform({ refreshSeconds: 999999 }))
	assert.equal(clamped.refreshSeconds, 86400)
	const defaulted = normalizePlatform(httpPlatform({ refreshSeconds: 'abc' }))
	assert.equal(defaulted.refreshSeconds, 300)
})

test('normalizePlatform allows plain http only on private hosts', () => {
	assert.equal(normalizePlatform(httpPlatform({ source: { url: 'http://127.0.0.1:3000/api/balance', method: 'GET', auth: { kind: 'none' } } })).source.url, 'http://127.0.0.1:3000/api/balance')
	assert.equal(normalizePlatform(httpPlatform({ source: { url: 'http://192.168.1.9:8080/balance', method: 'GET', auth: { kind: 'none' } } })).source.method, 'GET')
	assert.equal(isPrivateHost('10.1.2.3'), true)
	assert.equal(isPrivateHost('172.20.0.5'), true)
	assert.equal(isPrivateHost('172.32.0.5'), false)
	assert.equal(isPrivateHost('[fd00::1]'), true)
	assert.equal(isPrivateHost('api.example.com'), false)
})

test('guardUpstreamUrl blocks cloud metadata endpoints', () => {
	assert.throws(() => guardUpstreamUrl(new URL('https://169.254.169.254/x')), /元数据|链路本地/)
	assert.throws(() => guardUpstreamUrl(new URL('https://metadata.google.internal/x')), /元数据/)
	assert.throws(() => guardUpstreamUrl(new URL('https://100.100.100.200/x')), /元数据/)
	assert.equal(guardUpstreamUrl(new URL('https://api.deepseek.com/user/balance')).host, 'api.deepseek.com')
})

test('finish subtracts subtractPath before scaling', () => {
	const body = { data: { total: 25, used: 5, currency: 'USD' } }
	const platform = normalizePlatform(httpPlatform({ extract: { path: 'data.total', subtractPath: 'data.used', currencyPath: 'data.currency' } }))
	const row = finish(platform, body, 200, JSON.stringify(body))
	assert.equal(row.value, 20)
	assert.equal(row.currency, 'USD')
	assert.equal(row.error, undefined)

	const scaled = normalizePlatform(httpPlatform({ extract: { path: 'data.total', scale: 100 } }))
	assert.equal(finish(scaled, body, 200, '').value, 0.25)

	const missing = finish(platform, { data: { total: 25 } }, 200, '{"data":{"total":25}}')
	assert.match(missing.error, /扣除字段/)
})

test('finish reports the missing path and keeps a preview', () => {
	const platform = normalizePlatform(httpPlatform())
	const row = finish(platform, { ok: true }, 200, '{"ok":true}')
	assert.match(row.error, /data\.balance/)
	assert.equal(row.preview, '{"ok":true}')
})

test('isTrustedRequest enforces the same-origin fence', () => {
	const trusted = { headers: { host: '127.0.0.1:43129', 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:43129' } }
	assert.equal(isTrustedRequest(trusted, '127.0.0.1'), true)
	assert.equal(isTrustedRequest({ headers: { host: '127.0.0.1:43129' } }, '127.0.0.1'), true)
	assert.equal(isTrustedRequest({ headers: { host: 'evil.example.com' } }, '127.0.0.1'), false)
	assert.equal(isTrustedRequest({ headers: { host: '127.0.0.1:43129', 'sec-fetch-site': 'cross-site' } }, '127.0.0.1'), false)
	assert.equal(isTrustedRequest({ headers: { host: '127.0.0.1:43129', origin: 'http://evil.example.com' } }, '127.0.0.1'), false)
	assert.equal(isTrustedRequest({ headers: {} }, '127.0.0.1'), false)
	assert.equal(isTrustedRequest({ headers: { host: '192.168.0.9:43129' } }, '192.168.0.9'), true)
	assert.equal(isTrustedRequest({ headers: { host: '192.168.0.9:43129' } }, '127.0.0.1'), false)
})

test('secretRefsOf collects only refs a platform reads', () => {
	const platforms = [
		normalizePlatform(httpPlatform()),
		normalizePlatform(
			httpPlatform({
				id: 'volc',
				label: 'Volc',
				kind: 'volc',
				extract: { path: 'Result.AvailableBalance' },
				source: { accessKeyRef: 'VOLC_ACCESS_KEY', secretKeyRef: 'VOLC_SECRET_KEY' }
			})
		),
		normalizePlatform(httpPlatform({ id: 'open', label: 'Open', source: { url: 'https://x.dev/b', method: 'GET', auth: { kind: 'none' } } }))
	]
	assert.deepEqual([...secretRefsOf(platforms)].sort(), ['DEMO_API_KEY', 'VOLC_ACCESS_KEY', 'VOLC_SECRET_KEY'])
	assert.equal(secretRefsOf([]).size, 0)
})

test('createRateLimiter counts inside the window only', () => {
	const limiter = createRateLimiter(2, 1000)
	assert.equal(limiter.take(0), true)
	assert.equal(limiter.take(100), true)
	assert.equal(limiter.take(200), false)
	assert.equal(limiter.take(1200), true)
})

test('readTextBody stops at the byte cap', async () => {
	const body = 'x'.repeat(5000)
	const response = new Response(body)
	const text = await readTextBody(response, 128)
	assert.equal(text.length, 128)
	assert.equal(await readTextBody(new Response(body), 10_000), body)
	assert.equal(await readTextBody(new Response(''), 10), '')
})

test('presets cover the two built-in providers', () => {
	const ids = presets().map((preset) => preset.id)
	assert.deepEqual(ids, ['deepseek', 'volcengine'])
	assert.equal(presets()[0].extract.path, 'balance_infos[0].total_balance')
})

test('VERSION is read from package.json', () => {
	assert.match(VERSION, /^\d+\.\d+\.\d+$/)
})
