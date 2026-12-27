---
title: A page no longer waits for ever when the connection drops in the middle of an answer.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
A list or a record whose data stopped arriving halfway left the page waiting, with no message. The request is now given up, and tried again, when nothing more arrives for its time limit. An answer that is slow but keeps arriving is read to the end.
