---
title: The assistant's saved conversations belong to the user who had them and are removed at logout.
type: security
audience: user
date: 2026-11-30
---
The assistant kept its conversations in the browser under a name shared by every user of the
installation, and logging out did not remove them: the next person to log in on the same browser
saw the previous user's conversation, and it was sent again under their session. Now each user's
conversations are kept apart, a different user's are deleted when the assistant opens (another
installation's on the same web address are left alone), and logging out deletes them all — changing
the interface language does not.
