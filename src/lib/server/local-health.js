/**
 * Process-local health listener for Docker.
 *
 * Production replicas share host:443 with SO_REUSEPORT, so an HTTPS probe to
 * 127.0.0.1 can be answered by a healthy sibling. A Unix socket lives in the
 * container filesystem and proves this exact Node process is responsive.
 *
 * In worker-thread mode each worker binds its own thread-qualified socket path
 * (`<path>.w<threadId>`) so sibling workers never unlink or clobber each other.
 */

import http from 'node:http'
import { rm } from 'node:fs/promises'
import { isMainThread, threadId } from 'node:worker_threads'
import { checkLiveness, checkReadiness } from '$lib/server/readiness'

/**
 * Resolve the Unix socket path owned by this thread/process.
 *
 * @param {string | undefined} basePath
 * @param {{ mainThread?: boolean, workerThreadId?: number }} [context]
 * @returns {string | null}
 */
export function resolveLocalHealthSocketPath(
	basePath = process.env.LOCAL_HEALTH_SOCKET,
	{ mainThread = isMainThread, workerThreadId = threadId } = {}
) {
	if (!basePath) return null
	return mainThread ? basePath : `${basePath}.w${workerThreadId}`
}

let server = null
/** @type {string | null} */
let activeSocketPath = null

export async function startLocalHealthServer() {
	const socketPath = resolveLocalHealthSocketPath()
	if (!socketPath || server) return
	await rm(socketPath, { force: true })

	server = http.createServer(async (request, response) => {
		const isHead = request.method === 'HEAD'
		if (request.url === '/healthz') {
			const body = JSON.stringify(checkLiveness())
			response.writeHead(200, {
				'content-type': 'application/json; charset=utf-8',
				'cache-control': 'no-store',
				'content-length': Buffer.byteLength(body)
			})
			response.end(isHead ? undefined : body)
			return
		}
		if (request.url !== '/readyz') {
			response.writeHead(404).end()
			return
		}

		const readiness = await checkReadiness()
		const body = JSON.stringify(readiness)
		response.writeHead(readiness.status === 'ok' ? 200 : 503, {
			'content-type': 'application/json; charset=utf-8',
			'cache-control': 'no-store',
			'content-length': Buffer.byteLength(body)
		})
		response.end(isHead ? undefined : body)
	})

	await new Promise((resolve, reject) => {
		const onError = (error) => {
			server = null
			activeSocketPath = null
			reject(error)
		}
		server.once('error', onError)
		server.listen(socketPath, () => {
			server.off('error', onError)
			activeSocketPath = socketPath
			resolve()
		})
	})
}

export async function stopLocalHealthServer() {
	const current = server
	const ownedPath = activeSocketPath
	server = null
	activeSocketPath = null
	if (current) {
		await new Promise((resolve) => current.close(() => resolve()))
	}
	if (ownedPath) await rm(ownedPath, { force: true }).catch(() => {})
}
