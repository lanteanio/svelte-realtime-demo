import { onMount } from 'svelte'
import { on, setTopicManaged } from 'svelte-adapter-uws/client'
import { DOCUMENT_FEEDBACK } from './document-feedback.js'

// Public document handles are reference counted. Release our old handle
// before acquiring the next one so the new view starts from server state.
// Only replace the document, leaving form drafts and undo timers intact.
export function documentSession(slug, acquire) {
	let current = $state.raw(acquire())
	let refusal = $state('')

	onMount(() => {
		let mount = null
		let timer
		setTopicManaged(DOCUMENT_FEEDBACK)
		const unsubscribe = on(DOCUMENT_FEEDBACK).subscribe(event => {
			if (event?.data?.document !== slug) return
			if (event.event === 'mount') {
				mount = event.data.mount
				return
			}
			if (event.event !== 'refused' || mount === null || event.data.mount !== mount) return
			mount = null
			const { message, retryAfter } = event.data
			refusal = message + ' The last edit was refused. Retry in ' + Math.ceil(retryAfter / 1000) + 's.'
			clearTimeout(timer)
			timer = setTimeout(() => { refusal = '' }, retryAfter + 200)
			current.destroy()
			current = acquire()
		})
		return () => { unsubscribe(); clearTimeout(timer); current.destroy() }
	})

	return {
		get current() { return current },
		get refusal() { return refusal }
	}
}
