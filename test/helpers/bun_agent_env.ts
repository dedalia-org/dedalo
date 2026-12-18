/**
 * THE ENVIRONMENT A REAL RUN PRINTS UNDER. Bun shortens `bun test` output when it finds an AI
 * agent's variable (measured on 1.4.5: CLAUDECODE, AGENT, REPL_ID): no `(pass)` lines and no
 * end-of-run recap. A gate that reads bun's printed shape and inherits such a variable
 * measures a shape CI never produces, so it spawns with them removed.
 */
const AGENT_VARIABLES = ['CLAUDECODE', 'AGENT', 'REPL_ID'] as const;

export function withoutAgentEnv(
	base: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(base))
		if (value !== undefined && !(AGENT_VARIABLES as readonly string[]).includes(key))
			env[key] = value;
	return env;
}
