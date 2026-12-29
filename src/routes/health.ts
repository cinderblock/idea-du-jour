import { createFileRoute } from '@tanstack/react-router'
import { hasLateTranscription } from '../server/events'

/** How long a recording may wait for its transcript before that's a problem. */
const MAX_WAIT_MS = 5 * 60 * 1000
/** Keep reporting a late one this long, so a once-a-minute monitor sees it. */
const RECENT_MS = 5 * 60 * 1000

/**
 * For an uptime monitor: 503 when a recording waited too long for its
 * transcript, which means the main transcription worker isn't keeping up, even
 * if a standby then did the job. The app itself is fine, so nothing should
 * restart it over this; `/api/version` says whether the server is up.
 *
 * Unauthenticated on purpose: it says only whether transcription is late.
 */
export const Route = createFileRoute('/health')({
  server: {
    handlers: {
      GET: async () => {
        const late = await hasLateTranscription(MAX_WAIT_MS, RECENT_MS)
        return Response.json(
          { transcription: late ? 'late' : 'ok' },
          { status: late ? 503 : 200, headers: { 'cache-control': 'no-store' } },
        )
      },
    },
  },
})
