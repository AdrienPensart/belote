import type { MyDurableObject } from './durable';
import { User } from './db/schema.types';
import { QueueError } from './services/QueueService';
import { SwapPartnerError } from './services/GameService';
import { CardGameError } from './services/CardGameService';

const success = {
	status: 200,
	headers: {
		'Content-Type': 'application/json;charset=utf-8',
		'Cache-Control': 'no-store',
	},
};

// Same rule as public/local_title.js: production is always reached through a domain name, so an
// IP address, a bare machine name or a .local/.localhost name is a dev server.
function isLocalHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, '');
	const isIp = /^\d+(\.\d+){3}$/.test(host) || host.includes(':');
	return isIp || !host.includes('.') || /\.(local|localhost)$/.test(host);
}

// Runs inside the Durable Object: `stub` is the object itself, so every call
// below is a local method call instead of a Worker -> Durable Object round-trip.
export async function handleRequest(request: Request, stub: MyDurableObject): Promise<Response> {
	const url = new URL(request.url);
	if (url.pathname === '/auth') {
		let response = await stub.authenticate(request);
		await stub.notifyAll(`user connected!`);
		return response;
	}
	if (url.pathname === '/createAccount') {
		let response = await stub.createAccount(request);
		await stub.notifyAll(`user connected!`);
		return response;
	}
	let adminAuth = url.pathname.indexOf('/admin/') !== -1;
	const authorization = request.headers.get('Authorization') ?? new URL(request.url).searchParams.get('auth_token')?.trim();
	let userOrResponse = await stub.validateToken(authorization, adminAuth);
	if (userOrResponse instanceof Response) {
		return userOrResponse;
	}
	let user: User = userOrResponse;
	switch (url.pathname) {
		case '/socket': {
			// the game page of a table asks for the game of that table too
			const tableId = parseInt(url.searchParams.get('tableId') ?? '');
			if (!Number.isNaN(tableId) && (user.admin || (await stub.isUserOnTable(tableId, user.pseudo)))) {
				return await stub.acceptSocket({ userId: user.id, tableId });
			}
			return await stub.acceptSocket();
		}
		case '/me': {
			return new Response(JSON.stringify(user));
		}
		case '/user/acceptDisclaimer': {
			if (request.method !== 'POST') {
				return new Response(JSON.stringify({ message: 'method not allowed' }), { status: 405 });
			}
			await stub.acceptDisclaimer(user.id);
			return new Response(JSON.stringify({ message: 'disclaimer accepted' }), success);
		}
		case '/passwordChange': {
			return await stub.passwordChange(request, user.pseudo, false);
		}
		case '/user/stats': {
			return new Response(JSON.stringify(await stub.getStats(user)));
		}
		case '/user/rankings': {
			return new Response(JSON.stringify(await stub.getRankings()), success);
		}
		case '/user/history': {
			const limit = parseInt(url.searchParams.get('limit') || '50');
			return new Response(JSON.stringify(await stub.getHistory(user, limit)), success);
		}
		case '/tables': {
			const tables = await stub.getTables();
			return new Response(JSON.stringify(tables), success);
		}
		case '/user/changeUserState': {
			await stub.changeUserState(request, user.pseudo);
			await stub.notifyAll(`user ${user.pseudo} toggleUserState!`);
			return new Response(JSON.stringify({ message: `🎉 User changed state !` }), success);
		}
		case '/user/quit': {
			await stub.quit(user.pseudo);
			await stub.notifyAll(`user ${user.pseudo} disconnected`);
			return new Response(JSON.stringify({ message: `🎉 User ${user.pseudo} disconnected!` }), success);
		}
		case '/user/finish': {
			const winningTeam = url.searchParams.get('winningTeam');
			if (!winningTeam) {
				return new Response(JSON.stringify({ message: 'missing winningTeam' }), { status: 400 });
			}
			if (!url.searchParams.get('tableId')) {
				return new Response(JSON.stringify({ message: 'missing tableId' }), { status: 400 });
			}
			await stub.finish(parseInt(url.searchParams.get('tableId')!!), winningTeam, user.pseudo);
			await stub.notifyAll(`table finished`);
			return new Response('ok', { status: 200 });
		}
		case '/table/swapPartner': {
			const tableId = parseInt(url.searchParams.get('tableId') ?? '');
			if (request.method !== 'POST' || Number.isNaN(tableId)) {
				return new Response(JSON.stringify({ message: 'invalid request' }), { status: 400 });
			}
			try {
				const partner = await stub.swapPartner(tableId, user);
				await stub.notifyAll(`user ${user.pseudo} changed partner`);
				return new Response(JSON.stringify({ partner }), success);
			} catch (e) {
				if (!(e instanceof SwapPartnerError)) throw e;
				return new Response(JSON.stringify({ message: e.message }), { status: 400 });
			}
		}
		case '/table/info': {
			const tableIdParam = url.searchParams.get('tableId');
			if (!tableIdParam) {
				return new Response(JSON.stringify({ message: 'missing tableId' }), { status: 400 });
			}
			const tableId = parseInt(tableIdParam);
			if (!(await stub.isUserOnTable(tableId, user.pseudo))) {
				return new Response(JSON.stringify({ message: 'not on this table' }), { status: 403 });
			}
			const fullTable = await stub.getTableById(tableId);
			if (!fullTable) {
				return new Response(JSON.stringify({ message: 'table not found' }), { status: 404 });
			}
			return new Response(JSON.stringify(fullTable), success);
		}
		case '/table/rounds': {
			const tableIdParam = url.searchParams.get('tableId');
			if (!tableIdParam) {
				return new Response(JSON.stringify({ message: 'missing tableId' }), { status: 400 });
			}
			const tableId = parseInt(tableIdParam);
			if (!(await stub.isUserOnTable(tableId, user.pseudo))) {
				return new Response(JSON.stringify({ message: 'not on this table' }), { status: 403 });
			}
			if (request.method === 'GET') {
				const rounds = await stub.getRounds(tableId);
				return new Response(JSON.stringify(rounds), success);
			} else if (request.method === 'POST') {
				const body: any = await request.json();
				const newLitige = typeof body.newLitige === 'number' ? body.newLitige : 0;
				const round = await stub.addRound(tableId, body as any, newLitige);
				await stub.notifyAll(`round added to table ${tableId}`);
				return new Response(JSON.stringify(round), success);
			} else if (request.method === 'DELETE') {
				const roundIdParam = url.searchParams.get('roundId');
				if (!roundIdParam) {
					return new Response(JSON.stringify({ message: 'missing roundId' }), { status: 400 });
				}
				await stub.deleteRound(tableId, parseInt(roundIdParam));
				await stub.notifyAll(`round deleted from table ${tableId}`);
				return new Response('ok', { status: 200 });
			}
			return new Response(JSON.stringify({ message: 'method not allowed' }), { status: 405 });
		}
		case '/table/game':
		case '/table/game/start':
		case '/table/game/play':
		case '/table/game/bot':
		case '/table/game/finish': {
			const tableId = parseInt(url.searchParams.get('tableId') ?? '');
			if (Number.isNaN(tableId)) {
				return new Response(JSON.stringify({ message: 'missing tableId' }), { status: 400 });
			}
			// an admin may watch a table and call the bots, without seeing any hand
			if (!user.admin && !(await stub.isUserOnTable(tableId, user.pseudo))) {
				return new Response(JSON.stringify({ message: 'not on this table' }), { status: 403 });
			}
			const action = url.pathname.slice('/table/game'.length);
			if ((action === '') !== (request.method === 'GET')) {
				return new Response(JSON.stringify({ message: 'method not allowed' }), { status: 405 });
			}
			try {
				switch (action) {
					case '':
						return new Response(JSON.stringify(await stub.getGameView(tableId, user)), success);
					case '/start':
						return new Response(JSON.stringify({ views: await stub.startGame(tableId, user) }), success);
					case '/play': {
						const body: { answer: string } = await request.json();
						if (typeof body.answer !== 'string') {
							return new Response(JSON.stringify({ message: 'missing answer' }), { status: 400 });
						}
						return new Response(JSON.stringify({ views: await stub.playGame(tableId, user, body.answer) }), success);
					}
					case '/bot': {
						const body: { seat: number; on: boolean } = await request.json();
						return new Response(JSON.stringify({ views: await stub.setGameBot(tableId, user, body.seat, body.on === true) }), success);
					}
					default: {
						const winner = await stub.finishGame(tableId, user);
						await stub.notifyAll(`table finished`);
						return new Response(JSON.stringify({ winner }), success);
					}
				}
			} catch (e) {
				if (!(e instanceof CardGameError)) throw e;
				return new Response(JSON.stringify({ message: e.message }), { status: e.status });
			}
		}
		case '/table/settings': {
			const tableIdParam = url.searchParams.get('tableId');
			if (!tableIdParam) {
				return new Response(JSON.stringify({ message: 'missing tableId' }), { status: 400 });
			}
			const tableId = parseInt(tableIdParam);
			if (!(await stub.isUserOnTable(tableId, user.pseudo))) {
				return new Response(JSON.stringify({ message: 'not on this table' }), { status: 403 });
			}
			const body: { pointsLimit: number; scoringMode: string } = await request.json();
			if (!body.pointsLimit || !body.scoringMode) {
				return new Response(JSON.stringify({ message: 'missing pointsLimit or scoringMode' }), { status: 400 });
			}
			await stub.updateTableSettings(tableId, body.pointsLimit, body.scoringMode);
			await stub.notifyAll(`table ${tableId} settings updated`);
			return new Response('ok', { status: 200 });
		}
		case '/queues': {
			return new Response(JSON.stringify(await stub.getQueues()), success);
		}
		case '/queue/join': {
			// gameModeId null leaves the current queue
			const body: { gameModeId: number | null } = await request.json();
			if (body.gameModeId !== null && !Number.isInteger(body.gameModeId)) {
				return new Response(JSON.stringify({ message: 'invalid gameModeId' }), { status: 400 });
			}
			try {
				await stub.joinQueue(user, body.gameModeId);
			} catch (e) {
				if (!(e instanceof QueueError)) throw e;
				return new Response(JSON.stringify({ message: e.message }), { status: 400 });
			}
			await stub.notifyAll(`user ${user.pseudo} changed queue`);
			return new Response(JSON.stringify(await stub.getQueues()), success);
		}
		case '/queue/vote': {
			const body: { vote: string } = await request.json();
			if (body.vote !== 'start' && body.vote !== 'wait') {
				return new Response(JSON.stringify({ message: 'invalid vote' }), { status: 400 });
			}
			try {
				await stub.voteQueue(user, body.vote);
			} catch (e) {
				if (!(e instanceof QueueError)) throw e;
				return new Response(JSON.stringify({ message: e.message }), { status: 400 });
			}
			await stub.notifyAll(`user ${user.pseudo} voted`);
			return new Response(JSON.stringify(await stub.getQueues()), success);
		}
		case '/admin/users/queue': {
			// gameModeId null takes the player out of their queue
			const body: { pseudo: string; gameModeId: number | null } = await request.json();
			if (!body.pseudo || (body.gameModeId !== null && !Number.isInteger(body.gameModeId))) {
				return new Response(JSON.stringify({ message: 'invalid pseudo or gameModeId' }), { status: 400 });
			}
			try {
				await stub.adminSetUserQueue(body.pseudo, body.gameModeId);
			} catch (e) {
				if (!(e instanceof QueueError)) throw e;
				return new Response(JSON.stringify({ message: e.message }), { status: 400 });
			}
			await stub.notifyAll(`user ${body.pseudo} moved to another queue`);
			return new Response(JSON.stringify(await stub.getQueues()), success);
		}
		case '/admin/users/vote': {
			const body: { pseudo: string; vote: string } = await request.json();
			if (!body.pseudo || (body.vote !== 'start' && body.vote !== 'wait')) {
				return new Response(JSON.stringify({ message: 'invalid pseudo or vote' }), { status: 400 });
			}
			try {
				await stub.adminVoteForUser(body.pseudo, body.vote);
			} catch (e) {
				if (!(e instanceof QueueError)) throw e;
				return new Response(JSON.stringify({ message: e.message }), { status: 400 });
			}
			await stub.notifyAll(`vote cast for ${body.pseudo}`);
			return new Response(JSON.stringify(await stub.getQueues()), success);
		}
		case '/admin/queues/empty': {
			const gameModeId = parseInt(url.searchParams.get('gameModeId') ?? '');
			if (Number.isNaN(gameModeId)) {
				return new Response(JSON.stringify({ message: 'invalid gameModeId' }), { status: 400 });
			}
			try {
				const playersRemoved = await stub.adminEmptyQueue(gameModeId);
				await stub.notifyAll('queue emptied');
				return new Response(JSON.stringify({ playersRemoved }), success);
			} catch (e) {
				if (!(e instanceof QueueError)) throw e;
				return new Response(JSON.stringify({ message: e.message }), { status: 400 });
			}
		}
		case '/admin/queues/distribute': {
			const gameModeId = parseInt(url.searchParams.get('gameModeId') ?? '');
			if (Number.isNaN(gameModeId)) {
				return new Response(JSON.stringify({ message: 'invalid gameModeId' }), { status: 400 });
			}
			try {
				const tablesCreated = await stub.adminDistributeQueue(gameModeId);
				await stub.notifyAll('queue tables distributed');
				return new Response(JSON.stringify({ tablesCreated }), success);
			} catch (e) {
				if (!(e instanceof QueueError)) throw e;
				return new Response(JSON.stringify({ message: e.message }), { status: 400 });
			}
		}
		case '/admin/queues/testVote': {
			// test helper: only exists on a local dev server
			if (!isLocalHost(url.hostname)) {
				return new Response('not found', { status: 404 });
			}
			const vote = url.searchParams.get('vote');
			if (vote !== 'start' && vote !== 'wait') {
				return new Response(JSON.stringify({ message: 'invalid vote' }), { status: 400 });
			}
			await stub.adminVoteForTestUsers(vote);
			await stub.notifyAll('test users voted');
			return new Response(JSON.stringify(await stub.getQueues()), success);
		}
		case '/gameModes': {
			return new Response(JSON.stringify(await stub.getGameModes()), { status: 200 });
		}
		case '/tables/manual': {
			const body: { pseudos: string[]; gameModeName: string } = await request.json();
			const gameModes = await stub.getGameModes();
			const gameMode = gameModes.filter((elem) => elem.name === body.gameModeName)[0];
			if (gameMode === undefined) {
				return new Response(JSON.stringify({ message: 'gameMode nok' }), { status: 400 });
			}
			if (body.pseudos.length !== 4) {
				return new Response(JSON.stringify({ message: 'table length nok' }), { status: 400 });
			}
			let canCreateThisTable = body.pseudos.indexOf(user.pseudo) !== -1;
			if (!user.admin && !canCreateThisTable) {
				return new Response(JSON.stringify({ message: 'table cant be created' }), { status: 400 });
			}
			try {
				await stub.createManualTable(body.pseudos, gameMode!!);
			} catch (e) {
				return new Response(JSON.stringify({ message: 'table users not all in panama' }), { status: 400 });
			}

			await stub.notifyAll(`tables generated`);
			return new Response('ok', { status: 200 });
		}
		case '/admin/users/full': {
			return new Response(JSON.stringify(await stub.getFullUserList()), { status: 200 });
		}
		case '/admin/users/create': {
			return await stub.adminCreateUser(request);
		}
		case '/admin/users/createRandom': {
			// test helper: only exists on a local dev server
			if (!isLocalHost(url.hostname)) {
				return new Response('not found', { status: 404 });
			}
			const response = await stub.adminCreateRandomUser();
			await stub.notifyAll('random user created');
			return response;
		}
		case '/admin/users/logoutAll': {
			if (request.method !== 'POST') {
				return new Response(JSON.stringify({ message: 'method not allowed' }), { status: 405 });
			}
			// everyone but the admin who asked
			const loggedOut = await stub.adminLogoutEveryoneExcept(user.pseudo);
			await stub.notifyAll('everyone logged out');
			return new Response(JSON.stringify({ loggedOut }), success);
		}
		case '/admin/users/update': {
			const userIdParam = url.searchParams.get('userId');
			if (!userIdParam) {
				return new Response(JSON.stringify({ message: 'missing userId' }), { status: 400 });
			}
			const userId = parseInt(userIdParam);
			if (Number.isNaN(userId)) {
				return new Response(JSON.stringify({ message: 'invalid userId' }), { status: 400 });
			}
			return await stub.adminUpdateUser(request, userId);
		}
		case '/admin/users/delete': {
			const userIdParam = url.searchParams.get('userId');
			if (!userIdParam) {
				return new Response(JSON.stringify({ message: 'missing userId' }), { status: 400 });
			}
			const userId = parseInt(userIdParam);
			if (Number.isNaN(userId)) {
				return new Response(JSON.stringify({ message: 'invalid userId' }), { status: 400 });
			}
			return await stub.adminDeleteUser(userId);
		}
		case '/admin/users/generateToken': {
			const userIdParam = url.searchParams.get('userId');
			if (!userIdParam) {
				return new Response(JSON.stringify({ message: 'missing userId' }), { status: 400 });
			}
			const userId = parseInt(userIdParam);
			if (Number.isNaN(userId)) {
				return new Response(JSON.stringify({ message: 'invalid userId' }), { status: 400 });
			}
			return await stub.adminGenerateToken(userId);
		}
		case '/admin/users/addToPanama': {
			const userIdParam = url.searchParams.get('userId');
			if (!userIdParam) {
				return new Response(JSON.stringify({ message: 'missing userId' }), { status: 400 });
			}
			const userId = parseInt(userIdParam);
			if (Number.isNaN(userId)) {
				return new Response(JSON.stringify({ message: 'invalid userId' }), { status: 400 });
			}
			const resp = await stub.adminAddUserToPanama(userId);
			await stub.notifyAll('user added to panama');
			return resp;
		}
		case '/admin/users': {
			return new Response(JSON.stringify(await stub.getUserList()), { status: 200 });
		}
		case '/admin/users/toggleUserState': {
			const pseudo = url.searchParams.get('pseudo');
			if (!pseudo) {
				return new Response(JSON.stringify({ message: 'missing pseudo' }), { status: 400 });
			}
			await stub.changeUserState(request, pseudo);
			await stub.notifyAll(`User ${pseudo} changed state`);
			return new Response(JSON.stringify({ message: `🎉 User changed state!` }), success);
		}
		case '/admin/users/passwordChange':
			const pseudo = url.searchParams.get('pseudo');
			if (!pseudo) {
				return new Response(JSON.stringify({ message: 'missing pseudo' }), { status: 400 });
			}
			return await stub.passwordChange(request, pseudo, true);
		case '/admin/users/finish': {
			if (!url.searchParams.get('tableId')) {
				return new Response(JSON.stringify({ message: 'missing tableId' }), { status: 400 });
			}
			const winningTeam = url.searchParams.get('winningTeam');
			if (!winningTeam) {
				return new Response(JSON.stringify({ message: 'missing winningTeam' }), { status: 400 });
			}
			await stub.finish(parseInt(url.searchParams.get('tableId')!!), winningTeam, undefined);
			await stub.notifyAll(`table finished`);
			return new Response('ok', { status: 200 });
		}
		case '/admin/users/quit': {
			const pseudo = url.searchParams.get('pseudo');
			if (!pseudo) {
				return new Response(JSON.stringify({ message: 'missing pseudo' }), { status: 400 });
			}
			await stub.notifyAll(`user ${pseudo} disconnected`);
			await stub.quit(pseudo);
			return new Response('ok', { status: 200 });
		}
		case '/admin/tables/swap': {
			const body: { pseudos: string[] } = await request.json();
			if (body.pseudos.length !== 2) {
				return new Response(JSON.stringify({ message: 'users length nok' }), { status: 400 });
			}
			await stub.swapPeople(body.pseudos);
			await stub.notifyAll(`tables swap`);
			return new Response(JSON.stringify({ message: `🎉 Tables swap` }), success);
		}
		case '/admin/tables/changeReadyState': {
			await stub.changeReadyState(request);
			await stub.notifyAll(`tables ready`);
			return new Response(JSON.stringify({ message: `🎉 Tables ready` }), success);
		}
		case '/admin/tables/delete': {
			if (!url.searchParams.get('tableId')) {
				return new Response(JSON.stringify({ message: 'missing tableId' }), { status: 400 });
			}
			await stub.deleteTable(parseInt(url.searchParams.get('tableId')!!));
			await stub.notifyAll(`table deleted`);
			return new Response(JSON.stringify({ message: `🎉 Table deleted` }), success);
		}
		case '/admin/tables/finished': {
			return new Response(JSON.stringify(await stub.getFinishedTables()), success);
		}
		case '/admin/tables/all': {
			return new Response(JSON.stringify(await stub.getAllTables()), success);
		}
		case '/admin/tables/clear': {
			await stub.adminDeleteAllTables();
			await stub.notifyAll(`tables cleared`);
			return new Response(JSON.stringify({ message: `🎉 Tables cleared` }), success);
		}
		case '/admin/tables/preview': {
			const preview = await stub.adminPreviewTables();
			return new Response(JSON.stringify(preview), success);
		}
		case '/admin/tables/generate': {
			await stub.adminGenerateTables();
			await stub.notifyAll(`tables generated`);
			return new Response(JSON.stringify({ message: `🎉 New tables generated` }), success);
		}
		case '/admin/tables/shuffle': {
			await stub.adminShuffleTables();
			await stub.notifyAll(`tables shuffled`);
			return new Response(JSON.stringify({ message: `🎉 New tables reshuffled` }), success);
		}
		case '/admin/db/tables': {
			return new Response(JSON.stringify(stub.dbAdminService.listTables()), success);
		}
		case '/admin/db/rows': {
			try {
				const page = stub.dbAdminService.getRows(
					url.searchParams.get('table'),
					parseInt(url.searchParams.get('limit') || '100'),
					parseInt(url.searchParams.get('offset') || '0'),
				);
				return new Response(JSON.stringify(page), success);
			} catch (e) {
				return new Response(JSON.stringify({ message: (e as Error).message }), { status: 400 });
			}
		}
		case '/admin/db/export': {
			const format = url.searchParams.get('format');
			const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
			let body: string;
			let filename: string;
			if (format === 'schema') {
				body = stub.dbAdminService.exportSchema();
				filename = `belote-schema-${stamp}.sql`;
			} else if (format === 'sql') {
				body = stub.dbAdminService.exportSql();
				filename = `belote-backup-${stamp}.sql`;
			} else {
				body = JSON.stringify(stub.dbAdminService.exportJson(), null, 1);
				filename = `belote-backup-${stamp}.json`;
			}
			return new Response(body, {
				status: 200,
				headers: {
					'Content-Type': filename.endsWith('.sql') ? 'application/sql;charset=utf-8' : 'application/json;charset=utf-8',
					'Content-Disposition': `attachment; filename="${filename}"`,
					'Cache-Control': 'no-store',
				},
			});
		}
		case '/admin/db/import': {
			if (request.method !== 'POST') {
				return new Response(JSON.stringify({ message: 'method not allowed' }), { status: 405 });
			}
			// Accepts both export formats: a JSON backup starts with "{", anything else is replayed as SQL.
			const content = (await request.text()).trim();
			if (!content) {
				return new Response(JSON.stringify({ message: 'empty backup' }), { status: 400 });
			}
			try {
				const result = content.startsWith('{')
					? stub.dbAdminService.importJson(JSON.parse(content))
					: stub.dbAdminService.importSql(content);
				stub.dbAdminService.keepSession(user.pseudo, Buffer.from(authorization!!, 'base64').toString(), user.tokenValidity);
				await stub.notifyAll('database imported');
				return new Response(JSON.stringify(result), success);
			} catch (e) {
				// the import runs in a transaction: on failure nothing was changed
				return new Response(JSON.stringify({ message: `import failed, database unchanged: ${(e as Error).message}` }), { status: 400 });
			}
		}
		case '/admin/notify': {
			await stub.notifyAll('force notify all');
			return new Response(JSON.stringify({ message: `🎉 Users notified!` }), success);
		}
		default:
			return new Response(JSON.stringify({ message: `url ${url} not found` }), { status: 404 });
	}
}
