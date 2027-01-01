import { ulid } from 'ulid'
import { and, asc, desc, eq, gt, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { events, items, type AudioRef, type Event, type Item } from '../db/schema'
import { saveAudio } from './audio'
import { parseCapture } from './capture'

export type Actor = string // 'siri' | 'web' | 'agent:claude' | ...

export type Status = 'open' | 'done' | 'archived'

/** Thrown when an operation targets an item id that doesn't exist. */
export class NotFoundError extends Error {}

const STATUS_EVENT: Record<Status, string> = {
  open: 'item.reopened',
  done: 'item.done',
  archived: 'item.archived',
}

/**
 * Append an `item.created` event and project it into `items`, atomically.
 * The raw text is stored verbatim; derived fields come from parseCapture.
 * Returns the new item id.
 */
export async function captureItem(opts: {
  text: string
  actor: Actor
  tokenId?: string | null
  ts?: number
  kind?: string
  tags?: string[]
}): Promise<string> {
  const raw = opts.text
  const parsed = parseCapture(raw)
  const kind = opts.kind ?? parsed.kind
  const tags = [...new Set([...(opts.tags ?? []), ...parsed.tags])]
  const ts = opts.ts ?? Date.now()
  const itemId = ulid()
  const eventId = ulid()

  await db.transaction(async (tx) => {
    await tx.insert(events).values({
      id: eventId,
      ts,
      type: 'item.created',
      itemId,
      actor: opts.actor,
      tokenId: opts.tokenId ?? null,
      payload: { raw, kind, tags, title: parsed.title, body: parsed.body },
    })

    await tx.insert(items).values({
      id: itemId,
      createdTs: ts,
      updatedTs: ts,
      kind,
      title: parsed.title,
      body: parsed.body,
      status: 'open',
      tags,
      firstCapture: raw,
    })
  })

  return itemId
}

/**
 * A voice capture: store the recording, then append `item.created` pointing at
 * it, with an empty body. The transcriber fills the body later via
 * `item.transcribed`. The recording is written first so an item never
 * references audio that isn't on disk.
 */
export async function captureAudioItem(opts: {
  audio: Uint8Array
  mime: string
  actor: Actor
  tokenId?: string | null
  ts?: number
}): Promise<string> {
  const ts = opts.ts ?? Date.now()
  const itemId = ulid()
  const audio = await saveAudio(itemId, opts.audio, opts.mime)

  await db.transaction(async (tx) => {
    await tx.insert(events).values({
      id: ulid(),
      ts,
      type: 'item.created',
      itemId,
      actor: opts.actor,
      tokenId: opts.tokenId ?? null,
      payload: { raw: '', kind: 'note', tags: [], title: null, body: '', audio },
    })
    await tx.insert(items).values({
      id: itemId,
      createdTs: ts,
      updatedTs: ts,
      kind: 'note',
      title: null,
      body: '',
      status: 'open',
      tags: [],
      firstCapture: '',
      audio,
    })
  })

  return itemId
}

/** Fold a transcript into an item: the same parsing a typed capture gets. */
function applyTranscript(cur: Item, text: string): void {
  const parsed = parseCapture(text)
  cur.firstCapture = text
  cur.body = parsed.body
  // Replaced even when set: the old title came from the old transcript.
  cur.title = parsed.title
  if (cur.kind === 'note') cur.kind = parsed.kind
  cur.tags = [...new Set([...cur.tags, ...parsed.tags])]
}

/**
 * Append an `item.transcribed` event. Re-transcribing (a better model, a
 * better glossary) is just another one of these; the newest wins.
 */
export async function transcribeItem(opts: {
  itemId: string
  text: string
  model: string
  prompt?: string
  actor?: Actor
  tokenId?: string | null
  ts?: number
}): Promise<string> {
  const item = await requireItem(opts.itemId)
  const ts = opts.ts ?? Date.now()
  const eventId = ulid()
  const next = { ...item, tags: [...item.tags] }
  applyTranscript(next, opts.text)

  await db.transaction(async (tx) => {
    await tx.insert(events).values({
      id: eventId,
      ts,
      type: 'item.transcribed',
      itemId: opts.itemId,
      actor: opts.actor ?? 'agent:whisper',
      tokenId: opts.tokenId ?? null,
      payload: { text: opts.text, model: opts.model, prompt: opts.prompt ?? null },
    })
    await tx
      .update(items)
      .set({
        firstCapture: next.firstCapture,
        body: next.body,
        title: next.title,
        kind: next.kind,
        tags: next.tags,
        transcribedTs: ts,
        updatedTs: ts,
      })
      .where(eq(items.id, opts.itemId))
  })

  return eventId
}

/**
 * Ask for a recording to be transcribed again (e.g. after the glossary gained
 * a name it mangled). Puts it back in the queue; the current text stays until
 * the new transcript replaces it.
 */
export async function requestTranscription(opts: {
  itemId: string
  actor: Actor
  tokenId?: string | null
  reason?: string
}): Promise<string> {
  const item = await requireItem(opts.itemId)
  if (!item.audio) throw new Error('not a voice capture')
  const ts = Date.now()
  const eventId = ulid()
  await db.transaction(async (tx) => {
    await tx.insert(events).values({
      id: eventId,
      ts,
      type: 'item.transcription_requested',
      itemId: opts.itemId,
      actor: opts.actor,
      tokenId: opts.tokenId ?? null,
      payload: { reason: opts.reason ?? null },
    })
    await tx
      .update(items)
      .set({ transcribedTs: null, updatedTs: ts })
      .where(eq(items.id, opts.itemId))
  })
  return eventId
}

/**
 * Record that an item was handed to the agent dispatcher (T3 Code). The
 * dispatcher answers asynchronously; the thread it starts is linked back as a
 * comment.
 */
export async function markDispatched(opts: {
  itemId: string
  target: string
  deliveryId?: string | null
}): Promise<string> {
  await requireItem(opts.itemId)
  const ts = Date.now()
  const eventId = ulid()
  await db.transaction(async (tx) => {
    await tx.insert(events).values({
      id: eventId,
      ts,
      type: 'item.dispatched',
      itemId: opts.itemId,
      actor: 'system:dispatch',
      tokenId: null,
      payload: { target: opts.target, deliveryId: opts.deliveryId ?? null },
    })
    await tx
      .update(items)
      .set({ dispatchedTs: ts })
      .where(eq(items.id, opts.itemId))
  })
  return eventId
}

/**
 * Items ready for the dispatcher and not yet sent: still open, created after
 * `since`, and (for voice captures) transcribed, so the agent has text to read.
 */
export async function listUndispatched(since: number, limit = 20) {
  const rows = await db
    .select()
    .from(items)
    .where(
      and(isNull(items.dispatchedTs), eq(items.status, 'open'), gt(items.createdTs, since)),
    )
    .orderBy(asc(items.createdTs))
    .limit(limit)
  return rows.filter((i) => !i.audio || i.transcribedTs)
}

/**
 * When a recording joined the transcription queue: its capture, or the latest
 * request to transcribe it again. Not `createdTs` (an old recording sent for
 * re-transcription has only just been queued) and not `updatedTs` (a comment
 * moves it).
 */
const queuedTs = sql<number>`(
  select max(e.ts) from events e
  where e.item_id = "items"."id"
    and e.type in ('item.created', 'item.transcription_requested')
)`

/**
 * Voice captures still waiting for a transcript (oldest first). With
 * `minWaitMs`, only those that have waited at least that long.
 */
export async function listUntranscribed(limit = 20, minWaitMs = 0) {
  return db
    .select()
    .from(items)
    .where(
      and(
        isNotNull(items.audio),
        isNull(items.transcribedTs),
        minWaitMs > 0 ? sql`${queuedTs} <= ${Date.now() - minWaitMs}` : undefined,
      ),
    )
    .orderBy(asc(items.createdTs))
    .limit(limit)
}

/**
 * Is any recording waiting longer than `maxWaitMs` for its transcript, or did
 * one that waited that long get it within the last `recentMs`?
 */
export async function hasLateTranscription(maxWaitMs: number, recentMs: number): Promise<boolean> {
  const now = Date.now()
  const rows = await db
    .select({ id: items.id })
    .from(items)
    .where(
      and(
        isNotNull(items.audio),
        or(isNull(items.transcribedTs), gt(items.transcribedTs, now - recentMs)),
        sql`coalesce(${items.transcribedTs}, ${now}) - ${queuedTs} >= ${maxWaitMs}`,
      ),
    )
    .limit(1)
  return rows.length > 0
}

/** List items for the triage UI / agent queries. */
export async function listItems(opts: {
  status?: string
  kind?: string
  limit?: number
} = {}) {
  const limit = Math.min(opts.limit ?? 100, 500)
  const conds = []
  if (opts.status) conds.push(eq(items.status, opts.status))
  if (opts.kind) conds.push(eq(items.kind, opts.kind))

  return db
    .select()
    .from(items)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(items.createdTs))
    .limit(limit)
}

