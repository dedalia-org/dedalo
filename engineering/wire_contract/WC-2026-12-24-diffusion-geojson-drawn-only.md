# WC-2026-12-24-diffusion-geojson-drawn-only — `get_geojson_data` can leave out the single point

- **Date:** 2026-12-24.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/resolve/ddo_fns.ts` (`buildGeojsonLayers`), `resolver.ts`.
- **Shape before (PHP):** v6 published the latitude and longitude of a record with no drawn shape only when
  its column asked for that fallback. TS always publishes it.
- **Shape after (TS):** the ddo option `point_fallback: "omit"` publishes drawn shapes only.
  `"publish"` is the default; any other value refuses the compile.
- **Unchanged:** every column without the option.
- **Reason:** a map can tell a drawn place from a bare position.
- **Gate reconciliation:** no fixture edit. Gates: `test/unit/diffusion_ddo_fns.test.ts` (`point_fallback`).
