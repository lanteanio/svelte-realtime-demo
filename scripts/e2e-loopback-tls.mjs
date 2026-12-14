import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'

function derLength(length) {
	if (length < 0x80) return Buffer.from([length])
	const bytes = []
	let n = length
	while (n > 0) {
		bytes.unshift(n & 0xff)
		n >>= 8
	}
	return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag, content) {
	const body = Buffer.isBuffer(content) ? content : Buffer.concat(content)
	return Buffer.concat([Buffer.from([tag]), derLength(body.length), body])
}

function derSequence(items) {
	return derTag(0x30, items)
}

function derSet(items) {
	return derTag(0x31, items)
}

function derInteger(bytes) {
	let buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from([bytes])
	let i = 0
	while (i < buf.length - 1 && buf[i] === 0 && (buf[i + 1] & 0x80) === 0) i++
	buf = buf.subarray(i)
	if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0]), buf])
	return derTag(0x02, buf)
}

function derBitString(bytes) {
	return derTag(0x03, Buffer.concat([Buffer.from([0]), bytes]))
}

function derOctetString(bytes) {
	return derTag(0x04, bytes)
}

function derOid(oid) {
	const parts = oid.split('.').map(Number)
	const out = [parts[0] * 40 + parts[1]]
	for (let i = 2; i < parts.length; i++) {
		let value = parts[i]
		const encoded = [value & 0x7f]
		value >>= 7
		while (value > 0) {
			encoded.unshift((value & 0x7f) | 0x80)
			value >>= 7
		}
		out.push(...encoded)
	}
	return derTag(0x06, Buffer.from(out))
}

function derUtcTime(date) {
	const pad = (n) => String(n).padStart(2, '0')
	const str =
		pad(date.getUTCFullYear() % 100) +
		pad(date.getUTCMonth() + 1) +
		pad(date.getUTCDate()) +
		pad(date.getUTCHours()) +
		pad(date.getUTCMinutes()) +
		pad(date.getUTCSeconds()) +
		'Z'
	return derTag(0x17, Buffer.from(str, 'ascii'))
}

