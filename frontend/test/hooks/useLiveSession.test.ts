import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { HttpResponse, http } from 'msw';
import React from 'react';

import { queryClient } from '@/api/queryClient';
import { env } from '@/config/env';
import { useLiveSession } from '@/hooks/useLiveSession';
import type { PracticeSession } from '@/types/api';

import { server } from '../mocks/server';

const API = env.apiRoot;
const wrapper = ({ children }: { children: React.ReactNode }) =>
  React.createElement(QueryClientProvider, { client: queryClient }, children);

const session = {
  id: 's1', status: 'active', persona_snapshot: { name: 'B', interest_score: 30, trust_score: 15 },
} as unknown as PracticeSession;

const page = { items: [], next_cursor: null };

describe('useLiveSession', () => {
  afterEach(() => queryClient.clear());

  it('resumes from the persisted meters instead of the persona seed values (PS-09)', async () => {
    server.use(
      http.get(`${API}/sessions/s1/messages`, () => HttpResponse.json(page)),
      http.get(`${API}/sessions/s1`, () =>
        HttpResponse.json({
          session,
          live_state: { interest: 62, trust: 41, confusion: 3, buying_intent: 10, objection_likelihood: 5, momentum: 2 },
        }),
      ),
    );
    const { result, unmount } = await renderHook(() => useLiveSession(session), { wrapper });
    await waitFor(() => expect(result.current.historyStatus).toBe('ready'));
    expect(result.current.state.live.interest).toBe(62);
    expect(result.current.state.live.trust).toBe(41);
    unmount();
  });

  it('falls back to the seed values if the live state cannot be loaded', async () => {
    server.use(
      http.get(`${API}/sessions/s1/messages`, () => HttpResponse.json(page)),
      http.get(`${API}/sessions/s1`, () => HttpResponse.json({ error: 'X' }, { status: 500 })),
    );
    const { result, unmount } = await renderHook(() => useLiveSession(session), { wrapper });
    await waitFor(() => expect(result.current.historyStatus).toBe('ready'));
    expect(result.current.state.live.interest).toBe(30);
    unmount();
  });

  it('treats 409 TURN_IN_PROGRESS as a retryable failure, not an ended session', async () => {
    server.use(
      http.get(`${API}/sessions/s1/messages`, () => HttpResponse.json(page)),
      http.get(`${API}/sessions/s1`, () => HttpResponse.json({ session })),
      http.post(`${API}/sessions/s1/messages`, () =>
        HttpResponse.json({ error: 'TURN_IN_PROGRESS', message: 'busy' }, { status: 409 }),
      ),
    );
    const { result, unmount } = await renderHook(() => useLiveSession(session), { wrapper });
    await waitFor(() => expect(result.current.historyStatus).toBe('ready'));
    await act(async () => {
      result.current.send('hello');
    });
    await waitFor(() => expect(result.current.state.items.some((i) => i.status === 'failed')).toBe(true));
    expect(result.current.state.ended).toBe(false);
    unmount();
  });

  it('a plain 409 (session already ended) still ends the chat', async () => {
    server.use(
      http.get(`${API}/sessions/s1/messages`, () => HttpResponse.json(page)),
      http.get(`${API}/sessions/s1`, () => HttpResponse.json({ session })),
      http.post(`${API}/sessions/s1/messages`, () => HttpResponse.json({ error: 'CONFLICT', message: 'ended' }, { status: 409 })),
    );
    const { result, unmount } = await renderHook(() => useLiveSession(session), { wrapper });
    await waitFor(() => expect(result.current.historyStatus).toBe('ready'));
    await act(async () => {
      result.current.send('hello');
    });
    await waitFor(() => expect(result.current.state.ended).toBe(true));
    unmount();
  });
});
