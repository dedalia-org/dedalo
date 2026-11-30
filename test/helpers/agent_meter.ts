/**
 * Agent-loop meters for the offline gates (RCX-030: `runAgent` requires one).
 *
 * `TEST_METER` admits every reservation — for gates that do not measure spend.
 * `recordingMeter()` admits too and records every reserve/settle pair, so a
 * gate can assert what the loop reserved before each provider call.
 */

import type { AgentTurnMeter } from '../../src/ai/agent/loop.ts';

export const TEST_METER: AgentTurnMeter = {
	outputTokensPerTurn: 1024,
	reserve: async () => ({ settle: async () => {} }),
};

export interface MeterLog {
	reserved: number[];
	settled: (number | null)[];
}

export function recordingMeter(outputTokensPerTurn = 1024): AgentTurnMeter & { log: MeterLog } {
	const log: MeterLog = { reserved: [], settled: [] };
	return {
		outputTokensPerTurn,
		log,
		reserve: async (tokens) => {
			log.reserved.push(tokens);
			return {
				settle: async (reported) => {
					log.settled.push(reported);
				},
			};
		},
	};
}
