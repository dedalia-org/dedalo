# WC-2026-12-07-map-sources-delivery — the core names no third-party base map; a map-source default declares `delivery: relay | direct`; `features.geo_provider` and `DEDALO_GEO_PROVIDER` retired

- **Date:** 2026-12-07 (branch `feat/map-sources-delivery`).
- **Decision:** owner ruling 2026-12-07 ("sources only, per-source mode"): the core hard-codes no
  third-party tile provider; OpenStreetMap through the proxy is the only built-in base map; ArcGIS,
  DARE and any other provider become `map_sources` defaults added by administrators, each declaring
  relay (through the tile proxy) or direct (the browser fetches; the CSP `img-src` is built from the
  configured direct hosts). Trigger: the PR #209 review (a docs recipe relayed ArcGIS against core
  policy, while the core itself still drew ArcGIS/DARE directly from hard-coded branches).
- **Shape before (PHP and TS until this entry):**
  - context `features.geo_provider` (FULL geolocation context): `properties.geo_provider ??
    DEDALO_GEO_PROVIDER` (default `VARIOUS`); the client switched on it: `OSM`, `GOOGLE`
    (`L.Google`, never loaded), `ARCGIS` (Esri imagery direct), `NUMISDATA` (DARE + Esri + OSM
    base selector), `VARIOUS`/default (Esri + OSM base selector).
  - `map_sources` default entries: `{id, label?, type, url, params, attribution}`; picker entry
    `{id, label, type, attribution, min_zoom?, max_zoom?, crs?}` — never a URL.
  - static CSP `img-src` hosts: `server.arcgisonline.com dh.gu.se tile.openstreetmap.org`.
- **Shape after (TS):**
  - `features` of the FULL context = `{default_view, tile_direct}` (no `geo_provider`); the SIMPLE
    context is unchanged (`{tile_direct}`). An ontology's `properties.geo_provider` is inert (still
    echoed in `properties`, read by nothing). `DEDALO_GEO_PROVIDER` is out of the config catalog
    (migration map: DROPPED, listed under "NOT HONORED" in sample.env; like every dropped key, a value left in `.env` is ignored without a boot line — the config gates admit no read of an undeclared key).
  - The client map has ONE base layer, OpenStreetMap (`get_osm_layer`: proxy, or the exact OSM
    template where `features.tile_direct` lists `osm`); the provider branches and `L.Google` are gone.
  - A `map_sources` default may carry `delivery`: `"relay"` (absent = relay) or `"direct"`; any other
    value rejects the entry. `direct` requires `type: "xyz"` and a template starting with the literal lower-case `https://` on a plain DNS host (`[a-z0-9.-]`, no trailing dot) and the default port (else rejected) — the ONE verdict the client's `https://` check and the CSP host grammar (`isCspHost`, geo/direct_tile_hosts.ts) share.
    A STORED source (record value) has no `delivery` key — the stored-source validator refuses it as an
    unknown key — so only an administrator's ontology default can be direct.
  - Picker entry gains `delivery` (always) and, for a direct default ONLY, `url` (the template the
    browser fetches). Relayed entries still carry no address.
  - The tile proxy answers a direct default exactly as an unknown one (never relayed).
  - CSP: static `img-src` hosts = `tile.openstreetmap.org` only; the SERVED policy appends the exact
    hosts of every direct default (`geo/direct_tile_hosts.ts`, plain DNS names only, `img-src` only),
    loaded before the first page at boot and re-loaded after every ontology write through the hub
    clearer `reloadConfiguredDirectTileHosts` — COALESCED: a bulk write (one hub fire per node) costs at
    most two reads, the last one started after the last fire (previous list served meanwhile). `SECURITY_HEADERS['Content-Security-Policy']` is a getter read per response.
- **Reason:** project premise — the core must not ship a commercial provider's tiles under its own
  name, nor relay one whose terms forbid it; whether a provider's terms fit an institution's use is the
  institution's decision, stated by the administrator who adds the default. Direct delivery is the
  per-source answer for such providers, scoped by the CSP to exactly the hosts an administrator chose.
- **Gate reconciliation:**
  - `test/parity/component_geolocation_features_differential.test.ts`: the fossil's `geo_provider`
    is lifted off the PHP side by name (asserted present there, absent on TS); everything else strict.
    No fixture edited.
  - `test/unit/xss_csp_tripwire.test.ts`: static host list pinned to `tile.openstreetmap.org`;
    configured half pinned (static + exactly those hosts, img-src only, per-response getter, older load
    never wins, plain DNS names only); the layer scan accepts `get_direct_tile_url` (ONE site) and
    asserts the ArcGIS/DARE/`L.Google` literals are gone from every client script.
  - `test/unit/geo_map_source_lookup_native.test.ts` (delivery parse/reject, stored refusal, picker
    url only for direct, host extraction), `test/unit/map_tile_proxy_native.test.ts` (a direct default
    refused like unknown with no provider reached; the loader reads the real ontology into the CSP; an
    ontology write ALONE — no loader call — adds then removes a direct host from the served img-src, at
    most two reads for a whole-situation upsert; zero residue after the drop),
    `test/unit/ontology_cache_hub_completion.test.ts` (the clearer is registered),
    `test/unit/ontology_derived_cache_generation_guard_native.test.ts` (unguarded-registrant census:
    own load tickets), `xss_csp_tripwire` (the holder is a LEAF: no import),
    `test/unit/structure_context_geolocation_features.test.ts` (no `geo_provider`),
    `test/unit/module_state_tripwire.test.ts` (three allowlisted process-state consts),
    client `test_component_geolocation` (OSM-only base, direct default drawn from its template,
    unusable direct entries not offered; one theme observer per instance, inert after release).
  - Manual: `docs/core/components/component_geolocation.md` (base map, `delivery`, ArcGIS + DARE
    recipes), `docs/core/system/map_tile_proxy.md`, config docs (generated).
- **Owner action, not taken here:** numismatic installations that relied on `NUMISDATA` lose the DARE
  layer until a default is added. A DARE/ArcGIS default on the master ontology's geolocation nodes is a
  master-ontology decision (proposed, never created by code).

## Addendum 2026-12-20 — symbol renamed (plan Q4.3)

`SECURITY_HEADERS` in `src/core/api/static_asset.ts` is now `ENGINE_RESPONSE_HEADERS` (the proxy site's own list in `src/core/install/host/web/site.ts`, also once `SECURITY_HEADERS`, is now `PROXY_SITE_HEADERS`). The CSP getter described above is unchanged; no wire change.