function toPem(label, der) {
	const b64 = der.toString('base64').replace(/.{1,64}/g, '$&\n').trimEnd()
	return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`
}

/**
 * Generate a self-signed ECDSA P-256 certificate valid for 127.0.0.1 and
 * localhost without depending on an external openssl binary.
 */
export function generateLoopbackCert() {
	const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
	const spki = publicKey.export({ type: 'spki', format: 'der' })
	const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

	// ecdsa-with-SHA256 (1.2.840.10045.4.3.2)
	const sigAlg = derSequence([derOid('1.2.840.10045.4.3.2')])
	const commonName = derSequence([
		derSet([derSequence([derOid('2.5.4.3'), derTag(0x0c, Buffer.from('127.0.0.1', 'utf8'))])])
	])

	const serial = randomBytes(16)
	serial[0] &= 0x7f
	serial[0] |= 0x01

	const now = Date.now()
	const notBefore = new Date(now - 60_000)
	const notAfter = new Date(now + 24 * 60 * 60 * 1000)

	// BasicConstraints: CA:TRUE so Node accepts it cleanly via NODE_EXTRA_CA_CERTS.
	const basicConstraints = derSequence([
		derOid('2.5.29.19'),
		Buffer.from([0x01, 0x01, 0xff]),
		derOctetString(derSequence([Buffer.from([0x01, 0x01, 0xff])]))
	])

	// SubjectAltName: IP 127.0.0.1 and DNS localhost.
	const san = derSequence([
		derOid('2.5.29.17'),
		derOctetString(derSequence([
			derTag(0x87, Buffer.from([127, 0, 0, 1])),
			derTag(0x82, Buffer.from('localhost', 'ascii'))
		]))
	])

	const tbs = derSequence([
		derTag(0xa0, derInteger(2)), // v3
		derInteger(serial),
		sigAlg,
		commonName,
		derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]),
		commonName,
		spki,
		derTag(0xa3, derSequence([basicConstraints, san]))
	])

	const signer = createSign('SHA256')
	signer.update(tbs)
	const signature = signer.sign(privateKey)
	const certDer = derSequence([tbs, sigAlg, derBitString(signature)])
	return { key: keyPem, cert: toPem('CERTIFICATE', certDer) }
}

/**
 * Start a loopback HTTPS + WSS terminator that forwards HTTP requests and
 * WebSocket upgrades to a local plain-HTTP app port.
 */
export async function startLoopbackTlsProxy(targetPort, certFilePath) {
	const { key, cert } = generateLoopbackCert()

	const openSockets = new Set()
	const server = https.createServer({ key, cert }, (req, res) => {
		const upstream = http.request({
			hostname: '127.0.0.1',
			port: targetPort,
			method: req.method,
			path: req.url,
			headers: { ...req.headers, 'x-forwarded-proto': 'https' }
		}, (upRes) => {
			res.writeHead(upRes.statusCode ?? 502, upRes.headers)
			upRes.on('error', () => {
				if (!res.destroyed) res.destroy()
			})
			upRes.pipe(res)
		})
		upstream.on('error', () => {
			if (!res.headersSent) {
				res.writeHead(502, { 'content-type': 'text/plain' })
				res.end('Bad Gateway')
			} else if (!res.destroyed) {
				res.destroy()
			}
		})
		res.on('close', () => {
			if (!res.writableEnded) upstream.destroy()
		})
		req.on('error', () => upstream.destroy())
		req.pipe(upstream)
	})

	server.on('connection', (socket) => {
		openSockets.add(socket)
		socket.once('close', () => openSockets.delete(socket))
	})

	server.on('upgrade', (req, clientSocket, head) => {
		openSockets.add(clientSocket)
		clientSocket.once('close', () => openSockets.delete(clientSocket))

		const upstream = net.connect(targetPort, '127.0.0.1')
		openSockets.add(upstream)
		upstream.once('close', () => openSockets.delete(upstream))

		const destroyBoth = () => {
			if (!clientSocket.destroyed) clientSocket.destroy()
			if (!upstream.destroyed) upstream.destroy()
		}
		clientSocket.on('error', destroyBoth)
		upstream.on('error', destroyBoth)
		// Only abort the peer on an errored close; clean EOF flows through
		// pipe() so buffered TLS bytes (such as 401/403 refusals or close
		// frames) flush cleanly to the client before shutdown.
		clientSocket.once('close', (hadError) => { if (hadError) destroyBoth() })
		upstream.once('close', (hadError) => { if (hadError) destroyBoth() })

		upstream.once('connect', () => {
			if (clientSocket.destroyed) {
				upstream.destroy()
				return
			}
			let headerText = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`
			for (let i = 0; i < req.rawHeaders.length; i += 2) {
				const name = req.rawHeaders[i]
				const value = req.rawHeaders[i + 1]
				if (name.toLowerCase() === 'x-forwarded-proto') continue
				headerText += `${name}: ${value}\r\n`
			}
			headerText += 'X-Forwarded-Proto: https\r\n\r\n'
			upstream.write(headerText)
			if (head && head.length > 0) upstream.write(head)
			upstream.pipe(clientSocket)
			clientSocket.pipe(upstream)
		})
	})

	await new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(0, '127.0.0.1', () => resolve(undefined))
	})
	const address = server.address()
	const port = typeof address === 'object' && address ? address.port : 0

	if (certFilePath) {
		try {
			await writeFile(certFilePath, cert, 'utf8')
		} catch (error) {
			await new Promise((resolve) => server.close(() => resolve(undefined)))
			throw error
		}
	}

	return {
		port,
		origin: `https://127.0.0.1:${port}`,
		cert,
		certFilePath,
		async close() {
			for (const socket of openSockets) socket.destroy()
			await new Promise((resolve) => server.close(() => resolve(undefined)))
			if (certFilePath) await rm(certFilePath, { force: true }).catch(() => {})
		}
	}
}
