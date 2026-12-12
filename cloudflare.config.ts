import { bindings, defineConfig, exports } from 'cf/config';

export default defineConfig({
	worker: {
		name: 'belote',
		compatibilityDate: '2026-12-01',
		compatibilityFlags: ['global_fetch_strictly_public', 'nodejs_compat'],
		entrypoint: 'src/index.ts',
		observability: {
			enabled: true,
		},
		env: {
			MY_DURABLE_OBJECT: bindings.durableObject({
				worker: 'belote',
				exportName: 'MyDurableObject',
			}),
			ASSETS: bindings.assets(),
		},
		exports: {
			MyDurableObject: exports.durableObject({
				storage: 'sqlite',
			}),
		},
	},
});
