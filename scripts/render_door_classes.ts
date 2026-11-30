/**
 * Re-render the maintenance page's per-operation rule table from DOOR_CLASSES
 * (src/core/update/door_class_table.ts — RCX-295). Run after any change to
 * src/core/update/door_class.ts; the gate
 * test/unit/maintenance_door_doc_table_native.test.ts is red until you do.
 *
 *   bun run scripts/render_door_classes.ts
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	currentDoorClassBlock,
	DOOR_TABLE_PAGE,
	renderDoorClassTable,
} from '../src/core/update/door_class_table.ts';

const path = join(import.meta.dir, '..', DOOR_TABLE_PAGE);
const page = readFileSync(path, 'utf8');
const block = currentDoorClassBlock(page);
if (block === null) {
	console.error(`${DOOR_TABLE_PAGE}: the door-classes markers are missing`);
	process.exit(1);
}
writeFileSync(path, page.replace(block, renderDoorClassTable()));
console.log(`${DOOR_TABLE_PAGE}: door-classes table rendered`);
