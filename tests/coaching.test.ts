import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyAttempt,
  createRetry,
  heardCorrection,
  isRetryDone,
  MAX_FOCUS,
  parseTurn,
} from '../src/lib/services/coaching.ts'

const went = { original: 'I go', corrected: 'I went', hint: 'Fue ayer', explanation: 'Pasado' }
const goes = { original: 'he go', corrected: 'he goes', hint: 'Tercera persona', explanation: '-s' }

const turn = (corrections: unknown) => JSON.stringify({ reply: 'Nice! And then?', corrections })
const retryOf = (...items: (typeof went)[]) =>
  createRetry(
    'Nice!',
    items.map((c, i) => ({ ...c, id: String(i) }))
  )

test('parseTurn keeps reply and corrections apart', () => {
  assert.deepEqual(parseTurn(turn([went])), { reply: 'Nice! And then?', corrections: [went] })
})

test('parseTurn defaults missing hint and explanation', () => {
  const { corrections } = parseTurn(turn([{ original: 'I go', corrected: 'I went' }]))
  assert.deepEqual(corrections, [
    { original: 'I go', corrected: 'I went', hint: '', explanation: '' },
  ])
})

test('parseTurn drops malformed corrections', () => {
  const bad = [null, 'x', { original: 'I go' }, { original: ' ', corrected: 'I went' }, went]
  assert.deepEqual(parseTurn(turn(bad)).corrections, [went])
  assert.deepEqual(parseTurn(turn('none')).corrections, [])
})

test('parseTurn drops corrections that cannot be heard', () => {
  const inaudible = [
    { original: 'hello how are you', corrected: 'Hello, how are you?' },
    { original: "I'm tired", corrected: 'I am tired' },
    { original: 'its cold', corrected: "it's cold" },
  ]
  assert.deepEqual(parseTurn(turn(inaudible)).corrections, [])
})

test('parseTurn falls back to raw text when the output is not a JSON object', () => {
  assert.deepEqual(parseTurn('Hi there!'), { reply: 'Hi there!', corrections: [] })
  assert.deepEqual(parseTurn('null'), { reply: 'null', corrections: [] })
})

test('heardCorrection ignores case, punctuation and contractions', () => {
  assert.equal(heardCorrection('Yesterday, I WENT to work.', 'I went'), true)
  assert.equal(heardCorrection('I do not like it', "I don't like"), true)
  assert.equal(heardCorrection('I don’t like it', 'I do not like'), true)
})

test('heardCorrection matches whole words only', () => {
  assert.equal(heardCorrection('he goes home', 'he go'), false)
  assert.equal(heardCorrection('I go to work', 'I went'), false)
  assert.equal(heardCorrection('anything', '?'), false)
})

test('createRetry focuses on the first errors only', () => {
  const retry = retryOf(went, goes, { ...went, corrected: 'I had gone' })
  assert.equal(MAX_FOCUS, 2)
  assert.deepEqual(
    retry.items.map((i) => i.corrected),
    ['I went', 'he goes']
  )
  assert.equal(retry.revealed, false)
  assert.equal(isRetryDone(retry), false)
})

test('fixing it from the hint counts as self-corrected', () => {
  const next = applyAttempt(retryOf(went), 'Yesterday I went home')
  assert.equal(next.items[0].outcome, 'self-corrected')
  assert.equal(isRetryDone(next), true)
})

test('a failed first attempt reveals the answer and allows one more try', () => {
  const next = applyAttempt(retryOf(went), 'Yesterday I go home')
  assert.equal(next.revealed, true)
  assert.equal(next.heard, 'Yesterday I go home')
  assert.equal(isRetryDone(next), false)
  assert.equal(applyAttempt(next, 'I went home').items[0].outcome, 'repeated')
})

test('a failed second attempt ends as missed instead of blocking the conversation', () => {
  const next = applyAttempt(applyAttempt(retryOf(went), 'I go'), 'I go')
  assert.equal(next.items[0].outcome, 'missed')
  assert.equal(isRetryDone(next), true)
})

test('an error fixed on the first attempt stays fixed', () => {
  const first = applyAttempt(retryOf(went, goes), 'I went because he go')
  assert.equal(isRetryDone(first), false)
  const second = applyAttempt(first, 'he goes')
  assert.deepEqual(
    second.items.map((i) => i.outcome),
    ['self-corrected', 'repeated']
  )
})
