---
title: Records deleted while the publication server does not answer are always kept for a later attempt, and the attempts are quicker.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
When the deletion from the publication failed as a whole, some targets were not noted as pending and the record stayed
public. They are now noted. A database that does not answer is asked once per attempt instead of once per record.
