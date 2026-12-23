// @ts-check
import { defineConfig } from 'astro/config';

export default defineConfig({
	site: 'https://trust.withadi.dev',
	base: '/',
	output: 'static',
	trailingSlash: 'never',
	build: {
		format: 'file',
	},
});
