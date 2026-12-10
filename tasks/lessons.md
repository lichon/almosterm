# Lessons

## Ask before building test scaffolding

I proposed a fake-Realtime e2e script (~150 lines: WS handshake, Phoenix-ish
frames) to prove speech with the panel closed; the answer was "no, just keep it
in the app". I had a cheaper decisive check available the whole time — watch
`Network.webSocketCreated` on each CDP target and see *which* document dials.

Rule: when a plan's verification needs new fake infrastructure, look first for
an assertion that observes the real system (which context, which request,
which target) instead of simulating it. If both cost work, say so up front and
let the user choose; don't bundle scaffolding into a plan as if it were free.