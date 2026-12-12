import { defineWranglerConfig } from 'wrangler/experimental-config';

// Build settings for the Wrangler bundler, used by `cf dev`, `cf build` and `cf deploy`.
export default defineWranglerConfig({
	rules: [
		{
			// lets drizzle/migrations.js import the .sql migration files as text
			type: 'Text',
			globs: ['**/*.sql'],
			fallthrough: true,
		},
	],
	assetsDirectory: './public',
});
