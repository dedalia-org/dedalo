---
title: Regenerating a 3D object rebuilds its viewable model.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc:
---
*Regenerate files* with *Delete normalized files* could remove the model that the viewer opens and put nothing
in its place, when the record did not have the name of the uploaded file. The model is now rebuilt from the
original.
