// realtime-allow-public -- shared online counts and the public push recipient list.
import { live } from 'svelte-realtime/server'
import { galleryPresence } from '$lib/server/redis'
import { readRedisSnapshot } from '$lib/server/redis-snapshot'
import { TOPICS } from '$lib/server/topics'

function initial(kind) {
	return readRedisSnapshot(() => galleryPresence.initial(kind))
}

export const onlineCount = live.stream(TOPICS.onlineCount, () => initial('online'), {
	merge: 'set', ...galleryPresence.options('online')
})

export const boardCounts = live.stream(TOPICS.boardCounts, () => initial('boards'), {
	merge: 'crud', key: 'id', ...galleryPresence.options('boards')
})

export const recipients = live.stream(TOPICS.galleryRecipients, () => initial('recipients'), {
	merge: 'set', ...galleryPresence.options('recipients')
})
