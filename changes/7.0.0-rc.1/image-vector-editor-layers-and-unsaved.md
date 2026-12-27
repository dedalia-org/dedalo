---
title: The image vector editor hides the right layer and asks before a drawing is lost.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
- After a layer had been deleted, the eye of a layer hid another one, or none. It now hides its own.
- A layer saved as hidden opened visible, and the next save put it back in the published image. It opens hidden and stays hidden.
- Clicking a drawing mark in a text shows that layer alone on screen, as before, but the next save no longer writes the other layers as invisible.
- A drawing that is not saved counts as an unsaved change: leaving the record asks first.
- Selecting a shape is no longer a step of the undo history, so Ctrl+Z undoes the last thing you did.
- Once the editor had been opened, copying any text of the page put the drawing on the clipboard. Copy takes the drawing only when a shape is selected on the canvas.
