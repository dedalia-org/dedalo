/**
 * WHERE AN ADDRESS ENDS after a whole definition file: the moves of the file, composed in
 * their order. The media files are renamed ONCE, first name to last (address_carriers.ts
 * FILE_CARRIERS), and the collision preflight (collisions.ts) judges final names — both
 * ask here.
 */

/** A component's value on a record — what names a media file. */
export interface ComponentAddress {
	componentTipo: string;
	sectionTipo: string;
	sectionId: number;
}

/** One tipo move of a file, as the movers run it. */
export type TipoStep =
	| {
			kind: 'component';
			oldTipo: string;
			newTipo: string;
			/** The entry declares that its links join the target's (merge_links.ts). */
			mergeLinks?: boolean;
	  }
	| { kind: 'section'; oldTipo: string; newTipo: string; offset: number };

/** The moves of one definition file, in order. */
export class AddressMap {
	readonly steps: TipoStep[] = [];
	/** move_to_portal: the values of ONE record that went to another, by {@link addressKey}. */
	readonly records = new Map<string, ComponentAddress>();

	/** The address after every move so far. */
	after(address: ComponentAddress): ComponentAddress {
		const moved = this.records.get(addressKey(address));
		if (moved !== undefined) return moved;
		return this.steps.reduce(stepped, address);
	}

	/** Did the file move anything? */
	get empty(): boolean {
		return this.steps.length === 0 && this.records.size === 0;
	}
}

/** One address as a map key. */
export function addressKey(address: ComponentAddress): string {
	return `${address.componentTipo}_${address.sectionTipo}_${address.sectionId}`;
}

/** The address after one step (a component tipo and a section tipo may both be named by one). */
function stepped(address: ComponentAddress, step: TipoStep): ComponentAddress {
	const componentTipo =
		address.componentTipo === step.oldTipo ? step.newTipo : address.componentTipo;
	if (step.kind === 'component' || address.sectionTipo !== step.oldTipo)
		return componentTipo === address.componentTipo ? address : { ...address, componentTipo };
	return { componentTipo, sectionTipo: step.newTipo, sectionId: address.sectionId + step.offset };
}
