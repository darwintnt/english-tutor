// Self-repair coaching: instead of handing over the correction right away, the
// learner gets a hint and says the sentence again before the chat moves on.
// Pure logic only, so it can be tested without a browser.

import type { Correction, RetryOutcome } from '../types'

export type TurnCorrection = Pick<Correction, 'original' | 'corrected' | 'explanation'> & {
  hint: string
}

export interface Turn {
  reply: string
  corrections: TurnCorrection[]
}

export interface RetryItem extends TurnCorrection {
  id: string
  outcome?: RetryOutcome
}

export interface Retry {
  reply: string // held back until the retry is over
  items: RetryItem[]
  revealed: boolean
  heard?: string
}

/** Errors worked on per turn. The rest only show up in the session summary. */
export const MAX_FOCUS = 2

export const SYSTEM_PROMPT = `You are a friendly, concise English conversation tutor for a Spanish speaker.
The user's messages are automatic speech transcripts.

Respond ONLY with a JSON object (no markdown fences, no extra text) with this exact shape:
{"reply": "<your English response>", "corrections": [{"original": "<the user's exact wrong words>", "corrected": "<the correct English>", "hint": "<Spanish hint>", "explanation": "<Spanish explanation>"}]}

RULES:
1. Keep "reply" SHORT — 1 to 3 sentences max.
2. Ask ONE follow-up question at the end of "reply" to keep the conversation going.
3. If user speaks Spanish, encourage them to try in English but reply in English.
4. When the user writes in English, add one entry in "corrections" per grammar or word choice error, at most 3, most important first. Use an empty array [] if there are no errors.
5. "original" quotes the user's exact wrong words. "corrected" fixes only that fragment. Keep both between 2 and 6 words.
6. "hint" is one short sentence in Spanish that helps the user find the error. NEVER include the correct answer in it.
7. "explanation" is one short sentence in Spanish that explains the rule.
8. Never correct punctuation, capitalization, spelling or contractions: they cannot be heard. Never comment on pronunciation: you only see text.
9. Do not mention the errors in "reply".
10. If the user says goodbye, say a warm farewell in "reply" and end.
11. If you don't understand, put the request to repeat in "reply" (e.g. "I didn't quite catch that, could you say it again?").`

const asText = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

/** Reduces text to comparable spoken words: no case, punctuation or contractions. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\bwon't\b/g, 'will not')
    .replace(/\b(can't|cannot)\b/g, 'can not')
    .replace(/n't\b/g, ' not')
    .replace(/\bi'm\b/g, 'i am')
    .replace(/'re\b/g, ' are')
    .replace(/'ve\b/g, ' have')
    .replace(/'ll\b/g, ' will')
    .replace(/\b(he|she|it|that|there|what|where|who)'s\b/g, '$1 is')
    .replace(/'/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function soundsTheSame(a: string, b: string): boolean {
  const withoutApostrophes = (text: string) => normalize(text.replace(/['’‘]/g, ''))
  return normalize(a) === normalize(b) || withoutApostrophes(a) === withoutApostrophes(b)
}

/** Reads the LLM output, falling back to plain text when it is not the expected JSON. */
export function parseTurn(raw: string): Turn {
  let parsed: { reply?: unknown; corrections?: unknown } | null = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Not JSON: handled below as raw text
  }
  if (!parsed || typeof parsed !== 'object') return { reply: raw, corrections: [] }

  const entries = Array.isArray(parsed.corrections) ? parsed.corrections : []
  const corrections = entries
    .map((c) => ({
      original: asText(c?.original),
      corrected: asText(c?.corrected),
      hint: asText(c?.hint),
      explanation: asText(c?.explanation),
    }))
    .filter((c) => c.original && c.corrected && !soundsTheSame(c.original, c.corrected))

  return { reply: asText(parsed.reply) || raw, corrections }
}

export function heardCorrection(transcript: string, corrected: string): boolean {
  const expected = normalize(corrected)
  return expected !== '' && ` ${normalize(transcript)} `.includes(` ${expected} `)
}

export function createRetry(reply: string, items: RetryItem[]): Retry {
  return { reply, items: items.slice(0, MAX_FOCUS), revealed: false }
}

/** First attempt works from the hint, the second one from the revealed answer. */
export function applyAttempt(retry: Retry, transcript: string): Retry {
  const items = retry.items.map((item): RetryItem => {
    if (item.outcome) return item
    if (heardCorrection(transcript, item.corrected)) {
      return { ...item, outcome: retry.revealed ? 'repeated' : 'self-corrected' }
    }
    return retry.revealed ? { ...item, outcome: 'missed' } : item
  })
  return { ...retry, items, revealed: true, heard: transcript }
}

export function isRetryDone(retry: Retry): boolean {
  return retry.items.every((item) => item.outcome)
}
