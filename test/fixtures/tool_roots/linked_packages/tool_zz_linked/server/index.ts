// Fixture for tool_availability_native.test.ts: reached only through a symlink
// the test makes in availability/, so the loader refuses it (outside the root).
export const tool = {
	name: 'tool_zz_linked',
	apiActions: {},
	isAvailable: (context: { sectionTipo: string }) => context.sectionTipo === 'test3',
};