/** Raw append-only feed for agents to catch up from a cursor. */
export async function listEventsSince(sinceSeq: number, limit = 200) {
  return db
    .select()
    .from(events)
    .where(gt(events.seq, sinceSeq))
    .orderBy(asc(events.seq))
    .limit(Math.min(limit, 1000))
}

/** Fetch one item plus its full event history (created, comments, status changes). */
export async function getItem(
  itemId: string,
): Promise<{ item: Item; events: Event[] } | null> {
  const [item] = await db
    .select()
    .from(items)
    .where(eq(items.id, itemId))
    .limit(1)
  if (!item) return null
  const history = await db
    .select()
    .from(events)
    .where(eq(events.itemId, itemId))
    .orderBy(asc(events.seq))
  return { item, events: history }
}

async function requireItem(itemId: string): Promise<Item> {
  const [item] = await db
    .select()
    .from(items)
    .where(eq(items.id, itemId))
    .limit(1)
  if (!item) throw new NotFoundError(`item ${itemId} not found`)
  return item
}

/** Append an `item.commented` event and bump the item's updated time. */
export async function commentItem(opts: {
  itemId: string
  text: string
  actor: Actor
  tokenId?: string | null
  ts?: number
}): Promise<string> {
  await requireItem(opts.itemId)
  const text = opts.text.trim()
  if (!text) throw new Error('empty comment')
  const ts = opts.ts ?? Date.now()
  const eventId = ulid()

  await db.transaction(async (tx) => {
    await tx.insert(events).values({
      id: eventId,
      ts,
      type: 'item.commented',
      itemId: opts.itemId,
      actor: opts.actor,
      tokenId: opts.tokenId ?? null,
      payload: { text },
    })
    await tx
      .update(items)
      .set({ updatedTs: ts })
      .where(eq(items.id, opts.itemId))
  })

  return eventId
}

