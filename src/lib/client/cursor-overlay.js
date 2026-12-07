/**
 * Imperative Canvas 2D cursor overlay renderer with integer DPR backing-store
 * sizing, viewport culling, and combined arrow+label sprite caching.
 */

export const ARROW_PATH_DATA = 'M0,0 L0,16 L4,12 L8,18 L10,17 L6,11 L12,11 Z'
export const LABEL_FONT = '500 11px system-ui, sans-serif'
export const LABEL_X = 14
export const LABEL_Y = 4
export const LABEL_PAD = 4
export const LABEL_H = 16
export const SPRITE_H = 22
export const CULL_LEFT_MARGIN = 400
export const CULL_EDGE_MARGIN = 4
export const MAX_FALLBACK_SPRITES = 512

/**
 * Compute integer canvas backing-store dimensions for a CSS pixel size and DPR.
 * @param {number} cssWidth
 * @param {number} cssHeight
 * @param {number} dpr
 * @returns {{ width: number, height: number }}
 */
export function computeBackingSize(cssWidth, cssHeight, dpr) {
	const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
	const w = Number.isFinite(cssWidth) && cssWidth > 0 ? Math.round(cssWidth * scale) : 0
	const h = Number.isFinite(cssHeight) && cssHeight > 0 ? Math.round(cssHeight * scale) : 0
	return { width: w, height: h }
}

/**
 * Check whether a cursor sprite anchored at viewport-relative `(x, y)` can
 * intersect `[0, viewW] x [0, viewH]`.
 * @param {number} x
 * @param {number} y
 * @param {number} viewW
 * @param {number} viewH
 * @param {number} [spriteWidth]
 * @returns {boolean}
 */
export function isCursorVisible(x, y, viewW, viewH, spriteWidth = CULL_LEFT_MARGIN) {
	return (
		x <= viewW + CULL_EDGE_MARGIN &&
		y <= viewH + CULL_EDGE_MARGIN &&
		y + SPRITE_H >= -CULL_EDGE_MARGIN &&
		x + spriteWidth >= -CULL_EDGE_MARGIN
	)
}

/**
 * Append `e0` alpha to six-digit `#rrggbb` colors for the label outline stroke,
 * passing other CSS color formats through unchanged.
 * @param {string} color
 * @returns {string}
 */
function strokeColorFor(color) {
	return color.length === 7 && color.charCodeAt(0) === 35 ? color + 'e0' : color
}

/**
 * Create a cursor overlay renderer with per-user WeakMap sprite caching and
 * DPR-stamped invalidation.
 * @param {{
 *   createCanvas?: () => any,
 *   createPath?: (d: string) => any,
 *   maxFallbackSprites?: number
 * }} [deps]
 */
