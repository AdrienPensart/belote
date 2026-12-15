import { runInDurableObject } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import type { QueueState } from '../src/services/QueueService';
import type { FullTable } from '../src/db/schema.types';
import type { MyDurableObject } from '../src/durable';

const worker = (exports as any).default as { fetch: (input: string, init?: RequestInit) => Promise<Response> };
const BASE = 'http://example.com';
const stub = env.MY_DURABLE_OBJECT.getByName('belote');

async function createAccount(pseudo: string): Promise<string> {
	const response = await worker.fetch(`${BASE}/createAccount`, {
		method: 'POST',
		body: JSON.stringify({ pseudo, password: 'secret-password', email: `${pseudo}@example.com` }),
	});
	expect(response.status).toBe(200);
	return await response.text();
}

async function post(path: string, token: string, body: unknown): Promise<Response> {
	return await worker.fetch(BASE + path, { method: 'POST', body: JSON.stringify(body), headers: { Authorization: token } });
}

async function queues(token: string): Promise<{ [name: string]: QueueState }> {
	const response = await worker.fetch(`${BASE}/queues`, { headers: { Authorization: token } });
	expect(response.status).toBe(200);
	const states = (await response.json()) as QueueState[];
	return Object.fromEntries(states.map((state) => [state.name, state]));
}

async function playingTables(token: string): Promise<FullTable[]> {
	const response = await worker.fetch(`${BASE}/tables`, { headers: { Authorization: token } });
	return ((await response.json()) as FullTable[]).filter((fullTable) => !fullTable.table.panama);
}

