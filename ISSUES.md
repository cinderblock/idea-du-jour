# Issues

## Keep the screen on while "Record to idj" is recording

- **Seen:** Cameron, voice capture 2026-12-21 2:46 PM PST (22:46Z), item
  01MADCJK8WCM4M3KCPF6RXNXTH: "looks like we need
  to update the IDJ recording system to keep the screen on while we're recording."
- **Reproduce:** start "Record to idj" on the iPhone, leave it untouched past the Auto-Lock interval, and watch
  whether the screen sleeps mid-recording.
- **Why it matters:** long captures are the whole point of recording instead of dictating; if the screen locks,
  the recording may stop or be lost.

## A voice capture's transcript can be one sentence looped, hiding what was said

- **Seen:** voice capture 2027-01-01 2:29 PM PST (22:29Z), item
  01MB9NZDRWST92M4JG329JV999. The stored transcript is
  "Google experiences, memory care programs, and so much more, because museums aren't just places you visit."
  dozens of times. The 60-second recording is a clear feature request; that sentence is at most its first 3 seconds.
- **Reproduce:** `POST /api/items/01MB9NZDRWST92M4JG329JV999/retranscribe`. Production (large-v3 with the
  vocabulary prompt) looped again on the second run. Locally, large-v3-turbo got the whole request with and
  without the prompt; only the runs with the prompt had the museum sentence at all.
- **Why it matters:** the request is silently lost, and the capture is routed to the wrong project, because nothing
  marks the transcript as bad.