/** Append a status-change event (done/reopen/archive) and update the projection. */
export async function setStatus(opts: {
  itemId: string
  status: Status
  actor: Actor
  tokenId?: string | null
  ts?: number
}): Promise<string> {
  await requireItem(opts.itemId)
  const ts = opts.ts ?? Date.now()
  const eventId = ulid()

  await db.transaction(async (tx) => {
    await tx.insert(events).values({
      id: eventId,
      ts,
      type: STATUS_EVENT[opts.status],
      itemId: opts.itemId,
      actor: opts.actor,
      tokenId: opts.tokenId ?? null,
      payload: { status: opts.status },
    })
    await tx
      .update(items)
      .set({ status: opts.status, updatedTs: ts })
      .where(eq(items.id, opts.itemId))
  })

  return eventId
}

export type Enrichment = {
  kind: string
  title: string
  tags: string[]
  summary: string
}

/**
 * Merge an agent's enrichment into an item. Human/keyword intent wins:
 * `kind` is only taken when the item is still the default `note`, `title`
 * only fills when empty, and AI `tags` are unioned with existing ones.
 * `summary` is AI-owned. Appended as an immutable `item.enriched` event.
 */
export async function enrichItem(opts: {
  itemId: string
  enrichment: Enrichment
  model: string
  actor?: Actor
  ts?: number
}): Promise<string> {
  const item = await requireItem(opts.itemId)
  const ts = opts.ts ?? Date.now()
  const eventId = ulid()
  const e = opts.enrichment

  const kind = item.kind === 'note' ? e.kind : item.kind
  const title = item.title ?? e.title
  const tags = [...new Set([...item.tags, ...e.tags])]

  await db.transaction(async (tx) => {
    await tx.insert(events).values({
      id: eventId,
      ts,
      type: 'item.enriched',
      itemId: opts.itemId,
      actor: opts.actor ?? 'agent:claude',
      tokenId: null,
      payload: { ...e, model: opts.model },
    })
    await tx
      .update(items)
      .set({ kind, title, tags, summary: e.summary, enrichedTs: ts, updatedTs: ts })
      .where(eq(items.id, opts.itemId))
  })

  return eventId
}

