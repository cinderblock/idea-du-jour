import { createHash, randomBytes } from 'node:crypto'
import { desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { tokens, type Token } from '../db/schema'

export const SCOPES = ['capture', 'read', 'agent'] as const
export type Scope = (typeof SCOPES)[number]

export function isScope(value: unknown): value is Scope {
  return SCOPES.includes(value as Scope)
}

const PREFIX = 'idj'

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

/**
 * Mint a new token. Returns the one-time secret (shown once) and the stored row.
 * Secret format: `idj_<scope>_<id>_<random>`; only `id` + SHA-256(secret) persist.
 */
export async function mintToken(scope: Scope, label: string) {
  const id = randomBytes(6).toString('hex') // 12-char lookup id
  const secretPart = randomBytes(24).toString('base64url')
  const secret = `${PREFIX}_${scope}_${id}_${secretPart}`
  const row = {
    id,
    hash: sha256(secret),
    scope,
    label,
    createdTs: Date.now(),
    lastUsedTs: null,
    revokedTs: null,
  }
  await db.insert(tokens).values(row)
  return { secret, token: row }
}

/** Token metadata for the settings UI. Secrets are never retrievable (hash only). */
export async function listTokens() {
  const rows = await db.select().from(tokens).orderBy(desc(tokens.createdTs))
  return rows.map(({ hash: _hash, ...rest }) => rest)
}

/** Revoke a token — it stops authenticating immediately (row kept for audit). */
export async function revokeToken(id: string) {
  await db.update(tokens).set({ revokedTs: Date.now() }).where(eq(tokens.id, id))
}

function parseBearer(request: Request): string | null {
  const h = request.headers.get('authorization') ?? ''
  const m = h.match(/^Bearer\s+(.+)$/i)
  return m ? m[1].trim() : null
}

/** capture-scope tokens may only capture, read-scope only read items and events; agent-scope may do everything. */
function scopeSatisfies(have: string, need: Scope): boolean {
  if (have === 'agent') return true
  return have === need
}

export class AuthError extends Error {
  constructor(
    public status: 401 | 403,
    message: string,
  ) {
    super(message)
  }
}

/**
 * Authenticate a raw token secret for the required scope.
 *
 * Exposed separately from `authenticate` so callers can accept the secret from
 * somewhere other than the Authorization header — notably `/api/capture`, which
 * also takes it in the JSON body. That's for Siri Shortcuts: its "Get Contents
 * of URL" headers UI is easy to get silently wrong, while the JSON body is the
 * part you're already filling in. A body token is no more exposed than a header
 * one (unlike a query string, it isn't written to access logs).
 */
export async function authenticateSecret(
  secret: string | null | undefined,
  need: Scope,
): Promise<Token> {
  if (!secret) throw new AuthError(401, 'missing bearer token')

  const parts = secret.split('_')
  if (parts.length < 4 || parts[0] !== PREFIX) {
    throw new AuthError(401, 'malformed token')
  }
  const id = parts[2]

  const [row] = await db.select().from(tokens).where(eq(tokens.id, id)).limit(1)
  if (!row || row.revokedTs) throw new AuthError(401, 'invalid token')
  if (row.hash !== sha256(secret)) throw new AuthError(401, 'invalid token')
  if (!scopeSatisfies(row.scope, need)) {
    throw new AuthError(403, `token scope '${row.scope}' cannot access '${need}'`)
  }

  // best-effort last-used stamp; don't block or fail the request on it
  Promise.resolve(
    db.update(tokens).set({ lastUsedTs: Date.now() }).where(eq(tokens.id, id)),
  ).catch(() => {})

  return row
}

/**
 * Authenticate a request for the required scope via the Authorization header.
 * Throws AuthError on failure.
 */
export async function authenticate(
  request: Request,
  need: Scope,
): Promise<Token> {
  return authenticateSecret(parseBearer(request), need)
}
