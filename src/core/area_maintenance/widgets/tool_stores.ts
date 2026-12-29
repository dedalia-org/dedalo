/**
 * tool_stores widget — the directories the tools keep files in, and the way out when one
 * belongs to another installation.
 *
 * A tool declares its store on its contract (tools/module.ts artifactStore; tool_export's
 * export files today), so this panel names no tool. A store is claimed by ONE installation;
 * after a database rename or a copied private directory it names another one and the tool
 * refuses to work. Only a person can tell that from two installations sharing a directory:
 * the panel shows what is known (last activity, whether it is being written to) and the
 * SUPERUSER sets the old content aside. Nothing is deleted.
 */

import { DedaloError } from '../../errors/dedalo_error.ts';
import { reportDegraded } from '../../errors/swallow.ts';
import type { Principal } from '../../security/permissions.ts';
import { toolArtifactStores } from '../../tools/loader.ts';
import type { ToolArtifactStore, ToolStoreStatus } from '../../tools/module.ts';
import { requireDoorSuperuser } from '../../update/door_class.ts';
import { refuseAction, type WidgetModule, type WidgetResponse } from './support.ts';

/** One store as the panel lists it. */
interface ToolStoreRow extends ToolStoreStatus {
	tool: string;
}

/** Null when the tool's own inspection failed: the log says why. */
async function inspectStore(store: ToolArtifactStore): Promise<ToolStoreStatus | null> {
	try {
		return await store.inspect();
	} catch (error) {
		reportDegraded('tool_stores', 'inspect_failed', error);
		return null;
	}
}

const UNREADABLE: ToolStoreStatus = {
	state: 'unusable',
	path: '',
	owner: null,
	entries: 0,
	last_activity: null,
	in_use: false,
	set_aside: [],
};

/** Every store: one that cannot be inspected is listed as unusable and hides no other. */
async function storeRows(): Promise<ToolStoreRow[]> {
	const stores = await toolArtifactStores();
	return Promise.all(
		stores.map(async ({ tool, store }) => ({
			tool,
			...((await inspectStore(store)) ?? UNREADABLE),
		})),
	);
}

/** Run one store's set-aside; an unexpected failure answers a public sentence. */
async function setAside(store: ToolArtifactStore, owner: string) {
	try {
		return await store.setAside(owner);
	} catch (error) {
		if (error instanceof DedaloError) throw error;
		throw new DedaloError('maintenance.action_failed', {
			publicMessage: 'Error. The store could not be set aside. See the server log.',
			cause: error,
		});
	}
}

async function toolStoresGetValue(): Promise<WidgetResponse> {
	return { data: { stores: await storeRows() } };
}

/** tool_stores.set_aside — options: { tool, owner } (the `owner` the operator was shown). */
async function toolStoresSetAside(
	options: Record<string, unknown>,
	principal: Principal,
): Promise<WidgetResponse> {
	requireDoorSuperuser('tool_stores.set_aside', principal);
	const { tool, owner } = options;
	const found = (await toolArtifactStores()).find((entry) => entry.tool === tool);
	if (found === undefined) refuseAction('Error. This tool keeps no store.');
	if (typeof owner !== 'string') refuseAction('Error. owner is missing.');
	const { path, moved } = await setAside(found.store, owner);
	return { data: { path, moved, stores: await storeRows() } };
}

export const widget: WidgetModule = {
	spec: {
		id: 'tool_stores',
		category: 'integrity',
		label: { kind: 'label', key: 'tool_stores' },
	},
	apiActions: {
		set_aside: toolStoresSetAside,
	},
	getValue: toolStoresGetValue,
};
