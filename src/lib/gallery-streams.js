import { boardCounts as boards, onlineCount as online, recipients as people } from '$live/gallery'
import { retryRefusedStream } from './refusal-retry.js'

// Each wrapper owns its stream's only subscription, released during a
// cooldown. Importing the counts leaves the recipient list idle.
export const onlineCount = retryRefusedStream(online)
export const boardCounts = retryRefusedStream(boards)
export const recipients = retryRefusedStream(people)
