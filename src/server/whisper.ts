/**
 * One call to an OpenAI-compatible Whisper server
 * (`POST /v1/audio/transcriptions`, multipart). No database access, so it is
 * shared by the in-server transcriber and the standalone worker
 * (`scripts/transcribe-worker.ts`) that runs next to the GPU.
 */

/** The text that marks a recording with no speech in it. */
export const NO_SPEECH = '(no speech detected)'

/**
 * Accept either a base URL (`http://whisper:8000`) or the full endpoint; the
 * OpenAI-compatible path is appended when it's missing.
 */
export function whisperEndpoint(url: string): string {
  const u = url.replace(/\/+$/, '')
  return /\/audio\/transcriptions$|\/inference$/.test(u) ? u : `${u}/v1/audio/transcriptions`
}

type WhisperCall = {
  url: string
  apiKey?: string
  model: string
  language?: string
  prompt?: string
  audio: Uint8Array<ArrayBuffer>
  mime: string
  filename: string
  /** Give up after this long. Default 10 minutes; a CPU needs more. */
  timeoutMs?: number
}

export async function callWhisper(opts: WhisperCall): Promise<string> {
  const form = new FormData()
  form.append('file', new Blob([opts.audio], { type: opts.mime }), opts.filename)
  form.append('model', opts.model)
  form.append('response_format', 'json')
  if (opts.language) form.append('language', opts.language)
  if (opts.prompt) form.append('prompt', opts.prompt)

  const res = await fetch(whisperEndpoint(opts.url), {
    method: 'POST',
    headers: opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : undefined,
    body: form,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 10 * 60 * 1000),
  })
  if (!res.ok) {
    throw new Error(`whisper answered ${res.status}: ${(await res.text()).slice(0, 300)}`)
  }
  const out = (await res.json()) as { text?: unknown }
  const text = typeof out.text === 'string' ? out.text.trim() : ''
  return text || NO_SPEECH
}

/** Repeats in a row, and words they cover, before repetition counts as a loop. */
const LOOP_REPEATS = 4
const LOOP_WORDS = 20
/** Longest repeated phrase to look for, in words. */
const LOOP_PHRASE_WORDS = 60

const normalise = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/** The first stretch where one phrase repeats back to back, as word positions. */
function findLoop(words: string[]): { start: number; phrase: number; end: number } | null {
  const w = words.map(normalise)
  let first: { start: number; phrase: number; end: number } | null = null
  for (let phrase = 1; phrase <= LOOP_PHRASE_WORDS; phrase++) {
    let run = 0
    for (let i = phrase; i <= w.length; i++) {
      if (i < w.length && w[i] === w[i - phrase]) {
        run++
        continue
      }
      const covered = run + phrase
      if (run && covered >= LOOP_WORDS && covered >= phrase * LOOP_REPEATS) {
        const start = i - covered
        // Strictly earlier: at the same start, the shortest phrase wins.
        if (!first || start < first.start) first = { start, phrase, end: i }
        break
      }
      run = 0
    }
  }
  return first
}

/**
 * Whisper can get stuck on one phrase and repeat it for the rest of the
 * recording, hiding everything said after it. Background audio sets it off.
 */
export function isLooped(text: string): boolean {
  return findLoop(text.split(/\s+/).filter(Boolean)) !== null
}

/** What replaces the repeats when every try looped, so the text doesn't pass for complete. */
export const LOOP_NOTE = '[transcription got stuck repeating this; the recording may say more]'

/** Keep each looped phrase once, followed by `LOOP_NOTE`. */
export function collapseLoops(text: string): string {
  let rest = text.split(/\s+/).filter(Boolean)
  const out: string[] = []
  for (let loop = findLoop(rest); loop; loop = findLoop(rest)) {
    out.push(...rest.slice(0, loop.start + loop.phrase), LOOP_NOTE)
    rest = rest.slice(loop.end)
  }
  return [...out, ...rest].join(' ')
}

/**
 * Prompts for another try after a loop, best first. A word list is what tips
 * Whisper into looping on background audio, so neither has one. Ordinary
 * sentences keep the punctuation; no prompt at all is the plainest fallback.
 */
const RETRY_PROMPTS = ["This is a note to myself. It's about one of my projects.", '']

const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length

/**
 * Transcribe a recording, trying again without the vocabulary when the result
 * is a loop. Returns the text and the prompt that produced it.
 */
export async function transcribe(opts: WhisperCall): Promise<{ text: string; prompt: string }> {
  const first = { text: await callWhisper(opts), prompt: opts.prompt ?? '' }
  if (!isLooped(first.text)) return first

  const tries: { text: string; prompt: string }[] = []
  for (const prompt of RETRY_PROMPTS) {
    const text = await callWhisper({ ...opts, prompt })
    if (text !== NO_SPEECH && !isLooped(text)) tries.push({ text, prompt })
  }
  if (!tries.length) return { text: collapseLoops(first.text), prompt: first.prompt }

  // A try can also skip a stretch without any sign of it, so the preferred one
  // has to be about as long as the longest.
  const longest = Math.max(...tries.map((t) => wordCount(t.text)))
  return tries.find((t) => wordCount(t.text) >= longest * 0.8)!
}
