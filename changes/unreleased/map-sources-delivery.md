---
title: Maps no longer load ArcGIS or DARE by themselves; administrators add them as map sources, relayed or loaded directly.
type: changed
audience: admin
date: 2026-12-07
breaking: true
wc: WC-2026-12-07-map-sources-delivery
---
Dédalo itself no longer names a commercial or third-party tile provider: the map's one built-in base layer is OpenStreetMap. The `DEDALO_GEO_PROVIDER` setting and the `geo_provider` property (`OSM`, `ARCGIS`, `NUMISDATA`, `VARIOUS`, `GOOGLE`) are retired and change nothing (the setting is now listed under *Not honored* in `install/sample.env`); remove it from `../private/.env`.

**Action needed** if your maps showed Esri's World Imagery or the DARE atlas of the Roman Empire (the old `VARIOUS` default and `NUMISDATA`): add them as `map_sources` defaults of your geolocation components, with `"delivery": "direct"`. These providers' terms do not allow Dédalo's server to relay their tiles, so the browser loads them itself. Whether their terms fit your use is your decision. Dédalo admits exactly the hosts of your direct sources in the page's security policy, re-reading them after every ontology change. A source can also be `"relay"` (the default), fetched through Dédalo's tile proxy. Ready-to-paste recipes are in [component_geolocation › Properties & options](./core/components/component_geolocation.md#properties--options).
