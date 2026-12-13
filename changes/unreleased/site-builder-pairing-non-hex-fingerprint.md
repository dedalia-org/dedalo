---
title: A site builder answering with a malformed pairing fingerprint is refused as a pairing mismatch, not as an internal error.
type: fixed
audience: admin
date: 2026-12-11
---
Before, a wrong daemon at the configured site-builder address whose `/health` answered
with a 64-character fingerprint holding a non-ASCII character made every site-builder
action fail with an internal error and a cryptography message in the server log. Nothing
was sent to it, but the log did not say why. It is now refused like any other wrong daemon:
the curator gets the pairing refusal, and the server log carries the usual
`PAIRING REFUSED` line naming the configuration causes.
