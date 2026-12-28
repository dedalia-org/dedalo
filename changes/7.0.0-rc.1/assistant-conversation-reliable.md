---
title: The assistant's conversations no longer mix, stall or hide an unfinished answer.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-agent-conversation-continues
---
Opening another conversation while an answer was arriving saved that answer in the wrong one. Now it
stops the answer and leaves both conversations as they were. A conversation no longer stops working after
about 33 questions, or after a question the model did not answer. An answer cut by its length limit, ended
by the step limit or declined by the model now says so,
also when a local model is cut in the middle of proposing a change. Text written before and after a search is shown,
and saved, as separate messages. While a proposed change waits for your decision or is being applied, the
next question waits too, so the assistant always knows the outcome.
