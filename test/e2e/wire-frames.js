/**
 * The events a server frame carries, each with its own topic and event.
 *
 * A `batch` frame whose items all share a topic may name it once on the
 * envelope (and the event too, when that is shared as well); the items then
 * leave it out. The app's client fills them back in before dispatch, so a
 * test that reads raw frames has to do the same. Any other frame is its own
 * single event.
 *
 * Code that runs in the page (addInitScript, evaluate) cannot import this
 * module and repeats the same two lines.
 *
 * @param {any} frame
 * @returns {any[]}
 */
export function frameEvents(frame) {
	if (frame?.type !== 'batch' || !Array.isArray(frame.events)) return [frame]
	return frame.events.map((event) => ({ topic: frame.topic, event: frame.event, ...event }))
}
