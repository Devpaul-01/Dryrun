// Endpoints and local-only configuration for the audit stack. Nothing here is a production secret:
// SUPABASE_ANON_KEY is read from the environment so it is never committed.
export const WEB = process.env.WEB_URL ?? 'http://localhost:8081';
export const API_ORIGIN = process.env.API_ORIGIN ?? 'http://localhost:3001';
export const API = `${API_ORIGIN}/api/v1`;
export const SUPABASE_URL = process.env.SUPABASE_URL ?? 'http://127.0.0.1:54321';
export const LLM_STUB = process.env.LLM_STUB_URL ?? 'http://127.0.0.1:4010';
export const BACKEND_LOG = process.env.BACKEND_LOG ?? '/home/claude/infra/backend.log';
export const EVIDENCE_DIR = require('node:path').resolve(__dirname, '../../audit-evidence') + '/';
export const PASSWORD = 'Str0ngPassw0rd!';

export function anonKey(): string {
  const k = process.env.SUPABASE_ANON_KEY;
  if (!k) throw new Error('SUPABASE_ANON_KEY must be set (local stack anon key)');
  return k;
}
