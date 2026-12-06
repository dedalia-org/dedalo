---
title: Restoring or saving one language of a translatable media field no longer removes the other languages' files.
type: fixed
audience: user
date: 2026-12-06
wc: WC-2026-12-06-translatable-media-lanes, WC-2026-12-06-translatable-image-svg-envelope
---
An image, audio, video or document field can hold one file per language. Restoring a Time Machine
entry of such a field, saving it, or reverting a batch process that changed it put back every
language as it stood at that moment, so a file added later in another language was removed from
the record (the file itself stayed on disk).

The history of such a field is now kept per language, like a translatable text field: each
language's timeline lists its own entries, and a restore, a save or a batch revert in one language
leaves the other languages as they are. Entries recorded before this change still restore, one
language at a time, and appear in every language's timeline.

When a record is shown in one language, an image, audio, video or document field now presents that
language's file first, so drawing on an image edits the file of the language you are viewing.
Saving changes to another language's file from a different language is refused with a message
naming the file's language, instead of copying that file into the current language.

A translatable image's drawings now show in the edit view, each over its own language's image:
before, the editor showed no drawing for such an image, or a drawing made before the field became
translatable was laid over every language's image.
