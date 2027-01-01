import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, test } from 'node:test'
import { LOOP_NOTE, collapseLoops, isLooped, transcribe } from './whisper'

const AD = "Google experiences, memory care programs, and so much more, because museums aren't just places you visit."
const NOTE = 'Another new feature for guest links: if the guest is early, give them a button that tells the host.'
const loop = (phrase: string, times: number) => Array(times).fill(phrase).join(' ')

test('a phrase repeated for the rest of the recording is a loop', () => {
  assert.equal(isLooped(loop(AD, 37)), true)
  assert.equal(isLooped(`${NOTE} ${loop(AD, 5)}`), true)
  assert.equal(isLooped(loop('Thank you.', 30)), true)
  assert.equal(isLooped(loop('you', 40)), true)
})

test('ordinary repetition is not', () => {
  assert.equal(isLooped(''), false)
  assert.equal(isLooped(NOTE), false)
  assert.equal(isLooped('No, no, no, no, no, no, that is the wrong one.'), false)
  assert.equal(isLooped(`${AD} ${AD} ${NOTE}`), false)
  assert.equal(isLooped('Check the front door, check the back door, check the side door, check the shop door, then lock up.'), false)
})

test('a loop is kept once, with a note', () => {
  assert.equal(collapseLoops(`${NOTE} ${loop(AD, 12)}`), `${NOTE} ${AD} ${LOOP_NOTE}`)
  assert.equal(collapseLoops(`${loop('Thank you.', 30)} ${NOTE}`), `Thank you. ${LOOP_NOTE} ${NOTE}`)
  assert.equal(collapseLoops(NOTE), NOTE)
})

let stop = () => {}
afterEach(() => stop())

/** A Whisper server that answers by prompt ('' when none is sent), and logs the prompts. */
async function whisper(answers: (prompt: string) => string) {
  const prompts: string[] = []
  const server = createServer(async (req, res) => {
    const chunks: Uint8Array[] = []
    for await (const c of req) chunks.push(c as Uint8Array)
    const form = await new Response(Buffer.concat(chunks), {
      headers: { 'content-type': req.headers['content-type']! },
    }).formData()
    const prompt = String(form.get('prompt') ?? '')
    prompts.push(prompt)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ text: answers(prompt) }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  stop = () => void server.close()
  const run = () =>
    transcribe({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      model: 'm',
      prompt: 'Vocabulary: idj.',
      audio: new Uint8Array([1, 2, 3]),
      mime: 'audio/wav',
      filename: 'a.wav',
    })
  return { prompts, run }
}

test('a good transcript is used as it is, after one call', async () => {
  const w = await whisper(() => NOTE)
  assert.deepEqual(await w.run(), { text: NOTE, prompt: 'Vocabulary: idj.' })
  assert.equal(w.prompts.length, 1)
})

test('a loop is tried again without the vocabulary', async () => {
  const w = await whisper((p) => (p.startsWith('Vocabulary') ? loop(AD, 37) : NOTE))
  const { text, prompt } = await w.run()
  assert.equal(text, NOTE)
  assert.match(prompt, /^This is a note/)
  assert.deepEqual(w.prompts, ['Vocabulary: idj.', prompt, ''])
})

test('a try that skipped part of the recording loses to a complete one', async () => {
  const w = await whisper((p) => (p.startsWith('Vocabulary') ? loop(AD, 37) : p ? 'Another new feature.' : NOTE))
  assert.deepEqual(await w.run(), { text: NOTE, prompt: '' })
})

test('when every try loops, the text says it is incomplete', async () => {
  const w = await whisper(() => loop(AD, 37))
  assert.deepEqual(await w.run(), { text: `${AD} ${LOOP_NOTE}`, prompt: 'Vocabulary: idj.' })
})
