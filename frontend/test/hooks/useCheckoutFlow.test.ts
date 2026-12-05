import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react-native';
import { HttpResponse, http } from 'msw';
import React from 'react';

import { queryClient } from '@/api/queryClient';
import { env } from '@/config/env';
import { useCheckoutFlow } from '@/hooks/useCheckoutFlow';

import { server } from '../mocks/server';

jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn().mockResolvedValue({ type: 'dismiss' }) }));
jest.useFakeTimers({ advanceTimers: true });

const API = env.apiRoot;
const wrapper = ({ children }: { children: React.ReactNode }) =>
  React.createElement(QueryClientProvider, { client: queryClient }, children);

describe('useCheckoutFlow (BL-07)', () => {
  afterEach(() => queryClient.clear());

  it('succeeds when the webhook already activated the subscription (idempotent confirm)', async () => {
    server.use(http.post(`${API}/billing/checkout/tx1/confirm`, () => HttpResponse.json({ success: true, status: 'active' })));
    const { result } = await renderHook(() => useCheckoutFlow(), { wrapper });
    let ok = false;
    await act(async () => {
      ok = await result.current.verify('tx1');
    });
    expect(ok).toBe(true);
    expect(result.current.phase).toBe('success');
  });

  it('keeps waiting on 202 pending, then succeeds', async () => {
    let calls = 0;
    server.use(
      http.post(`${API}/billing/checkout/tx2/confirm`, () => {
        calls += 1;
        return calls < 2
          ? HttpResponse.json({ success: false, status: 'pending' }, { status: 202 })
          : HttpResponse.json({ success: true, status: 'active' });
      }),
    );
    const { result } = await renderHook(() => useCheckoutFlow(), { wrapper });
    let ok = false;
    await act(async () => {
      const p = result.current.verify('tx2');
      await jest.advanceTimersByTimeAsync(3000);
      ok = await p;
    });
    expect(calls).toBe(2);
    expect(ok).toBe(true);
  });

  it('a definitive failure (400) is an error, not "unverified"', async () => {
    server.use(http.post(`${API}/billing/checkout/tx3/confirm`, () => HttpResponse.json({ error: 'BAD_REQUEST', message: 'x' }, { status: 400 })));
    const { result } = await renderHook(() => useCheckoutFlow(), { wrapper });
    await act(async () => {
      await result.current.verify('tx3');
    });
    expect(result.current.phase).toBe('error');
  });
});
