import { MyDurableObject } from './durable';
export interface Env {
	MY_DURABLE_OBJECT: DurableObjectNamespace<MyDurableObject>;
}

export { MyDurableObject };

export default {
	// All routing happens inside the Durable Object (see src/router.ts), so each
	// request costs a single Worker -> Durable Object round-trip.
	async fetch(request: Request, env: Env, _ctx): Promise<Response> {
		if (new URL(request.url).pathname.indexOf('favicon') !== -1) {
			return new Response(JSON.stringify({ message: `url ${request.url} not found` }), { status: 404 });
		}
		return env.MY_DURABLE_OBJECT.getByName('belote').fetch(request);
	},
} satisfies ExportedHandler<Env>;
