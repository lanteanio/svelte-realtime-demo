// realtime-allow-public -- shared online counts and the public push recipient list.
import { live } from 'svelte-realtime/server'
import { galleryPresence } from '$lib/server/redis'
import { TOPICS } from '$lib/server/topics'

export const onlineCount = live.stream(TOPICS.onlineCount, () => galleryPresence.initial('online'), {
	merge: 'set', ...galleryPresence.options('online')
})

export const boardCounts = live.stream(TOPICS.boardCounts, () => galleryPresence.initial('boards'), {
	merge: 'crud', key: 'id', ...galleryPresence.options('boards')
})

export const recipients = live.stream(TOPICS.galleryRecipients, () => galleryPresence.initial('recipients'), {
	merge: 'set', ...galleryPresence.options('recipients')
})
