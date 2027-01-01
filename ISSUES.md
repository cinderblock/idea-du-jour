# Issues

## Keep the screen on while "Record to idj" is recording

- **Seen:** Cameron, voice capture 2026-12-21 2:46 PM PST (22:46Z), item
  01MADCJK8WCM4M3KCPF6RXNXTH: "looks like we need
  to update the IDJ recording system to keep the screen on while we're recording."
- **Reproduce:** start "Record to idj" on the iPhone, leave it untouched past the Auto-Lock interval, and watch
  whether the screen sleeps mid-recording.
- **Why it matters:** long captures are the whole point of recording instead of dictating; if the screen locks,
  the recording may stop or be lost.

## Whisper can skip part of a recording, and nothing shows it

- **Seen:** 2027-01-01, testing prompts on the recording of item
  01MB9NZDRWST92M4JG329JV999 (60 s, with background audio
  at the start). Three of the twelve settings tried gave clean text that left out about 20 to 30 seconds of speech.
  Not yet seen in a stored transcript.
- **Reproduce:** send that recording to large-v3 with the prompt "Here's a voice note, with punctuation and capital
  letters." The text goes from the background audio straight to the middle of the note. With
  `response_format=verbose_json`, the segments jump from about 3 s to about 31 s.
- **Why it matters:** unlike a looped transcript, which is now caught and retried, this one looks complete.