/**
 * Items awaiting their first enrichment (oldest first), for the sweep worker.
 * A voice capture has no text until it is transcribed, so it waits.
 */
export async function listUnenriched(limit = 20) {
  return db
    .select()
    .from(items)
    .where(and(isNull(items.enrichedTs), ne(items.firstCapture, '')))
    .orderBy(asc(items.createdTs))
    .limit(limit)
}

/**
 * Rebuild the entire `items` projection by replaying the append-only log.
 * Proves the log is the source of truth — the projection is disposable.
 */
export async function rebuildProjection(): Promise<number> {
  const log = await db.select().from(events).orderBy(asc(events.seq))
  const byItem = new Map<string, Item>()

  for (const ev of log) {
    const p = ev.payload as Record<string, unknown>
    switch (ev.type) {
      case 'item.created':
        byItem.set(ev.itemId, {
          id: ev.itemId,
          createdTs: ev.ts,
          updatedTs: ev.ts,
          kind: (p.kind as string) ?? 'note',
          title: (p.title as string | null) ?? null,
          body: (p.body as string) ?? '',
          status: 'open',
          tags: (p.tags as string[]) ?? [],
          firstCapture: (p.raw as string) ?? '',
          summary: null,
          enrichedTs: null,
          audio: (p.audio as AudioRef | undefined) ?? null,
          transcribedTs: null,
          dispatchedTs: null,
        })
        break
      case 'item.dispatched': {
        const cur = byItem.get(ev.itemId)
        if (cur) cur.dispatchedTs = ev.ts
        break
      }
      case 'item.transcription_requested': {
        const cur = byItem.get(ev.itemId)
        if (cur) {
          cur.transcribedTs = null
          cur.updatedTs = ev.ts
        }
        break
      }
      case 'item.transcribed': {
        const cur = byItem.get(ev.itemId)
        if (cur && typeof p.text === 'string') {
          applyTranscript(cur, p.text)
          cur.transcribedTs = ev.ts
          cur.updatedTs = ev.ts
        }
        break
      }
      case 'item.edited': {
        const cur = byItem.get(ev.itemId)
        if (cur) {
          if (typeof p.body === 'string') cur.body = p.body
          if ('title' in p) cur.title = (p.title as string | null) ?? null
          if (Array.isArray(p.tags)) cur.tags = p.tags as string[]
          if (typeof p.kind === 'string') cur.kind = p.kind
          cur.updatedTs = ev.ts
        }
        break
      }
      case 'item.commented': {
        const cur = byItem.get(ev.itemId)
        if (cur) cur.updatedTs = ev.ts
        break
      }
      case 'item.enriched': {
        const cur = byItem.get(ev.itemId)
        if (cur) {
          if (cur.kind === 'note' && typeof p.kind === 'string') cur.kind = p.kind
          if (!cur.title && typeof p.title === 'string') cur.title = p.title
          if (Array.isArray(p.tags)) {
            cur.tags = [...new Set([...cur.tags, ...(p.tags as string[])])]
          }
          if (typeof p.summary === 'string') cur.summary = p.summary
          cur.enrichedTs = ev.ts
          cur.updatedTs = ev.ts
        }
        break
      }
      case 'item.done':
      case 'item.reopened':
      case 'item.archived': {
        const cur = byItem.get(ev.itemId)
        if (cur) {
          cur.status = (p.status as string) ?? 'open'
          cur.updatedTs = ev.ts
        }
        break
      }
      case 'item.deleted':
        byItem.delete(ev.itemId)
        break
    }
  }

  const rows = [...byItem.values()]
  await db.transaction(async (tx) => {
    await tx.delete(items)
    if (rows.length) await tx.insert(items).values(rows)
  })
  return rows.length
}
