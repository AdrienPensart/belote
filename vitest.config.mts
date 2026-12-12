import path from 'node:path';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: './cloudflare.config.ts',
			miniflare: {
				// The plugin does not read wrangler.config.ts, so the assets directory is repeated here.
				assets: { directory: path.resolve(import.meta.dirname, 'public'), binding: 'ASSETS' },
			},
		}),
	],
});
