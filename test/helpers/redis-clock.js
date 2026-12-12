// Deadlines and key expiry use the Redis host's wall clock. It can
// disagree with Node's clock, especially in a virtual machine.
export async function redisTime(client) {
	const [seconds, micros] = await client.time()
	return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000)
}
