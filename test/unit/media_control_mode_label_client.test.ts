/**
 * media_control's "Use config file value (…)" option (render_media_control.js) named an
 * UNCONFIGURED install's mode '(off)' — the opposite of what is enforced: with no mode key
 * (and the v6 legacy `false`, which E6 ignores) the fail-closed default 'publication'
 * applies. The label now comes from the server's `config_layer` ({mode, source}:
 * protection.ts resolveConfigLayerMode) through the pure `config_mode_label`
 * (mode_view.js), never from the raw keys.
 *
 * Legs: (1) the pure label for every layer, (2) the SERVER's layer for the real states,
 * driven through the env reader (unset, legacy false, legacy true, explicit false), fed to
 * the label — an unconfigured install never reads 'off'; (3) the render calls the label
 * with the widget value and no longer derives it from config_mode / legacy_protect.
 * Mutant: the old ternary restored (unset → 'off') → leg 2 red.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config_mode_label } from '../../client/dedalo/core/area_maintenance/widgets/media_control/js/mode_view.js';
import { config } from '../../src/config/config.ts';
import { resolveConfigLayerMode } from '../../src/core/media/protection.ts';

const DIR = join(
	import.meta.dir,
	'../../client/dedalo/core/area_maintenance/widgets/media_control/js',
);
const render = readFileSync(join(DIR, 'render_media_control.js'), 'utf8');

const KEYS = ['DEDALO_MEDIA_ACCESS_MODE', 'DEDALO_PROTECT_MEDIA_FILES'] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

/** Set (or, with null, blank — readEnv treats '' as unset here) both raw keys for one leg. */
function withEnv(mode: string | null, legacy: string | null): void {
	process.env.DEDALO_MEDIA_ACCESS_MODE = mode ?? '';
	process.env.DEDALO_PROTECT_MEDIA_FILES = legacy ?? '';
}

afterEach(() => {
	for (const key of KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
});

describe('media_control: the config option names what the configuration decides', () => {
	test('1 — the pure label, per layer', () => {
		expect(config_mode_label({ config_layer: { mode: 'publication', source: 'default' } })).toBe(
			'unconfigured — fail-closed default: publication',
		);
		expect(config_mode_label({ config_layer: { mode: 'private', source: 'legacy' } })).toBe(
			'private (legacy DEDALO_PROTECT_MEDIA_FILES)',
		);
		expect(config_mode_label({ config_layer: { mode: false, source: 'env' } })).toBe('off');
		expect(config_mode_label({ config_layer: { mode: 'private', source: 'env' } })).toBe('private');
		// an older server (no config_layer) is unknown — never a guessed mode
		expect(config_mode_label({ config_mode: null, legacy_protect: null })).toBe('unknown');
		expect(config_mode_label(null)).toBe('unknown');
	});

	test('2 — the server layer for the real states: unconfigured never reads off', () => {
		// unset, and the v6 sample legacy `false` (ignored, E6): both UNCONFIGURED
		for (const legacy of [null, 'false']) {
			withEnv(null, legacy);
			const layer = resolveConfigLayerMode();
			expect(layer.source).toBe('default');
			const label = config_mode_label({ config_layer: layer });
			expect(label).toContain('unconfigured');
			expect(label).not.toBe('off');
		}
		withEnv(null, 'true');
		expect(resolveConfigLayerMode().source).toBe('legacy');
		withEnv('false', null);
		expect(resolveConfigLayerMode().source).toBe('env');
		// the mode the label names is the one the engine enforces (read once at boot)
		expect(resolveConfigLayerMode().mode).toBe(config.features.mediaAccessMode);
	});

	test('3 — the render labels the option from the widget value, not the raw keys', () => {
		expect(render).toContain("import {config_mode_label} from './mode_view.js'");
		expect(render).toContain('Use config file value (${config_mode_label(value)})');
		const start = render.indexOf('const ar_options');
		expect(start).toBeGreaterThan(0);
		const block = render.slice(start - 600, start);
		expect(block).not.toContain('value.config_mode');
		expect(block).not.toContain('value.legacy_protect');
	});
});
