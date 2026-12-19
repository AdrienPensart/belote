import { runInDurableObject } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import type { MyDurableObject } from '../src/durable';
import type { Backup } from '../src/services/DbAdminService';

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

// Promotes an account so the admin routes can be exercised over HTTP.
async function createAdmin(pseudo: string): Promise<string> {
	const token = await createAccount(pseudo);
	await runInDurableObject(stub, async (_instance: MyDurableObject, state) => {
		state.storage.sql.exec('UPDATE users SET admin = 1 WHERE pseudo = ?', pseudo);
	});
	return token;
}

function userCount(): Promise<number> {
	return runInDurableObject(stub, async (_instance: MyDurableObject, state) => {
		return state.storage.sql.exec<{ total: number }>('SELECT COUNT(*) AS total FROM users').one().total;
	});
}

// Every authenticated request extends the caller's session and stamps its last connection,
// so tokenValidity and lastConnection are ignored when comparing.
function comparable(backup: unknown) {
	const tables = structuredClone((backup as Backup).tables);
	for (const column of ['tokenValidity', 'lastConnection']) {
		const index = tables.users.columns.indexOf(column);
		tables.users.rows.forEach((row) => (row[index] = null));
	}
	return tables;
}

describe('Database admin', () => {
	it('is refused to non-admin users', async () => {
		const token = await createAccount('dbplainuser');
		for (const path of ['/admin/db/tables', '/admin/db/rows?table=users', '/admin/db/export']) {
			const response = await worker.fetch(BASE + path, { headers: { Authorization: token } });
			expect(response.status).toBe(403);
		}
		const response = await worker.fetch(`${BASE}/admin/db/import`, { method: 'POST', body: '{}', headers: { Authorization: token } });
		expect(response.status).toBe(403);
	});

	it('lists application tables and hides secrets when browsing', async () => {
		const token = await createAdmin('dbbrowser');
		const tables = (await (await worker.fetch(`${BASE}/admin/db/tables`, { headers: { Authorization: token } })).json()) as { name: string }[];
		expect(tables.map((table) => table.name).sort()).toEqual(['card_games', 'gamesModes', 'rounds', 'tables', 'tables_users', 'users']);

		const page = (await (await worker.fetch(`${BASE}/admin/db/rows?table=users&limit=500`, { headers: { Authorization: token } })).json()) as {
			columns: string[];
			rows: unknown[][];
			total: number;
		};
		expect(page.total).toBe(page.rows.length);
		const password = page.columns.indexOf('password');
		const tokenColumn = page.columns.indexOf('token');
		const pseudo = page.columns.indexOf('pseudo');
		const self = page.rows.find((row) => row[pseudo] === 'dbbrowser')!;
		expect(self[password]).toBe('•••');
		expect(self[tokenColumn]).toBe('•••');

		const unknown = await worker.fetch(`${BASE}/admin/db/rows?table=sqlite_master`, { headers: { Authorization: token } });
		expect(unknown.status).toBe(400);
	});

	it.each(['json', 'sql'])('restores a %s export and keeps the admin logged in', async (format) => {
		const token = await createAdmin(`dbadmin${format}`);
		const headers = { Authorization: token };
		const exported = await worker.fetch(`${BASE}/admin/db/export?format=${format}`, { headers });
		expect(exported.status).toBe(200);
		expect(exported.headers.get('Content-Disposition')).toContain(`.${format}"`);
		const backup = await exported.text();
		const before = await (await worker.fetch(`${BASE}/admin/db/export?format=json`, { headers })).json();
		const usersBefore = await userCount();

		// change the data after the backup: a new account, which also joins the Panama table
		await createAccount(`afterbackup${format}`);
		expect(await userCount()).toBe(usersBefore + 1);

		const imported = await worker.fetch(`${BASE}/admin/db/import`, { method: 'POST', body: backup, headers });
		expect(imported.status).toBe(200);
		expect(((await imported.json()) as { warnings: string[] }).warnings).toEqual([]);
		expect(await userCount()).toBe(usersBefore);

		// same token still works, and the data is identical to what was exported
		const after = await worker.fetch(`${BASE}/admin/db/export?format=json`, { headers });
		expect(after.status).toBe(200);
		expect(comparable(await after.json())).toEqual(comparable(before));
	});

	it('exports the schema without any data', async () => {
		const token = await createAdmin('dbschemaadmin');
		const exported = await worker.fetch(`${BASE}/admin/db/export?format=schema`, { headers: { Authorization: token } });
		expect(exported.status).toBe(200);
		expect(exported.headers.get('Content-Disposition')).toMatch(/filename="belote-schema-.*\.sql"/);
		const schema = await exported.text();
		for (const table of ['card_games', 'gamesModes', 'rounds', 'tables', 'tables_users', 'users']) {
			expect(schema).toMatch(new RegExp(`CREATE TABLE [\`"]?${table}[\`"]?`));
		}
		expect(schema).not.toContain('INSERT INTO');
		expect(schema).not.toContain('dbschemaadmin');
		expect(schema).not.toContain('__drizzle');
	});

	it('leaves the database untouched when an import fails', async () => {
		const token = await createAdmin('dbfailadmin');
		const headers = { Authorization: token };
		const usersBefore = await userCount();

		const notABackup = await worker.fetch(`${BASE}/admin/db/import`, { method: 'POST', body: '{"hello":"world"}', headers });
		expect(notABackup.status).toBe(400);

		// valid header but a row that violates a foreign key: the whole import must roll back
		const broken = {
			format: 'belote-backup',
			version: 1,
			exportedAt: new Date().toISOString(),
			tables: { tables_users: { columns: ['table_id', 'user_id', 'winner', 'team'], rows: [[999, 999, 0, 'red']] } },
		};
		const failed = await worker.fetch(`${BASE}/admin/db/import`, { method: 'POST', body: JSON.stringify(broken), headers });
		expect(failed.status).toBe(400);

		const brokenSql = await worker.fetch(`${BASE}/admin/db/import`, { method: 'POST', body: 'DELETE FROM "users"; INSERT INTO nope VALUES (1);', headers });
		expect(brokenSql.status).toBe(400);
		expect(await userCount()).toBe(usersBefore);
	});

	it('creates random test users on a local server only', async () => {
		const token = await createAdmin('dbrandomadmin');
		const init = { method: 'POST', headers: { Authorization: token } };
		const before = await userCount();

		const production = await worker.fetch(`${BASE}/admin/users/createRandom`, init);
		expect(production.status).toBe(404);
		expect(await userCount()).toBe(before);

		const local = await worker.fetch('http://localhost:8787/admin/users/createRandom', init);
		expect(local.status).toBe(200);
		const created = (await local.json()) as { pseudo: string };
		expect(created.pseudo).toMatch(/^test_/);
		expect(await userCount()).toBe(before + 1);
	});
});
