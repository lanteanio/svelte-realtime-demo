import { writable, get } from 'svelte/store'

const SHARED_STATE_WARNING = 'This changes shared demo state for everyone and cannot be undone.'
const UNDOABLE_STATE_WARNING = 'This changes shared demo state for everyone. You can undo it for a few seconds.'

/** @typedef {{ message: string, label: string, answer: (ok: boolean) => void }} Prompt */
export const confirmation = writable(/** @type {Prompt | null} */ (null))

/** One modal at a time. Never carry consent across navigations. */
export function confirmDestructive(action, { undoable = false, personal = false, label = 'Confirm' } = {}) {
	if (get(confirmation)) return Promise.resolve(false)
	const warning = undoable ? UNDOABLE_STATE_WARNING : SHARED_STATE_WARNING
	const message = personal ? action : action + '\n\n' + warning
	return new Promise(resolve => {
		confirmation.set({ message, label, answer(ok) {
			confirmation.set(null)
			resolve(ok)
		} })
	})
}
