import { exports, env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { gameOver, tieBreak, type GameView } from '../src/services/CardGameService';

const worker = (exports as any).default as { fetch: (input: string, init?: RequestInit) => Promise<Response> };
const BASE = 'http://example.com';

type Player = { pseudo: string; token: string };

async function createAccount(pseudo: string): Promise<Player> {
	const response = await worker.fetch(`${BASE}/createAccount`, {
		method: 'POST',
		body: JSON.stringify({ pseudo, password: 'secret-password', email: `${pseudo}@example.com` }),
	});
	expect(response.status).toBe(200);
	return { pseudo, token: await response.text() };
}

function call(player: Player, path: string, body?: unknown): Promise<Response> {
	return worker.fetch(`${BASE}${path}`, {
		method: body === undefined ? 'GET' : 'POST',
		body: body === undefined ? undefined : JSON.stringify(body),
		headers: { Authorization: player.token },
	});
}

// Four new players seated on a new table of the given game mode.
async function seatTable(prefix: string, gameModeName = 'Belote'): Promise<{ players: Player[]; tableId: number }> {
	const players: Player[] = [];
	for (const name of ['a', 'b', 'c', 'd']) {
		players.push(await createAccount(`${prefix}${name}`));
	}
	const created = await call(players[0], '/tables/manual', { gameModeName, pseudos: players.map((player) => player.pseudo) });
	expect(created.status).toBe(200);
	const tables = (await (await call(players[0], '/tables')).json()) as any[];
	const table = tables.find((fullTable) => fullTable.teams.some((team: any) => team.users.some((user: any) => user.pseudo === players[0].pseudo)));
	return { players, tableId: table.table.id };
}

async function view(player: Player, tableId: number): Promise<GameView> {
	const response = await call(player, `/table/game?tableId=${tableId}`);
	expect(response.status).toBe(200);
	return (await response.json()) as GameView;
}

async function play(player: Player, tableId: number, answer: string): Promise<Response> {
	return await call(player, `/table/game/play?tableId=${tableId}`, { answer });
}

// The player who is asked gives the first answer the rules allow, taking as soon as possible.
async function playOneAnswer(players: Player[], tableId: number): Promise<GameView> {
	const table = await view(players[0], tableId);
	const request = table.game!.request;
	const asked = players.find((player) => player.pseudo === table.players[request.position].pseudo)!;
	const mine = (await view(asked, tableId)).game!.request;
	const answer = mine.kind === 'take' ? 'take' : mine.kind === 'deal' ? 'deal' : mine.choices[0];
	const response = await play(asked, tableId, answer);
	expect(response.status).toBe(200);
	const views = ((await response.json()) as { views: GameView[] }).views;
	return views[views.length - 1];
}

describe('Belote played online', () => {
	it('seats partners face to face and deals to each player their own cards', async () => {
		const { players, tableId } = await seatTable('deal');
		const before = await view(players[0], tableId);
		expect(before.game).toBeNull();
		expect(before.blocker).toBeNull();
		expect(before.players.map((player) => player.team)).toEqual([before.teamNames[0], before.teamNames[1], before.teamNames[0], before.teamNames[1]]);

		expect((await call(players[0], `/table/game/start?tableId=${tableId}`)).status).toBe(405);
		const started = await call(players[1], `/table/game/start?tableId=${tableId}`, {});
		expect(started.status).toBe(200);
		expect((await call(players[2], `/table/game/start?tableId=${tableId}`, {})).status).toBe(400);

		const hands = new Set<string>();
		for (const player of players) {
			const mine = await view(player, tableId);
			expect(mine.players[mine.me!].pseudo).toBe(player.pseudo);
			expect(mine.game!.hand).toHaveLength(5);
			expect(mine.game!.handCounts).toEqual([5, 5, 5, 5]);
			mine.game!.hand.forEach((card) => hands.add(card));
			// nothing in what a player receives tells the cards of the others
			expect(JSON.stringify(mine)).not.toContain('"hands"');
			expect(JSON.stringify(mine)).not.toContain('"bot":"');
		}
		expect(hands.size).toBe(20);

		// partners can no longer be exchanged once the cards are dealt
		expect((await call(players[0], `/table/swapPartner?tableId=${tableId}`, {})).status).toBe(400);

		const outsider = await createAccount('dealoutsider');
		expect((await call(outsider, `/table/game?tableId=${tableId}`)).status).toBe(403);
	});

	it('only lets the player who is asked answer, with what the rules allow', async () => {
		const { players, tableId } = await seatTable('turn');
		await call(players[0], `/table/game/start?tableId=${tableId}`, {});
		const table = await view(players[0], tableId);
		const asked = table.game!.request.position;
		const other = players.find((player) => player.pseudo === table.players[(asked + 1) % 4].pseudo)!;
		const first = players.find((player) => player.pseudo === table.players[asked].pseudo)!;

		const refused = await play(other, tableId, 'take');
		expect(refused.status).toBe(400);
		expect(((await refused.json()) as { message: string }).message).toBe('not your turn');
		expect((await play(first, tableId, 'heart_07')).status).toBe(400);
		expect((await play(first, tableId, 'deal')).status).toBe(400);

		const passed = await play(first, tableId, 'pass');
		expect(passed.status).toBe(200);
		const after = ((await passed.json()) as { views: GameView[] }).views[0].game!;
		expect(after.rev).toBe(1);
		expect(after.bids).toEqual([{ position: asked, bid: 'pass', secondTurn: false }]);
		expect(after.request.position).toBe((asked + 1) % 4);
		// the choices of a player are not shown to another one
		expect(after.request.choices).toEqual([]);
	});

	it('plays a deal card by card and writes it on the score sheet of the table', async () => {
		const { players, tableId } = await seatTable('sheet');
		await call(players[0], `/table/game/start?tableId=${tableId}`, {});
		let table = await playOneAnswer(players, tableId);
		expect(table.game!.taker).not.toBeNull();
		expect(table.game!.handCounts).toEqual([8, 8, 8, 8]);
		for (let answers = 0; answers < 32; answers++) {
			table = await playOneAnswer(players, tableId);
		}
		const game = table.game!;
		expect(game.lastEvent).toBe('dealEnded');
		expect(game.request.kind).toBe('deal');
		expect(game.deals).toHaveLength(1);
		expect(game.lastTrick!.plays).toHaveLength(4);
		const deal = game.deals[0];
		expect(deal.attack + deal.defense).toBe(162);

		const rounds = (await (await call(players[0], `/table/rounds?tableId=${tableId}`)).json()) as any[];
		expect(rounds).toHaveLength(1);
		const round = rounds[0];
		expect(round.contractTeam).toBe(table.teamNames[deal.taker % 2]);
		// the score sheet calls the black team "team 1"
		const black = table.teamNames.indexOf('black');
		expect([round.scoreTeam1, round.scoreTeam2]).toEqual([game.points[black], game.points[1 - black]]);
		expect(round.pointsTeam1Raw + round.pointsTeam2Raw).toBe(162);

		// any player deals the next one
		const dealt = await play(players[3], tableId, 'deal');
		expect(dealt.status).toBe(200);
		const next = ((await dealt.json()) as { views: GameView[] }).views[0].game!;
		expect(next.dealNumber).toBe(1);
		expect(next.dealer).toBe((game.dealer + 1) % 4);
		expect(next.points).toEqual(game.points);
	});

	it('lets the bot play for the absent players, up to the end of the game', async () => {
		const { players, tableId } = await seatTable('bots');
		await call(players[0], `/table/settings?tableId=${tableId}`, { pointsLimit: 150, scoringMode: 'belote' });
		await call(players[0], `/table/game/start?tableId=${tableId}`, {});
		const me = (await view(players[0], tableId)).me!;
		expect((await call(players[0], `/table/game/bot?tableId=${tableId}`, { seat: 7, on: true })).status).toBe(400);
		for (let seat = 0; seat < 4; seat++) {
			const response = await call(players[0], `/table/game/bot?tableId=${tableId}`, { seat, on: true });
			expect(response.status).toBe(200);
		}
		// nobody else may take a seat back from the bot
		const other = (me + 1) % 4;
		expect((await call(players[0], `/table/game/bot?tableId=${tableId}`, { seat: other, on: false })).status).toBe(403);

		let table = await view(players[0], tableId);
		expect(table.players.every((player) => player.bot)).toBe(true);
		for (let deals = 0; deals < 60 && !table.game!.over; deals++) {
			// four bots play the whole deal: only the next deal is left to ask for
			expect(table.game!.request.kind).toBe('deal');
			expect((await call(players[0], `/table/game/finish?tableId=${tableId}`, {})).status).toBe(400);
			const response = await play(players[1], tableId, 'deal');
			expect(response.status).toBe(200);
			const views = ((await response.json()) as { views: GameView[] }).views;
			// every answer the deal led to is told, in order
			expect(views.map((step) => step.game!.rev)).toEqual(views.map((_, index) => views[0].game!.rev + index));
			table = views[views.length - 1];
		}
		const game = table.game!;
		expect(game.over).not.toBeNull();
		expect(Math.max(...game.points)).toBeGreaterThanOrEqual(150);
		expect((await play(players[1], tableId, 'deal')).status).toBe(400);

		const finished = await call(players[2], `/table/game/finish?tableId=${tableId}`, {});
		expect(finished.status).toBe(200);
		const winner = ((await finished.json()) as { winner: string }).winner;
		expect(winner).toBe(table.teamNames[game.over!.winner]);
		// the table is over: its players are back in the Panama
		expect((await call(players[0], `/table/game?tableId=${tableId}`)).status).toBe(403);
		const history = (await (await call(players[0], '/user/history')).json()) as any[];
		expect(history[0].tableId).toBe(tableId);
		// everywhere "team 1" of the score is the black team, whoever is read first
		const black = table.teamNames.indexOf('black');
		expect([history[0].team1Name, history[0].team2Name]).toEqual(['black', 'red']);
		expect([history[0].scoreTeam1, history[0].scoreTeam2]).toEqual([game.points[black], game.points[1 - black]]);
	});

	it('lists the teams of a table in the order of its score', async () => {
		const { players, tableId } = await seatTable('order');
		await call(players[0], `/table/game/start?tableId=${tableId}`, {});
		await call(players[0], `/table/game/bot?tableId=${tableId}`, { seat: 0, on: true });
		let table = await view(players[0], tableId);
		for (let seat = 1; seat < 4; seat++) {
			const owner = players.find((player) => player.pseudo === table.players[seat].pseudo)!;
			await call(owner, `/table/game/bot?tableId=${tableId}`, { seat, on: true });
		}
		table = await view(players[0], tableId);
		for (let deals = 0; deals < 20 && table.game!.deals.length === 0; deals++) {
			table = await view(players[0], tableId);
		}
		const points = table.game!.points;
		expect(points[0] + points[1]).toBeGreaterThan(0);
		const black = table.teamNames.indexOf('black');
		const tables = (await (await call(players[0], '/tables')).json()) as any[];
		const listed = tables.find((fullTable) => fullTable.table.id === tableId);
		expect(listed.teams.map((team: any) => team.name)).toEqual(['black', 'red']);
		expect([listed.scoreTeam1, listed.scoreTeam2]).toEqual([points[black], points[1 - black]]);
		const info = (await (await call(players[0], `/table/info?tableId=${tableId}`)).json()) as any;
		expect(info.teams.map((team: any) => team.name)).toEqual(['black', 'red']);
	});

	it('plays one more deal when the teams are level at the points limit', () => {
		const scored = { request: { kind: 'deal' as const, position: 0 as const, choices: [] }, lastEvent: 'dealEnded' as const };
		// RULE: no draw, deals are added until a team is ahead
		expect(gameOver({ ...scored, points: [1010, 1010] }, 1001)).toBeNull();
		expect(tieBreak([1010, 1010], 1001)).toBe(true);
		expect(gameOver({ ...scored, points: [1010, 1172] }, 1001)).toEqual({ winner: 1 });
		expect(gameOver({ ...scored, points: [1010, 990] }, 1001)).toEqual({ winner: 0 });
		expect(tieBreak([500, 500], 1001)).toBe(false);
		expect(gameOver({ ...scored, points: [500, 500] }, 1001)).toBeNull();
	});

	it('tells the game page of each player what happens, and who is there', async () => {
		const { players, tableId } = await seatTable('live');
		await call(players[0], `/table/game/start?tableId=${tableId}`, {});
		const table = await view(players[0], tableId);
		const asked = table.game!.request.position;
		const first = players.find((player) => player.pseudo === table.players[asked].pseudo)!;
		const watcher = players.find((player) => player !== first)!;

		const upgrade = await worker.fetch(`${BASE}/socket?tableId=${tableId}&auth_token=${encodeURIComponent(watcher.token)}`, {
			headers: { Upgrade: 'websocket' },
		});
		expect(upgrade.status).toBe(101);
		const ws = upgrade.webSocket!;
		const messages: any[] = [];
		ws.addEventListener('message', (event) => {
			const text = String(event.data);
			if (text.startsWith('{')) messages.push(JSON.parse(text));
		});
		ws.accept();
		const received = async (count: number) => {
			for (let waited = 0; waited < 100 && messages.length < count; waited++) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(messages.length).toBeGreaterThanOrEqual(count);
			return messages[count - 1].view as GameView;
		};

		// the page gets the table as soon as it connects
		const arrival = await received(1);
		expect(arrival.players[arrival.me!]).toMatchObject({ pseudo: watcher.pseudo, connected: true });
		expect(arrival.players.filter((player) => player.connected)).toHaveLength(1);
		// a player who is at the table cannot be replaced by the bot
		expect((await call(first, `/table/game/bot?tableId=${tableId}`, { seat: arrival.me!, on: true })).status).toBe(403);
		expect(arrival.admin).toBe(false);

		expect((await play(first, tableId, 'pass')).status).toBe(200);
		const pushed = await received(2);
		expect(pushed.game!.rev).toBe(1);
		expect(pushed.game!.hand).toHaveLength(5);
		expect(pushed.me).toBe(arrival.me);

		// an admin can, even without a seat at the table, and gives the seat back
		const admin = await createAccount('liveadmin');
		const stub = (env as any).MY_DURABLE_OBJECT.getByName('belote');
		await runInDurableObject(stub, async (_instance: unknown, state: any) => {
			state.storage.sql.exec('UPDATE users SET admin = 1 WHERE pseudo = ?', admin.pseudo);
		});
		const seen = await view(admin, tableId);
		expect(seen).toMatchObject({ me: null, admin: true });
		expect((await call(admin, `/table/game/bot?tableId=${tableId}`, { seat: arrival.me!, on: true })).status).toBe(200);
		expect((await view(admin, tableId)).players[arrival.me!].bot).toBe(true);
		expect((await call(admin, `/table/game/bot?tableId=${tableId}`, { seat: arrival.me!, on: false })).status).toBe(200);
		expect((await view(admin, tableId)).players[arrival.me!].bot).toBe(false);
		ws.close(1000, 'done');
	});

	it('is only offered on a table of belote', async () => {
		const { players, tableId } = await seatTable('coinche', 'Coinche');
		const table = await view(players[0], tableId);
		expect(table.blocker).not.toBeNull();
		expect(table.me).toBeNull();
		expect((await call(players[0], `/table/game/start?tableId=${tableId}`, {})).status).toBe(400);
	});
});
