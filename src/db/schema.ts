import { sql } from 'drizzle-orm'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/** JSON-serializable value — used for event payloads so they cross the wire cleanly. */
export type Json =
  | string
  | number
  | boolean
  | null
  | Json[]
  | { [key: string]: Json }

/**
 * events — the append-only source of truth. NEVER UPDATE or DELETE a row here.
 * Every capture, edit, comment, completion, or deletion is a new immutable row.
 * `seq` is the monotonic cursor agents page through; `id` is a sortable ULID.
 */
export const events = sqliteTable('events', {
  seq: integer('seq').primaryKey({ autoIncrement: true }),
  id: text('id').notNull().unique(),
  ts: integer('ts').notNull(),
  type: text('type').notNull(),
  itemId: text('item_id').notNull(),
  actor: text('actor').notNull(),
  tokenId: text('token_id'),
  payload: text('payload', { mode: 'json' })
    .notNull()
    .$type<Record<string, Json>>(),
})

/**
 * items — a projection of `events`, rebuildable at any time by replaying the log.
 * Fast reads for the triage UI and agent queries. Not a source of truth.
 */
export const items = sqliteTable('items', {
  id: text('id').primaryKey(),
  createdTs: integer('created_ts').notNull(),
  updatedTs: integer('updated_ts').notNull(),
  kind: text('kind').notNull().default('note'),
  title: text('title'),
  body: text('body').notNull(),
  status: text('status').notNull().default('open'),
  tags: text('tags', { mode: 'json' })
    .notNull()
    .$type<string[]>()
    .default(sql`'[]'`),
  firstCapture: text('first_capture').notNull(),
  /** AI-generated one-line summary (null until enriched). */
  summary: text('summary'),
  /** When an agent last enriched this item (null = not yet enriched). */
  enrichedTs: integer('enriched_ts'),
  /**
   * A voice capture's recording, kept on disk next to the database. Null for
   * text captures. The audio is the durable artifact; the body is derived from it.
   */
  audio: text('audio', { mode: 'json' }).$type<AudioRef>(),
  /** When the audio was last transcribed (null = not yet, or no audio). */
  transcribedTs: integer('transcribed_ts'),
  /**
   * When the item was handed to the agent dispatcher (T3 Code), which starts a
   * thread for it. Null = not yet (or dispatch is off).
   */
  dispatchedTs: integer('dispatched_ts'),
})

/** Where a voice capture's recording lives. `file` is relative to the audio dir. */
export type AudioRef = {
  file: string
  mime: string
  bytes: number
  sha256: string
}

/**
 * tokens — bearer API tokens. Three scopes:
 *   capture = write-only (Siri shortcuts hold these)
 *   read    = read items and events, change nothing (other apps hold these)
 *   agent   = read + comment (Claude skill holds these)
 * Only a SHA-256 hash of the secret is stored; `id` is the lookup prefix.
 */
export const tokens = sqliteTable('tokens', {
  id: text('id').primaryKey(),
  hash: text('hash').notNull(),
  scope: text('scope').notNull(),
  label: text('label').notNull(),
  createdTs: integer('created_ts').notNull(),
  lastUsedTs: integer('last_used_ts'),
  revokedTs: integer('revoked_ts'),
})

/**
 * glossary_versions — the word list Whisper is primed with (server names, project
 * jargon). Append-only like `events`: every edit is a new full version, the
 * newest is current, and older ones are the history. Maintained by an agent
 * (a scheduled T3 task) through `PUT /api/glossary`.
 */
export const glossaryVersions = sqliteTable('glossary_versions', {
  seq: integer('seq').primaryKey({ autoIncrement: true }),
  ts: integer('ts').notNull(),
  actor: text('actor').notNull(),
  tokenId: text('token_id'),
  /** Ordered most-important first: the prompt has a length budget and keeps the head. */
  terms: text('terms', { mode: 'json' }).notNull().$type<GlossaryTerm[]>(),
  /** Why this version was made — what was added or dropped, and the evidence. */
  note: text('note'),
})

export type GlossaryTerm = { term: string; note?: string }

/**
 * devices — phones that capture without a token (first-run pairing). The
 * shortcut makes a random device ID on first run and sends it with every
 * capture; only its SHA-256 is stored, like token secrets. An unknown ID
 * becomes a `pending` device whose captures wait in `pending_captures` until
 * it is approved (released into the inbox) or rejected (dropped).
 */
export const devices = sqliteTable('devices', {
  id: text('id').primaryKey(),
  idHash: text('id_hash').notNull().unique(),
  name: text('name').notNull(),
  model: text('model'),
  /** pending | approved | rejected | revoked */
  status: text('status').notNull().default('pending'),
  firstSeenTs: integer('first_seen_ts').notNull(),
  lastSeenTs: integer('last_seen_ts').notNull(),
  /** When status last changed by a person (approve / reject / revoke). */
  decidedTs: integer('decided_ts'),
  /** Where it was first seen from, to tell a stranger from your own phone. */
  firstIp: text('first_ip'),
})

/**
 * pending_captures — captures from a device nobody has approved yet. Not part
 * of the event log: they become ordinary `item.created` events (with their
 * original timestamps) only when the device is approved.
 */
export const pendingCaptures = sqliteTable('pending_captures', {
  id: text('id').primaryKey(),
  deviceId: text('device_id').notNull(),
  ts: integer('ts').notNull(),
  /** Typed capture text; null for a recording. */
  text: text('text'),
  /** A recording, stored under <audio dir>/pending/. */
  audio: text('audio', { mode: 'json' }).$type<AudioRef>(),
})

/**
 * device_changes — history of a device's reported name and model. The device
 * ID lives in iCloud Drive, so every phone, iPad or Mac on the same Apple ID
 * shares it; a new name or model on a known ID is how a new machine shows up.
 * The `devices` row only keeps the latest values, so each change is kept here.
 */
export const deviceChanges = sqliteTable('device_changes', {
  id: text('id').primaryKey(),
  deviceId: text('device_id').notNull(),
  ts: integer('ts').notNull(),
  /** name | model */
  field: text('field').notNull(),
  fromValue: text('from_value'),
  toValue: text('to_value'),
  /** The IP the changed capture came from. */
  ip: text('ip'),
})

/** settings — small server-side switches changed from the web UI. */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).$type<Json>(),
  updatedTs: integer('updated_ts').notNull(),
})

export type Device = typeof devices.$inferSelect
export type DeviceChange = typeof deviceChanges.$inferSelect
export type PendingCapture = typeof pendingCaptures.$inferSelect

/** users — single-user for now, but modeled as a table for WebAuthn (later). */
export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  displayName: text('display_name').notNull(),
  createdTs: integer('created_ts').notNull(),
})

/** credentials — WebAuthn passkeys bound to a user (wired up in the auth phase). */
export const credentials = sqliteTable('credentials', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  publicKey: text('public_key').notNull(),
  counter: integer('counter').notNull().default(0),
  transports: text('transports', { mode: 'json' }).$type<string[]>(),
  createdTs: integer('created_ts').notNull(),
})

export type Event = typeof events.$inferSelect
export type Item = typeof items.$inferSelect
export type Token = typeof tokens.$inferSelect
