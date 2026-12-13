import { onMount, untrack } from 'svelte'
import { on, setTopicManaged } from 'svelte-adapter-uws/client'
import { DOCUMENT_FEEDBACK } from './document-feedback.js'

// Public document handles are reference counted. Release our old handle
// before acquiring the next one so the new view starts from server state.
// A refusal keeps undo timers. A generation change drops the entire
// replica, including pending offline edits and any stale undo records.
export function documentSession(slug, initial, acquire, reset) {
	let generation = $state(initial)
	let current = $state.raw(untrack(() => acquire(generation)))
	let edited = false
	let refusal = $state('')
	let notice = $state('')

	onMount(() => {
		let mount = null
		let timer
		let noticeTimer
		setTopicManaged(DOCUMENT_FEEDBACK)
		const unsubscribe = on(DOCUMENT_FEEDBACK).subscribe(event => {
			if (event?.data?.document !== slug) return
			if (event.event === 'reset' && event.data.previous === generation && event.data.generation !== generation) {
				mount = null
				edited = false
				clearTimeout(timer)
				refusal = ''
				current.destroy()
				reset()
				if (generation) {
					notice = 'The shared document reset. Edits from before the reset no longer apply.'
					clearTimeout(noticeTimer)
					noticeTimer = setTimeout(() => { notice = '' }, 15_000)
				}
				generation = event.data.generation
				current = acquire(generation)
				return
			}
			if (event.data.generation !== generation) return
			if (event.event === 'mount') {
				mount = event.data.mount
				return
			}
			if (event.event !== 'refused' || mount === null || event.data.mount !== mount) return
			// A fresh sync re-sends the document's deletion history even
			// with no local edits. Refusing that echo cannot leave a local
			// change to roll back. Remounting here would repeat the upload.
			if (!edited) return
			edited = false
			mount = null
			const { message, retryAfter } = event.data
			refusal = message + ' A document update was refused. Check the shared version and retry in ' + Math.ceil(retryAfter / 1000) + 's.'
			clearTimeout(timer)
			timer = setTimeout(() => { refusal = '' }, retryAfter + 200)
			current.destroy()
			current = acquire(generation)
		})
		return () => { unsubscribe(); clearTimeout(timer); clearTimeout(noticeTimer); current.destroy() }
	})

	return {
		markEdited() { edited = true },
		get current() { return current },
		get generation() { return generation },
		get notice() { return notice },
		get refusal() { return refusal }
	}
}
