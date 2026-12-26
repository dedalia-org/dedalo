# WC-2026-12-24-diffusion-external-image-address — an image that lives on another site publishes that address

- **Date:** 2026-12-24.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/core/media/component_emit.ts` (`externalImageAddress`),
  `src/diffusion/resolve/resolver.ts`.
- **Shape before (PHP):** v6 component_image published the address held by the link component its
  `properties.external_source` names. TS before this entry published the path of a local file that
  does not exist; only the edit form showed the external address.
- **Shape after (TS):** a `component_image` column publishes that address, when it is http(s), in place
  of the file path. The same rule as the edit form decides when an image is external.
- **Unchanged:** an image without `external_source`, or whose link holds no address: the file path.
- **Reason:** a published path to a missing file is a broken image.
- **Gate reconciliation:** no fixture edit. Gates: `test/unit/diffusion_ddo_hop_native.test.ts` (`image`). Repair on an install: publish again the records with
  external images.
- **Addendum 2026-12-26:** no change of shape. An address of any other scheme (`javascript:`, `data:`,
  `file:`), or of none, is not published: the column keeps the file path. The scheme is read in any
  case (`HTTPS://`). Gate: `test/unit/diffusion_option_refusals_native.test.ts`.
