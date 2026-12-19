import { describe, it, expect } from 'vitest';
import { replay, EngineState } from '../src/engine/engine';

function state(answers: string[], seed = '42', first = 0): EngineState {
	const reply = replay({ seed, first, answers });
	if (!reply.ok) {
		throw new Error(`${reply.error} at ${reply.at}`);
	}
	return reply.state;
}

describe('rbelote engine', () => {
	it('deals five cards each and asks the first seat', () => {
		const table = state([], '42', 1);
		expect(table.request).toMatchObject({ kind: 'take', position: 1 });
		expect(table.dealer).toBe(0);
		expect(table.hands.map((hand) => hand.length)).toEqual([5, 5, 5, 5]);
		expect(table.cardReturned).toMatch(/^(heart|spade|diamond|club)_\d\d$/);
		// the same log always gives the same table
		expect(state([], '42', 1)).toEqual(table);
		expect(state([], '43', 1).hands).not.toEqual(table.hands);
	});

	it('plays a whole deal with the bot of the engine', () => {
		const answers: string[] = [];
		let table = state(answers);
		while (table.deals.length === 0) {
			answers.push(table.bot!);
			table = state(answers);
		}
		const deal = table.deals[0];
		expect(deal.attack + deal.defense).toBe(162);
		expect(table.request.kind).toBe('deal');
		expect(table.lastTrick?.plays).toHaveLength(4);
		expect(table.points[0] + table.points[1] + table.litige).toBeGreaterThanOrEqual(162);
	});

	it('refuses what the rules do not allow', () => {
		expect(replay({ seed: '42', first: 0, answers: ['heart_07'] })).toMatchObject({ ok: false, at: 0 });
		expect(replay({ seed: 'not a number', first: 0, answers: [] }).ok).toBe(false);
		const table = state(['take']);
		const leader = table.request.position;
		const foreign = table.hands[(leader + 1) % 4][0];
		expect(replay({ seed: '42', first: 0, answers: ['take', foreign] })).toMatchObject({ ok: false, at: 1 });
	});
});
