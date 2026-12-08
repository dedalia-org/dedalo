---
title: Opening the maintenance panel can no longer move a table's id sequence backwards.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
---
The sequence check that runs when the maintenance panel loads repairs an id sequence that lags its table. It set the sequence to an id read moments earlier, so under concurrent inserts it could rewind the sequence below rows just written and make the next saves fail with duplicate keys. The repair is now one statement that takes the higher of the table's highest id and the sequence's own value, so it only ever moves a sequence forward.
