---
title: Moving published records with move_tld or move_locator removes their public copies under the old address.
type: fixed
audience: admin
date: 2026-12-23
---
The public databases kept the moved records under the old address, and publishing them again added a second copy that no later unpublish could reach. The move now unpublishes the old copies once it is committed; what the public database does not confirm waits in the pending-unpublish queue. Run the move while the diffusion map still names the old section, and publish the moved sections afterwards. See [what the address moves carry](./core/areas/area_maintenance.md#what-the-address-moves-carry).
