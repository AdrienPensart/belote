import { exports } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';

const worker = (exports as any).default as { fetch: (input: string, init?: RequestInit) => Promise<Response> };
const BASE = 'http://example.com';

async function createAccount(pseudo: string): Promise<string> {
	const response = await worker.fetch(`${BASE}/createAccount`, {
		method: 'POST',
		body: JSON.stringify({ pseudo, password: 'secret-password', email: `${pseudo}@example.com` }),
	});
	expect(response.status).toBe(200);
	return await response.text();
}

function nextMessage(ws: WebSocket): Promise<string> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('no notification received')), 2000);
		ws.addEventListener(
			'message',
			(event) => {
				clearTimeout(timer);
				resolve(String(event.data));
			},
			{ once: true },
		);
	});
}

describe('Worker routes', () => {
	it('rejects requests without a token', async () => {
		const response = await worker.fetch(`${BASE}/tables`);
		expect(response.status).toBe(401);
	});

	it('serves authenticated routes after account creation', async () => {
		const token = await createAccount('routeuser');
		const me = await worker.fetch(`${BASE}/me`, { headers: { Authorization: token } });
		expect(me.status).toBe(200);
		expect(((await me.json()) as { pseudo: string }).pseudo).toBe('routeuser');
		const tables = await worker.fetch(`${BASE}/tables`, { headers: { Authorization: token } });
		expect(tables.status).toBe(200);
		const admin = await worker.fetch(`${BASE}/admin/users`, { headers: { Authorization: token } });
		expect(admin.status).toBe(403);
	});

	it('remembers that the disclaimer was accepted', async () => {
		const token = await createAccount('disclaimeruser');
		const headers = { Authorization: token };
		const before = (await (await worker.fetch(`${BASE}/me`, { headers })).json()) as { disclaimerAcceptedAt: number | null };
		expect(before.disclaimerAcceptedAt).toBeNull();

		expect((await worker.fetch(`${BASE}/user/acceptDisclaimer`, { headers })).status).toBe(405);
		expect((await worker.fetch(`${BASE}/user/acceptDisclaimer`, { method: 'POST', headers })).status).toBe(200);
		const after = (await (await worker.fetch(`${BASE}/me`, { headers })).json()) as { disclaimerAcceptedAt: number | null };
		expect(after.disclaimerAcceptedAt).toBeGreaterThan(0);
	});

	it('notifies connected sockets', async () => {
		const token = await createAccount('socketuser');
		const upgrade = await worker.fetch(`${BASE}/socket?auth_token=${encodeURIComponent(token)}`, {
			headers: { Upgrade: 'websocket' },
		});
		expect(upgrade.status).toBe(101);
		const ws = upgrade.webSocket!;
		ws.accept();

		const message = nextMessage(ws);
		const response = await worker.fetch(`${BASE}/user/changeUserState`, {
			method: 'POST',
			body: JSON.stringify({ ready: true }),
			headers: { Authorization: token },
		});
		expect(response.status).toBe(200);
		expect(await message).toContain('you must refresh tables');
		ws.close(1000, 'done');
	});
});
