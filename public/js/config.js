// public/js/config.js
// Browser runtime configuration for Supabase.
// Reads ONLY public client settings from window.__ENV__ (provided by gitignored public/js/env.js):
//   - Local dev: generated from .env by `npm run config` (runs automatically via `npm run dev`)
//   - Production (GitHub Pages): generated from GitHub Actions secrets during deploy

const env = globalThis.__ENV__ ?? {};

export const SUPABASE_URL = typeof env.SUPABASE_URL === 'string' ? env.SUPABASE_URL.trim() : '';
export const SUPABASE_ANON_KEY = typeof env.SUPABASE_ANON_KEY === 'string' ? env.SUPABASE_ANON_KEY.trim() : '';
export const isConfigValid = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

if (!isConfigValid) {
  console.error(
    '[config] Missing Supabase configuration (SUPABASE_URL / SUPABASE_ANON_KEY). ' +
    'Run `npm run config` (or `npm run dev`) to generate public/js/env.js from your .env file.'
  );
}
