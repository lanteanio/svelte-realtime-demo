import { createHash, createHmac, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'

// An enumerable symbol survives adapter object spreads without appearing in JSON.
const sourceKey = Symbol.for('demo.rpc-source-budget')
// Four workers x 80 live sockets per address x (11 cold-load calls + one spare).
export const RPC_SOURCE_BUDGET = Object.freeze({ points: 3840, interval: 10_000 })

function addressBucket(address) {
	if (isIP(address) !== 6) return isIP(address) === 4 ? address : 'unknown'
	const canonical = new URL(`http://[${address.split('%', 1)[0]}]/`).hostname.slice(1, -1)
	const [left, right] = canonical.split('::')
	const start = left ? left.split(':') : []
	const end = right ? right.split(':') : []
	const words = right === undefined ? start : [...start, ...Array(8 - start.length - end.length).fill('0'), ...end]
	if (words.slice(0, 5).every(word => parseInt(word, 16) === 0) && parseInt(words[5], 16) === 65535) {
		const high = parseInt(words[6], 16)
		const low = parseInt(words[7], 16)
		return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`
	}
	return words.slice(0, 4).map(word => parseInt(word, 16).toString(16)).join(':')
}

// The limiter consumes this same principal that the forget store purges.
export const identifiedRpcBudgetKey = (userId) => `user:${userId}`

export function sourceAddressBucket(address, policy = process.env) {
	// Both HTTP and WS receive the adapter-resolved peer. A forwarded address
	// without an explicit trusted-proxy allowlist cannot identify a source.
	const usesProxy = !!policy.ADDRESS_HEADER || policy.PROXY_PROTOCOL === 'true' || policy.PROXY_PROTOCOL === '1'
	const peer = usesProxy && !policy.TRUSTED_PROXIES?.trim() ? '' : address ?? ''
	return addressBucket(peer)
}

/** Read the deployment key on each new connection or issuance so every worker
 * also observes key loss or rotation. The Redis client never receives an IP. */
export async function sourceDigest(client, key, address, policy = process.env) {
	const source = sourceAddressBucket(address, policy)
	let secret = await client.get(key)
	if (secret === null) {
		await client.set(key, randomBytes(32).toString('hex'), 'NX')
		secret = await client.get(key)
	}
	if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/.test(secret)) throw new Error('Source credential unavailable')
	return createHmac('sha256', Buffer.from(secret, 'hex')).update(source).digest('hex')
}

export function attachSourceDigest(identity, digest) {
	Object.defineProperty(identity, sourceKey, { value: digest, enumerable: true, writable: false, configurable: true })
	return identity
}

export function sourceDigestOf(userData) {
	const digest = userData?.[sourceKey]
	return typeof digest === 'string' && digest.length > 0 ? digest : null
}

/**
 * Derive a deterministic non-zero version-5-shaped UUID (SHA-256 with version
 * 5 and RFC 4122 variant bits) from a peer source digest so anonymous sockets
 * share one UUID-typed storage quota across reconnects without colliding with
 * random v4 visitor IDs or the detached zero UUID.
 */
export function anonymousSourceUuid(digest, namespace = 'anonymous-source') {
	if (typeof digest !== 'string' || !digest) throw new TypeError('Source digest required')
	const bytes = createHash('sha256').update(`${namespace}:${digest}`).digest().subarray(0, 16)
	bytes[6] = (bytes[6] & 0x0f) | 0x50
	bytes[8] = (bytes[8] & 0x3f) | 0x80
	const hex = bytes.toString('hex')
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function anonymousRpcIdentity(identity, digest) {
	return attachSourceDigest({ ...identity, anonymous: true }, digest)
}

export function rpcBudgetKey(ws) {
	const user = ws.getUserData?.()
	if (user?.anonymous !== true && user?.id) return identifiedRpcBudgetKey(user.id)
	return 'anonymous:' + (user?.[sourceKey] ?? 'unavailable')
}

export function rpcSourceBudgetKey(ws) {
	return 'source:' + (sourceDigestOf(ws.getUserData?.()) ?? 'unavailable')
}
