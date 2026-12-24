/**
 * The bytes of a REAL country-bearing .mmdb (MaxMind's own test database —
 * test/fixtures/geoip/README.md), for the gates that stand in for a good download:
 * a stub text is not a database, and the download door refuses one (RDA-1710).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const MMDB_BYTES: Buffer = readFileSync(
	join(import.meta.dir, '../fixtures/geoip/GeoLite2-City-Test.mmdb'),
);
