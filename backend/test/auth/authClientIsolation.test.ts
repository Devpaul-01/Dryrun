import { describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('../../src/config/env', () => ({
  env: { supabase: { url: () => 'http://127.0.0.1:54321', serviceRoleKey: () => 'service-role-key-for-tests' } },
}));

import { supabaseAdmin, supabaseAuthClient } from '../../src/config/supabase';

// Calling a session-establishing auth method on the shared service-role client
// makes that client send the signed-in user's JWT on every later query, from
// every request: workspace resolution returned 403 for all users and signup
// failed with an RLS violation after the first login.
const SESSION_METHODS = ['signInWithPassword', 'signInWithOtp', 'signInWithOAuth', 'signInWithIdToken', 'verifyOtp', 'refreshSession', 'setSession', 'exchangeCodeForSession', 'signUp', 'updateUser'];

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? tsFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('Supabase auth client isolation', () => {
  it('gives every caller its own auth client, separate from the shared admin client', () => {
    const a = supabaseAuthClient();
    const b = supabaseAuthClient();
    expect(a).not.toBe(b);
    expect(a).not.toBe(supabaseAdmin());
    expect(supabaseAdmin()).toBe(supabaseAdmin());
  });

  it('never calls a session-establishing auth method on supabaseAdmin()', () => {
    const offenders: string[] = [];
    const pattern = new RegExp(`supabaseAdmin\\(\\)\\s*\\.auth\\s*\\.(${SESSION_METHODS.join('|')})\\(`);
    for (const file of tsFiles(join(__dirname, '..', '..', 'src'))) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (pattern.test(line)) offenders.push(`${file}:${i + 1}`);
        });
    }
    expect(offenders).toEqual([]);
  });
});
