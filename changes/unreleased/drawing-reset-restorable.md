---
title: Deleting an image's last file no longer loses a drawing that had no saved history.
type: fixed
audience: user
date: 2026-12-11
---
When the last file of an image is deleted, Dédalo clears the vector drawing made over it, so the next picture does not open under the old layers. That clear wrote only the emptied value to Time Machine: a drawing that had never been saved through a recorded edit (for example one carried over from an older installation) could not be restored. The clear is now an ordinary audited save: the drawing as it stood is recorded first, so Time Machine can always bring it back, and the record's modification date and every other save step run as for an edit.
