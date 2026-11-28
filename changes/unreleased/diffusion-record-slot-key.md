---
title: Published fields that join values from several linked sections no longer merge two different records that share an id.
type: fixed
audience: user
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-diffusion-record-slot-key
---
A publication field can read a portal or autocomplete that points to more than one
section — for example a coin's *Collection*, which may link a person and an entity.
When the person and the entity happened to have the same record number, the
publication treated them as one record and joined their texts with the field
separator ("Pérez Juan Museo") instead of the record separator ("Pérez Juan | Museo").
Each linked record is now identified by its section and its number together. Fields
whose linked records never shared a number publish exactly as before; republish the
affected sections to correct already-published values.
