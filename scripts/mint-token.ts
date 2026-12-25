/**
 * Mint an API token and print the one-time secret.
 * Usage: bun run scripts/mint-token.ts <capture|read|agent> "<label>"
 */
import { client } from '../src/db/client'
import { isScope, mintToken } from '../src/server/tokens'

const scope = process.argv[2]
const label = process.argv[3] ?? 'unnamed'

if (!isScope(scope)) {
  console.error('usage: bun run scripts/mint-token.ts <capture|read|agent> "<label>"')
  process.exit(1)
}

const { secret, token } = await mintToken(scope, label)
console.log(`\nMinted ${scope} token "${label}" (id ${token.id})`)
console.log('Secret (shown once — copy it now):\n')
console.log(`  ${secret}\n`)
client.close()
