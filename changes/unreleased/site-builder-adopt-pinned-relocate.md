---
title: Site builder: `provision adopt` no longer moves a tree a planted link names
type: security
audience: admin
date: 2026-12-11
---
Adopting a pre-instance install moves each release store and the audit trail into the new
layout, as root. Those trees sit under roots the old service user owns. Before, a symbolic
link planted on the way (for example `PREPROD_ROOT/.releases` pointing elsewhere) made root
move whatever it named — another museum's store, or a system directory — into this
museum's webspace. Now the move refuses a link in any directory root does not own alone,
and it moves only a real directory (or, for the audit trail, a regular file) owned by the
service user named in the old unit. A refused step names the path and moves nothing. The
same pinned walk now covers the files `provision remove` deletes. See
[Adopting an existing single install](./administration/site_builder.md#adopting-an-existing-single-install).
