---
title: Resetting a thesaurus to its shipped terms now records every term it deletes in the Time Machine.
type: fixed
audience: admin
date: 2026-11-30
---
Maintenance › Add hierarchy › Reset deletes all the terms of the chosen thesauri, including terms your curators added or edited, and loads the shipped ones again. Until now that deletion left no trace: the Time Machine showed no deletion, no user and no date for those terms. Each deleted term now gets the same Time Machine deletion entry as a term deleted by hand, with the whole record as it was, the user who ran the reset and the time, written in the same transaction as the reset. A reset that fails leaves no entries. The ids of deleted terms are also no longer reused by new terms. A shipped term that the reset loads again at the same id starts a new history: the Time Machine no longer lists it as deleted, and its history no longer offers the discarded pre-reset version to restore or preview. The same applies to a plain Import of a thesaurus whose terms were all deleted by hand. The terms it loads again start a new history and are not listed as deleted. Records in other sections of that thesaurus keep their full history.
