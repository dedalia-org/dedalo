---
title: The move_lang transform now moves v7 data, and moves its history only with it.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-move-lang-v7-items
---
The *move_lang* maintenance transform moved no data in a v7 database, yet relabelled every Time Machine row of the component to the target language. It now relabels the language of the component's values, and the history of exactly the records whose values moved. A record that already holds a value with the same id in the target language is still refused and reported. See [Updates](./administration/updates/index.md).
