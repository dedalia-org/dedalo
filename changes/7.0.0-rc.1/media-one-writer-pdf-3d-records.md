---
title: PDF uploads, 3D posterframes and record deletes no longer overlap with another write of the same media.
type: fixed
audience: user
date: 2026-12-16
wc: WC-2026-12-11-media-component-hold-all-models
---
Two uploads of the same PDF field, a 3D posterframe captured while a new model was being
uploaded, or a record deleted while one of its images was still being processed could mix
the files of both operations, leaving a record that described one file while another was on
disk. Each of these now waits its turn: while one write of a media field is running, the
other is refused with "a build is running", and nothing is changed. Deleting or emptying a
record now also moves an image's annotation drawing to the deleted folder (and restoring the
record brings it back), so a new picture uploaded to the same record no longer shows the
previous drawing. On a translatable 3D or audiovisual field, the posterframe and fragment
actions now work on the language being edited.
