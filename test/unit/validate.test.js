import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	validateBoardFields,
	validateBoardTitle,
	validateCoord,
	validateNoteContent,
	validateNoteFields,
	validateZIndex
} from '../../src/lib/server/validate.js'

test('board titles are trimmed and bounded', () => {
	assert.equal(validateBoardTitle('  Planning  '), 'Planning')
	assert.throws(() => validateBoardTitle('   '), /Title required/)
	assert.throws(() => validateBoardTitle('x'.repeat(101)), /100 characters or less/)
})

test('board titles and note contents refuse NUL characters', () => {
	for (const value of ['bad\x00id', '\x00', 'a\x00']) {
		assert.throws(() => validateBoardTitle(value), { code: 'VALIDATION', message: /NUL/ })
		assert.throws(() => validateBoardFields({ title: value }), { code: 'VALIDATION', message: /NUL/ })
		assert.throws(() => validateNoteFields({ content: value }), { code: 'VALIDATION', message: /NUL/ })
	}
	assert.equal(validateBoardTitle('1"2\\3\r\n\x07'), '1"2\\3\r\n\x07')
	assert.deepEqual(validateNoteFields({ content: 'line one\nline two\t' }), { content: 'line one\nline two\t' })
})

test('coordinates are finite, rounded, and clamped', () => {
	assert.equal(validateCoord(4.6, 'x'), 5)
	assert.equal(validateCoord(50_000, 'x'), 10_000)
	assert.equal(validateCoord(-50_000, 'y'), -10_000)
	assert.throws(() => validateCoord('not-a-number', 'x'), /must be a number/)
})

test('notes need visible content but retain deliberate whitespace', () => {
	assert.throws(() => validateNoteContent(' \t\n'), /Write something before saving the note/)
	assert.equal(validateNoteContent('  first\nsecond'), '  first\nsecond')
})

test('field validators allowlist known properties', () => {
	assert.deepEqual(validateBoardFields({ title: ' Demo ', ignored: true }), { title: 'Demo' })
	assert.deepEqual(
		validateNoteFields({ content: 'hello', color: '#abcdef', x: 50, y: 60, z_index: 9, ignored: true }),
		{ content: 'hello', color: '#abcdef' }
	)
})

test('z-index rejects negative and non-finite values', () => {
	assert.equal(validateZIndex(3.6), 4)
	assert.throws(() => validateZIndex(-1), /non-negative/)
	assert.throws(() => validateZIndex(Infinity), /non-negative/)
})
