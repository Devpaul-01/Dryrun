import { describe, expect, it } from 'vitest';
import { listSessionsQuerySchema, renameSessionSchema, sendMessageSchema, createSessionSchema } from '../../src/modules/practice/session.schemas';
import { createPersonaSchema } from '../../src/modules/practice/persona.schemas';

describe('free-text validation rejects whitespace-only input', () => {
  it('rejects a blank message but stores real content verbatim', () => {
    expect(sendMessageSchema.safeParse({ content: '   \n\t ' }).success).toBe(false);
    const ok = sendMessageSchema.parse({ content: '  indented reply  ' });
    expect(ok.content).toBe('  indented reply  ');
  });

  it('trims titles, persona names and roles, and rejects them when blank', () => {
    expect(renameSessionSchema.safeParse({ title: '   ' }).success).toBe(false);
    expect(renameSessionSchema.parse({ title: '  Q3 pitch ' }).title).toBe('Q3 pitch');
    expect(createPersonaSchema.safeParse({ name: ' ', role: 'CFO', main_pain: '', skepticism_about: '' }).success).toBe(false);
    expect(createPersonaSchema.safeParse({ name: 'Dana', role: '  ', main_pain: '', skepticism_about: '' }).success).toBe(false);
  });

  it('trims the goal text and the history search term', () => {
    const s = createSessionSchema.parse({ scenario_type: 'skeptic', goal: { goal_type: 'book_meeting', custom_text: '  close  ' } });
    expect(s.goal?.custom_text).toBe('close');
    expect(listSessionsQuerySchema.parse({ search: '  price objection ' }).search).toBe('price objection');
  });
});
