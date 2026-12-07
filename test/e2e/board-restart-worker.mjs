// The Playwright worker owns this extra replica. If the runner goes away
// mid-test, losing the IPC connection also shuts down the child.
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

process.once('disconnect', () => {
	setTimeout(() => process.exit(1), 5000).unref()
	process.kill(process.pid, 'SIGTERM')
})
if (!process.connected) process.exit(1)
await import(pathToFileURL(resolve(process.argv[2])).href)
if (process.connected && typeof process.send === 'function') process.send('board-worker-loaded')