export function createCursorRenderer(deps = {}) {
	const createCanvas = deps.createCanvas ?? (() => document.createElement('canvas'))
	const createPath = deps.createPath ?? ((d) => new Path2D(d))
	const maxFallback = deps.maxFallbackSprites ?? MAX_FALLBACK_SPRITES

	/** @type {WeakMap<object, { canvas: any, width: number, height: number, drawWidth: number, drawHeight: number, dpr: number, name: string, color: string }>} */
	const spriteByUser = new WeakMap()
	/** @type {Map<string, { canvas: any, width: number, height: number, drawWidth: number, drawHeight: number, dpr: number, name: string, color: string }>} */
	const spriteFallback = new Map()

	let lastFallbackDpr = 0
	let arrowPath = null
	let measureCtx = null

	function ensureMeasureCtx() {
		if (!measureCtx) {
			const scratch = createCanvas()
			scratch.width = 1
			scratch.height = 1
			measureCtx = scratch.getContext('2d')
		}
		return measureCtx
	}

	function ensureArrowPath() {
		if (!arrowPath) arrowPath = createPath(ARROW_PATH_DATA)
		return arrowPath
	}

	/**
	 * Return (or rasterize and cache) the combined arrow + name label bitmap for
	 * a cursor user at the given DPR.
	 * @param {any} user
	 * @param {number} dpr
	 */
	function getSprite(user, dpr) {
		const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
		const isObj = user !== null && typeof user === 'object'
		const name = typeof user?.name === 'string' ? user.name : ''
		const color = typeof user?.color === 'string' && user.color ? user.color : '#6366f1'

		if (isObj) {
			const cached = spriteByUser.get(user)
			if (cached && cached.dpr === scale && cached.name === name && cached.color === color) {
				return cached
			}
		}

		if (lastFallbackDpr !== scale) {
			spriteFallback.clear()
			lastFallbackDpr = scale
		}

		const fallbackKey = name + '|' + color
		let sprite = spriteFallback.get(fallbackKey)
		if (sprite) {
			if (isObj) spriteByUser.set(user, sprite)
			return sprite
		}

		const mCtx = ensureMeasureCtx()
		let textW = 0
		if (name && mCtx) {
			mCtx.font = LABEL_FONT
			textW = Math.ceil(mCtx.measureText(name).width)
		}

		const spriteW = name ? Math.max(12, LABEL_X + textW + LABEL_PAD * 2) : 12
		const spriteH = SPRITE_H
		const offscreen = createCanvas()
		const backing = computeBackingSize(spriteW, spriteH, scale)
		const backingW = Math.max(1, backing.width)
		const backingH = Math.max(1, backing.height)
		offscreen.width = backingW
		offscreen.height = backingH

		const offCtx = offscreen.getContext('2d')
		if (offCtx) {
			if (typeof offCtx.setTransform === 'function') offCtx.setTransform(scale, 0, 0, scale, 0, 0)
			else if (typeof offCtx.scale === 'function') offCtx.scale(scale, scale)

			offCtx.fillStyle = color
			offCtx.fill(ensureArrowPath())

			if (name) {
				offCtx.font = LABEL_FONT
				offCtx.textBaseline = 'middle'
				offCtx.lineWidth = 3
				offCtx.strokeStyle = strokeColorFor(color)
				offCtx.strokeText(name, LABEL_X + LABEL_PAD, LABEL_Y + LABEL_H / 2)
				offCtx.fillStyle = '#fff'
				offCtx.fillText(name, LABEL_X + LABEL_PAD, LABEL_Y + LABEL_H / 2)
			}
		}

		// Blitting at backing / scale preserves 1:1 device pixels on fractional DPR.
		sprite = {
			canvas: offscreen,
			width: spriteW,
			height: spriteH,
			drawWidth: backingW / scale,
			drawHeight: backingH / scale,
			dpr: scale,
			name,
			color
		}

		if (spriteFallback.size >= maxFallback) {
			const oldest = spriteFallback.keys().next().value
			if (oldest !== undefined) spriteFallback.delete(oldest)
		}
		spriteFallback.set(fallbackKey, sprite)
		if (isObj) spriteByUser.set(user, sprite)
		return sprite
	}

	/**
	 * Render all visible remote cursors onto `canvas` using the cached `ctx`.
	 * When `userId` is explicitly `null`, rendering waits until local identity
	 * confirms so a multi-tab or stale-session self cursor cannot flash; passing
	 * `userId: undefined` relies on `selfKey` alone.
	 * @param {any} canvas
	 * @param {any} ctx
	 * @param {{
	 *   cursors: Map<string, { user: any, data: any }> | null,
	 *   selfKey: string | null,
	 *   userId?: string | null,
	 *   viewW: number,
	 *   viewH: number,
	 *   scrollLeft: number,
	 *   scrollTop: number,
	 *   dpr: number
	 * }} state
	 * @returns {number}
	 */
	function render(canvas, ctx, state) {
		if (!canvas || !ctx) return 0
		const w = state.viewW
		const h = state.viewH
		if (!(w > 0 && h > 0)) return 0

		const dpr = Number.isFinite(state.dpr) && state.dpr > 0 ? state.dpr : 1
		const target = computeBackingSize(w, h, dpr)
		if (canvas.width !== target.width || canvas.height !== target.height) {
			canvas.width = target.width
			canvas.height = target.height
		}

		// Clear the full integer backing store in device pixels so fractional DPR
		// rounding never leaves residual pixels on the right or bottom edge.
		ctx.setTransform(1, 0, 0, 1, 0, 0)
		ctx.clearRect(0, 0, target.width, target.height)
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

		const map = state.cursors
		const selfKey = state.selfKey
		const userId = state.userId
		if (!map || map.size === 0 || userId === null || (!selfKey && !userId)) return 0

		const sx = state.scrollLeft
		const sy = state.scrollTop
		let drawn = 0

		for (const [key, entry] of map) {
			if (!entry || !entry.data || !entry.user) continue
			if (selfKey !== null && key === selfKey) continue
			if (userId && entry.user.id === userId) continue

			const rawX = entry.data.x
			const rawY = entry.data.y
			if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) continue

			const x = rawX - sx
			const y = rawY - sy
			if (!isCursorVisible(x, y, w, h, CULL_LEFT_MARGIN)) continue

			const sprite = getSprite(entry.user, dpr)
			if (x + sprite.drawWidth < -CULL_EDGE_MARGIN) continue

			ctx.drawImage(sprite.canvas, x, y, sprite.drawWidth, sprite.drawHeight)
			drawn++
		}

		return drawn
	}

	return {
		getSprite,
		render,
		get fallbackCacheSize() { return spriteFallback.size }
	}
}
