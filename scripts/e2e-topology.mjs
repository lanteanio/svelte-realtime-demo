export async function startProjectReplicas(project, replicaCount, { freePort, startApp }) {
	const count = project === 'cluster' || project === 'diagnostics' || project === 'admission' || project === 'board-hour' ? replicaCount : 1
	const origins = []
	for (let index = 0; index < count; index++) {
		const port = await freePort()
		const origin = (await startApp(port)) ?? `http://127.0.0.1:${port}`
		origins.push(origin)
	}
	// Empty targets override ambient values from a previous, larger topology.
	return Object.fromEntries(['BASE_URL', 'INSTANCE_B', 'INSTANCE_C', 'INSTANCE_D'].map((name, index) => [
		name, origins[index] ?? ''
	]))
}
