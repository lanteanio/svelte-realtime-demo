import { documents } from '$lib/server/redis'

// An unavailable Redis leaves the sync exchange to retry on recovery.
export async function load() {
	return { generation: await documents.generation('collab-editor').catch(() => '') }
}
