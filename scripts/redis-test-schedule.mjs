/** Split Redis tests by whether they require exclusive observation of Redis. */
export function partitionRedisTestFiles(files) {
	const ordinary = []
	const monitor = []
	for (const file of files) {
		if (file.endsWith('.monitor.test.js')) monitor.push(file)
		else ordinary.push(file)
	}
	return { ordinary, monitor }
}

/** Run ordinary tests concurrently, then each exclusive monitor test in its own process. */
export async function runRedisTestPhases(files, run) {
	const { ordinary, monitor } = partitionRedisTestFiles(files)
	if (ordinary.length > 0) {
		const status = await run(ordinary)
		if (status !== 0) return status
	}
	for (const file of monitor) {
		const status = await run([file])
		if (status !== 0) return status
	}
	return 0
}
