import { supabaseAdmin } from '../../config/supabase';

/**
 * The "Founder: ... / Prospect: ..." transcript format shared by debrief, scoring and playbooks.
 * Deliberately local to modules/coaching/: "Founder"/"Prospect" is a coaching-domain convention.
 *
 * AUDIT FIX (JC-05): the transcript is BOUNDED and CLEAN.
 *  - Rows with no content are dropped (legacy orphan/placeholder rows).
 *  - Each message is capped (MAX_MESSAGE_CHARS) and the whole transcript is capped (MAX_TRANSCRIPT_CHARS):
 *    when it is too long the opening and the closing of the conversation are kept (they carry the pitch and
 *    the outcome) and the middle is replaced by an explicit marker, never silently cut off.
 *  - Since PS-01/PS-04 the live path never persists fallback lines or half-saved turns, so nothing else needs
 *    filtering here; the AI-unavailable fallback is refused before a turn is written.
 */
export const MAX_MESSAGE_CHARS = 2_000;
export const MAX_TRANSCRIPT_CHARS = 24_000;
const FETCH_LIMIT = 1_000; // hard row bound; sessions are far shorter than this in practice

export function formatTranscript(
  messages: { role: string; content: string | null }[],
  maxChars = MAX_TRANSCRIPT_CHARS
): string {
  const lines = messages
    .filter((m) => typeof m.content === 'string' && m.content.trim().length > 0)
    .map((m) => {
      const text = m.content!.length > MAX_MESSAGE_CHARS ? `${m.content!.slice(0, MAX_MESSAGE_CHARS)}… [message truncated]` : m.content!;
      return `${m.role === 'user' ? 'Founder' : 'Prospect'}: ${text}`;
    });
  const full = lines.join('\n');
  if (full.length <= maxChars) return full;

  const marker = '\n[… middle of the conversation omitted for length …]\n';
  const budget = Math.max(0, maxChars - marker.length);
  const headBudget = Math.floor(budget * 0.4);
  const tailBudget = budget - headBudget;

  const head: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > headBudget) break;
    head.push(line);
    used += line.length + 1;
  }
  const tail: string[] = [];
  used = 0;
  for (let i = lines.length - 1; i >= head.length; i--) {
    if (used + lines[i].length + 1 > tailBudget) break;
    tail.unshift(lines[i]);
    used += lines[i].length + 1;
  }
  return head.join('\n') + marker + tail.join('\n');
}

export async function buildSessionTranscript(sessionId: string): Promise<string> {
  const { data: messages, error } = await supabaseAdmin()
    .from('session_messages')
    .select('role, content')
    .eq('session_id', sessionId)
    .neq('role', 'system')
    .order('sequence_index', { ascending: true })
    .limit(FETCH_LIMIT);
  if (error) throw new Error(`loading transcript failed: ${error.message}`);
  return formatTranscript(messages ?? []);
}