describe('Game mode queues', () => {
	it('has one queue per game mode and a player waits in one at most', async () => {
		const token = await createAccount('queuesolo');
		let state = await queues(token);
		expect(Object.keys(state).sort()).toEqual(['Belote', 'Coinche']);
		expect(state.Belote.tableSize).toBe(4);

		// joining a queue takes the player out of the "ready" players of the regular distribution
		await post('/user/changeUserState', token, { ready: true });
		expect(((await (await worker.fetch(`${BASE}/me`, { headers: { Authorization: token } })).json()) as { ready: boolean }).ready).toBe(
			true,
		);
		expect((await post('/queue/join', token, { gameModeId: state.Belote.gameModeId })).status).toBe(200);
		expect(((await (await worker.fetch(`${BASE}/me`, { headers: { Authorization: token } })).json()) as { ready: boolean }).ready).toBe(
			false,
		);
		expect((await post('/queue/join', token, { gameModeId: state.Coinche.gameModeId })).status).toBe(200);
		state = await queues(token);
		expect(state.Belote.players).toEqual([]);
		expect(state.Coinche.players).toMatchObject([{ pseudo: 'queuesolo', vote: null }]);
		// the arrival date is kept, to know for how long the player has been waiting
		expect(state.Coinche.players[0].joinedAt).toBeGreaterThan(Date.now() - 60000);
		expect(state.Coinche.players[0].waitingSeconds).toBeLessThan(60);

		// no vote while the queue cannot fill two tables
		expect((await post('/queue/vote', token, { vote: 'start' })).status).toBe(400);
		// a game mode without queue is refused: Tarot (id 4 in the seed data), or an unknown one
		expect((await post('/queue/join', token, { gameModeId: 4 })).status).toBe(400);
		expect((await post('/queue/join', token, { gameModeId: 999 })).status).toBe(400);

		expect((await post('/queue/join', token, { gameModeId: null })).status).toBe(200);
		expect((await queues(token)).Coinche.players).toEqual([]);
	});

	it('gives the waiting time of each Panama player, in a queue or not', async () => {
		const token = await createAccount('panamawaiter');
		const panamaUser = async () => {
			const response = await worker.fetch(`${BASE}/tables`, { headers: { Authorization: token } });
			const panama = ((await response.json()) as FullTable[]).find((fullTable) => fullTable.table.panama)!;
			return panama.teams[0].users.find((user) => user.pseudo === 'panamawaiter')!;
		};
		const setWaitingSince = async (timestamp: number) =>
			await runInDurableObject(stub, async (instance: MyDurableObject) => {
				instance.ctx.storage.sql.exec('UPDATE users SET queueJoinedAt = ? WHERE pseudo = ?', timestamp, 'panamawaiter');
			});

		// not ready, in no queue: not waiting
		let user = await panamaUser();
		expect(user.queueGameModeId).toBeNull();
		expect(user.ready).toBe(false);
		expect(user.waitingSeconds).toBeUndefined();

		// the waiting time starts when the player says they are ready
		await post('/user/changeUserState', token, { ready: true });
		expect((await panamaUser()).waitingSeconds).toBeLessThan(60);
		await setWaitingSince(Date.now() - 10 * 60 * 1000);
		expect((await panamaUser()).waitingSeconds).toBeGreaterThanOrEqual(600);
		// it keeps running through changes that leave them ready
		await post('/user/changeUserState', token, { ready: true, canPlayTarot: true });
		expect((await post('/queue/join', token, { gameModeId: null })).status).toBe(200);
		expect((await panamaUser()).waitingSeconds).toBeGreaterThanOrEqual(600);
		// no longer ready: back to zero, and from zero when ready again
		await post('/user/changeUserState', token, { ready: false });
		expect((await panamaUser()).waitingSeconds).toBeUndefined();
		await post('/user/changeUserState', token, { ready: true });
		expect((await panamaUser()).waitingSeconds).toBeLessThan(60);

		// in a queue, the waiting time is the one of the queue (joining it makes the player not ready)
		const coincheId = (await queues(token)).Coinche.gameModeId;
		expect((await post('/queue/join', token, { gameModeId: coincheId })).status).toBe(200);
		expect((await panamaUser()).waitingSeconds).toBeLessThan(60);
		await setWaitingSince(Date.now() - 5 * 60 * 1000);
		user = await panamaUser();
		expect(user.ready).toBe(false);
		expect(user.waitingSeconds).toBeGreaterThanOrEqual(300);
		expect((await queues(token)).Coinche.players[0].waitingSeconds).toBeGreaterThanOrEqual(300);

		// leaving it: not ready, so not waiting any more
		expect((await post('/queue/join', token, { gameModeId: null })).status).toBe(200);
		user = await panamaUser();
		expect(user.queueGameModeId).toBeNull();
		expect(user.waitingSeconds).toBeUndefined();
	});

	it('votes at two complete tables, waits for one more table, then distributes on a majority', async () => {
		const tokens: string[] = [];
		for (let index = 0; index < 13; index++) {
			tokens.push(await createAccount(`queueplayer${index}`));
		}
		const beloteId = (await queues(tokens[0])).Belote.gameModeId;

		// 7 players: not enough for two tables
		for (const token of tokens.slice(0, 7)) {
			await post('/queue/join', token, { gameModeId: beloteId });
		}
		expect((await queues(tokens[0])).Belote.voteOpen).toBe(false);

		// the 8th player opens the vote
		await post('/queue/join', tokens[7], { gameModeId: beloteId });
		let belote = (await queues(tokens[0])).Belote;
		expect(belote.completeTables).toBe(2);
		expect(belote.voteOpen).toBe(true);

		// nothing is decided before everyone has answered, even with 7 identical votes out of 8
		for (const token of tokens.slice(0, 7)) {
			await post('/queue/vote', token, { vote: 'start' });
		}
		belote = (await queues(tokens[0])).Belote;
		expect(belote.voteOpen).toBe(true);
		expect(belote.startVotes).toBe(7);
		expect(await playingTables(tokens[0])).toEqual([]);

		// a vote can be changed; a 4-4 tie means waiting, until a third table can be filled
		for (const token of tokens.slice(0, 4)) {
			await post('/queue/vote', token, { vote: 'wait' });
		}
		expect((await queues(tokens[0])).Belote.waitVotes).toBe(4);
		await post('/queue/vote', tokens[7], { vote: 'start' });
		belote = (await queues(tokens[0])).Belote;
		expect(belote.voteOpen).toBe(false);
		expect(belote.minTables).toBe(3);
		expect(belote.waitVotes).toBe(0);
		expect(await playingTables(tokens[0])).toEqual([]);

		for (const token of tokens.slice(8, 11)) {
			await post('/queue/join', token, { gameModeId: beloteId });
		}
		expect((await queues(tokens[0])).Belote.voteOpen).toBe(false);
		// 13 players: three complete tables and one player too many
		await post('/queue/join', tokens[11], { gameModeId: beloteId });
		await post('/queue/join', tokens[12], { gameModeId: beloteId });
		belote = (await queues(tokens[0])).Belote;
		expect(belote.voteOpen).toBe(true);
		expect(belote.completeTables).toBe(3);

		// 7 "start" against 6 "wait": distributed only when the 13th player has answered
		for (const token of tokens.slice(0, 7)) {
			await post('/queue/vote', token, { vote: 'start' });
		}
		for (const token of tokens.slice(7, 12)) {
			await post('/queue/vote', token, { vote: 'wait' });
		}
		expect(await playingTables(tokens[0])).toEqual([]);
		await post('/queue/vote', tokens[12], { vote: 'wait' });

		const tables = await playingTables(tokens[0]);
		expect(tables.length).toBe(3);
		for (const fullTable of tables) {
			expect(fullTable.table.name).toMatch(/^Table \d+ \(Belote\)$/);
			expect(fullTable.teams.map((team) => team.users.length)).toEqual([2, 2]);
		}
		// the last arrival is still waiting, and the next vote needs two tables again
		belote = (await queues(tokens[0])).Belote;
		expect(belote.players).toMatchObject([{ pseudo: 'queueplayer12', vote: null }]);
		expect(belote.minTables).toBe(2);
	});

	it('lets an admin move a player to a queue', async () => {
		const admin = await createAccount('queueadmin');
		await runInDurableObject(stub, async (_instance: MyDurableObject, state) => {
			state.storage.sql.exec("UPDATE users SET admin = 1 WHERE pseudo = 'queueadmin'");
		});
		const player = await createAccount('queuemoved');
		const coincheId = (await queues(admin)).Coinche.gameModeId;

		expect((await post('/admin/users/queue', player, { pseudo: 'queuemoved', gameModeId: coincheId })).status).toBe(403);
		expect((await post('/admin/users/queue', admin, { pseudo: 'queuemoved', gameModeId: coincheId })).status).toBe(200);
		expect((await queues(admin)).Coinche.players.map((queued) => queued.pseudo)).toContain('queuemoved');

		expect((await post('/admin/users/queue', admin, { pseudo: 'nobody', gameModeId: coincheId })).status).toBe(400);
		expect((await post('/admin/users/queue', admin, { pseudo: 'queuemoved', gameModeId: null })).status).toBe(200);
		expect((await queues(admin)).Coinche.players.map((queued) => queued.pseudo)).not.toContain('queuemoved');
	});

	it('lets an admin force the distribution of a queue', async () => {
		const admin = await createAccount('queueforcer');
		await runInDurableObject(stub, async (_instance: MyDurableObject, state) => {
			state.storage.sql.exec("UPDATE users SET admin = 1 WHERE pseudo = 'queueforcer'");
		});
		const coincheId = (await queues(admin)).Coinche.gameModeId;
		const before = (await playingTables(admin)).length;

		// 3 players: no complete table to distribute
		for (let index = 0; index < 5; index++) {
			const token = await createAccount(`queueforced${index}`);
			if (index === 3) {
				expect((await post(`/admin/queues/distribute?gameModeId=${coincheId}`, admin, {})).status).toBe(400);
				expect((await post(`/admin/queues/distribute?gameModeId=${coincheId}`, token, {})).status).toBe(403);
			}
			await post('/queue/join', token, { gameModeId: coincheId });
		}

		// 5 players: one table without any vote, the last arrival keeps waiting
		const response = await post(`/admin/queues/distribute?gameModeId=${coincheId}`, admin, {});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ tablesCreated: 1 });
		const tables = await playingTables(admin);
		expect(tables.length).toBe(before + 1);
		expect(tables.some((fullTable) => /\(Coinche\)$/.test(fullTable.table.name))).toBe(true);
		expect((await queues(admin)).Coinche.players).toMatchObject([{ pseudo: 'queueforced4', vote: null }]);
	});

	it('lets an admin vote for a player', async () => {
		const admin = await createAccount('queuevoter');
		await runInDurableObject(stub, async (_instance: MyDurableObject, state) => {
			state.storage.sql.exec("UPDATE users SET admin = 1 WHERE pseudo = 'queuevoter'");
		});
		const coincheId = (await queues(admin)).Coinche.gameModeId;
		// start from an empty queue: a player left by another test would never answer the vote
		await post(`/admin/queues/empty?gameModeId=${coincheId}`, admin, {});
		const tokens: string[] = [];
		for (let index = 0; index < 8; index++) {
			tokens.push(await createAccount(`queuevoted${index}`));
			await post('/admin/users/queue', admin, { pseudo: `queuevoted${index}`, gameModeId: coincheId });
		}
		let coinche = (await queues(admin)).Coinche;
		expect(coinche.voteOpen).toBe(true);

		expect((await post('/admin/users/vote', tokens[0], { pseudo: 'queuevoted0', vote: 'start' })).status).toBe(403);
		expect((await post('/admin/users/vote', admin, { pseudo: 'queuevoted0', vote: 'maybe' })).status).toBe(400);
		// the admin is in no queue: nothing to vote on
		expect((await post('/admin/users/vote', admin, { pseudo: 'queuevoter', vote: 'start' })).status).toBe(400);

		expect((await post('/admin/users/vote', admin, { pseudo: 'queuevoted0', vote: 'wait' })).status).toBe(200);
		coinche = (await queues(admin)).Coinche;
		expect(coinche.players.find((player) => player.pseudo === 'queuevoted0')?.vote).toBe('wait');

		// once the admin has voted for all of them, the tables are distributed: 8 players fill the
		// tables exactly, which changes nothing to the rule (5 "start" against 3 "wait" is enough)
		const before = (await playingTables(admin)).length;
		for (let index = 0; index < 8; index++) {
			await post('/admin/users/vote', admin, { pseudo: `queuevoted${index}`, vote: index < 5 ? 'start' : 'wait' });
		}
		expect((await playingTables(admin)).length).toBe(before + 2);
	});

	it('lets an admin empty a queue, and log out everyone else', async () => {
		const admin = await createAccount('queuecleaner');
		await runInDurableObject(stub, async (_instance: MyDurableObject, state) => {
			state.storage.sql.exec("UPDATE users SET admin = 1 WHERE pseudo = 'queuecleaner'");
		});
		const beloteId = (await queues(admin)).Belote.gameModeId;
		const first = await createAccount('queuecleaned0');
		const second = await createAccount('queuecleaned1');
		await post('/queue/join', first, { gameModeId: beloteId });
		await post('/queue/join', second, { gameModeId: beloteId });
		const queued = (await queues(admin)).Belote.players.length;
		expect(queued).toBeGreaterThanOrEqual(2);

		expect((await post(`/admin/queues/empty?gameModeId=${beloteId}`, first, {})).status).toBe(403);
		const emptied = await post(`/admin/queues/empty?gameModeId=${beloteId}`, admin, {});
		expect(await emptied.json()).toEqual({ playersRemoved: queued });
		expect((await queues(admin)).Belote.players).toEqual([]);

		// emptying a queue keeps its players in the panama; logging everyone out does not,
		// and it also ends the tables being played
		await post('/queue/join', first, { gameModeId: beloteId });
		const coincheId = (await queues(admin)).Coinche.gameModeId;
		for (let index = 0; index < 4; index++) {
			await post('/queue/join', await createAccount(`queueseated${index}`), { gameModeId: coincheId });
		}
		await post(`/admin/queues/distribute?gameModeId=${coincheId}`, admin, {});
		expect((await playingTables(admin)).length).toBeGreaterThanOrEqual(1);
		expect((await post('/admin/users/logoutAll', first, {})).status).toBe(403);
		expect((await post('/admin/users/logoutAll', admin, {})).status).toBe(200);
		expect((await worker.fetch(`${BASE}/me`, { headers: { Authorization: first } })).status).toBe(401);
		expect((await worker.fetch(`${BASE}/me`, { headers: { Authorization: second } })).status).toBe(401);

		expect((await queues(admin)).Belote.players).toEqual([]);
		expect(await playingTables(admin)).toEqual([]);
		const tables = (await (await worker.fetch(`${BASE}/tables`, { headers: { Authorization: admin } })).json()) as FullTable[];
		const panama = tables.find((fullTable) => fullTable.table.panama)!;
		expect(panama.teams[0].users.map((user) => user.pseudo)).toEqual(['queuecleaner']);
	});

	it('lets a seated player exchange partner until the game starts', async () => {
		const admin = await createAccount('swapadmin');
		await runInDurableObject(stub, async (_instance: MyDurableObject, state) => {
			state.storage.sql.exec("UPDATE users SET admin = 1 WHERE pseudo = 'swapadmin'");
		});
		const beloteId = (await queues(admin)).Belote.gameModeId;
		await post(`/admin/queues/empty?gameModeId=${beloteId}`, admin, {});
		const tokens: string[] = [];
		for (let index = 0; index < 4; index++) {
			tokens.push(await createAccount(`swapplayer${index}`));
			await post('/queue/join', tokens[index], { gameModeId: beloteId });
		}
		await post(`/admin/queues/distribute?gameModeId=${beloteId}`, admin, {});
		const seated = async () =>
			(await playingTables(admin)).find((fullTable) =>
				fullTable.teams.some((team) => team.users.some((user) => user.pseudo === 'swapplayer0')),
			)!;
		const partnerOf = (fullTable: FullTable) =>
			fullTable.teams
				.find((team) => team.users.some((user) => user.pseudo === 'swapplayer0'))!
				.users.find((user) => user.pseudo !== 'swapplayer0')!.pseudo;
		const tableId = (await seated()).table.id;

		// not seated there: refused
		expect((await post(`/table/swapPartner?tableId=${tableId}`, admin, {})).status).toBe(400);

		// three exchanges go through the three possible partners and come back to the first one
		const partners = [partnerOf(await seated())];
		for (let index = 0; index < 3; index++) {
			const response = await post(`/table/swapPartner?tableId=${tableId}`, tokens[0], {});
			expect(response.status).toBe(200);
			const table = await seated();
			expect(table.teams.map((team) => team.users.length)).toEqual([2, 2]);
			expect(((await response.json()) as { partner: string }).partner).toBe(partnerOf(table));
			partners.push(partnerOf(table));
		}
		expect(new Set(partners.slice(0, 3)).size).toBe(3);
		expect(partners[3]).toBe(partners[0]);

		// once a round is recorded the teams are fixed
		await runInDurableObject(stub, async (_instance: MyDurableObject, state) => {
			state.storage.sql.exec(
				"INSERT INTO rounds (table_id, contract_team, points_team1_raw, points_team2_raw, score_team1, score_team2, contract_success) VALUES (?, 'red', 100, 62, 100, 62, 1)",
				tableId,
			);
		});
		expect((await post(`/table/swapPartner?tableId=${tableId}`, tokens[0], {})).status).toBe(400);
	});

	it('keeps the votes already cast when players arrive or leave', async () => {
		const admin = await createAccount('keepadmin');
		await runInDurableObject(stub, async (_instance: MyDurableObject, state) => {
			state.storage.sql.exec("UPDATE users SET admin = 1 WHERE pseudo = 'keepadmin'");
		});
		const coincheId = (await queues(admin)).Coinche.gameModeId;
		await post(`/admin/queues/empty?gameModeId=${coincheId}`, admin, {});
		const tokens: string[] = [];
		for (let index = 0; index < 10; index++) {
			tokens.push(await createAccount(`keepplayer${index}`));
		}
		for (const token of tokens.slice(0, 8)) {
			await post('/queue/join', token, { gameModeId: coincheId });
		}
		await post('/queue/vote', tokens[0], { vote: 'start' });
		await post('/queue/vote', tokens[1], { vote: 'start' });
		await post('/queue/vote', tokens[2], { vote: 'wait' });
		const votes = async () => {
			const coinche = (await queues(admin)).Coinche;
			return { open: coinche.voteOpen, start: coinche.startVotes, wait: coinche.waitVotes, players: coinche.players.length };
		};
		expect(await votes()).toEqual({ open: true, start: 2, wait: 1, players: 8 });

		// a newcomer only adds one player who has not voted yet
		await post('/queue/join', tokens[8], { gameModeId: coincheId });
		expect(await votes()).toEqual({ open: true, start: 2, wait: 1, players: 9 });

		// two departures interrupt the vote; it resumes with the same answers when a player arrives
		await post('/queue/join', tokens[8], { gameModeId: null });
		await post('/queue/join', tokens[7], { gameModeId: null });
		expect((await votes()).open).toBe(false);
		await post('/queue/join', tokens[9], { gameModeId: coincheId });
		expect(await votes()).toEqual({ open: true, start: 2, wait: 1, players: 8 });

		// below two tables the vote is closed for the players, but an admin can still record an answer
		await post('/queue/join', tokens[9], { gameModeId: null });
		expect((await post('/queue/vote', tokens[3], { vote: 'start' })).status).toBe(400);
		expect((await post('/admin/users/vote', admin, { pseudo: 'keepplayer3', vote: 'start' })).status).toBe(200);
		expect(await votes()).toEqual({ open: false, start: 3, wait: 1, players: 7 });
	});
});
