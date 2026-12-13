/**
 * RCY-228 — the API_WEB_USER_CODE_MULTIPLE doc must name EVERY role the maintenance
 * rule really admits, because the maintenance dashboard shows those codes to all of them.
 *
 * The prose said "global administrators"; the rule (security/permissions.ts
 * canAccessMaintenanceArea) also opens the area to a DEVELOPER whose profile grants it.
 * An operator sizing who may see the publication API codes read the doc and under-counted.
 *
 * Outcome, not spelling: the admitted roles are MEASURED by asking the real rule about
 * the maintenance personas (test/helpers/maintenance_persona_fixture.ts — one user per
 * cell of the truth table), and only then is the doc held to them. A role the rule
 * starts or stops admitting changes what the doc must say.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { DIFFUSION_KEYS } from '../../src/config/catalog/diffusion.ts';
import { canAccessMaintenanceArea, resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	installMaintenancePersonas,
	MAINTENANCE_PERSONAS,
	removeMaintenancePersonas,
} from '../helpers/maintenance_persona_fixture.ts';

/** How the doc names each persona role (the fixture labels start with the role). */
const ROLE_WORDS: ReadonlyArray<readonly [labelPrefix: string, docWord: RegExp]> = [
	['admin', /global administrators?/i],
	['developer', /developers?/i],
	['no role', /every user/i],
];

beforeAll(installMaintenancePersonas);
afterAll(removeMaintenancePersonas);

describe('RCY-228 — who sees the publication API codes', () => {
	test('the doc names the superuser and every role the maintenance rule admits', async () => {
		const doc = DIFFUSION_KEYS.API_WEB_USER_CODE_MULTIPLE.doc;
		expect(await canAccessMaintenanceArea(await resolvePrincipal(-1))).toBe(true);
		expect(doc).toMatch(/superuser/i);

		const admitted = new Set<string>();
		for (const persona of MAINTENANCE_PERSONAS) {
			const open = await canAccessMaintenanceArea(await resolvePrincipal(persona.userId));
			expect({ persona: persona.label, open }).toEqual({
				persona: persona.label,
				open: persona.open,
			});
			if (!open) continue;
			const role = ROLE_WORDS.find(([prefix]) => persona.label.startsWith(prefix));
			expect(role, `no doc word for persona '${persona.label}'`).toBeDefined();
			admitted.add(role?.[0] ?? '');
		}
		// The measurement is not vacuous: at least two roles are admitted today.
		expect(admitted.size).toBeGreaterThanOrEqual(2);
		for (const [prefix, word] of ROLE_WORDS) {
			if (admitted.has(prefix))
				expect({ role: prefix, named: word.test(doc) }).toEqual({ role: prefix, named: true });
		}
	});
});
