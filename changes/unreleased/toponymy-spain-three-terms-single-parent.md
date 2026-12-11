---
title: Three Spain toponymy terms no longer show under two branches.
type: fixed
audience: user
date: 2026-12-11
---
The 7.0.0-beta.10 Spain toponymy data still gave three terms of Polopos (Granada) two parents:
Castillo de Baños, Haza del Trigo and La Guapa showed under both Polopos and La Mamola. They
now have the single parent La Mamola. A new installation gets the corrected data; an
installation that already has the Spain hierarchy gets it by re-importing it (this discards
the editors' changes to that hierarchy).
