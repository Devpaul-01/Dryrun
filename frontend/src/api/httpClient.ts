import axios, {
  type AxiosError,
  type AxiosRequestConfig,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';

import { env } from '@/config/env';
import { getAuthTokens, useAuthStore } from '@/stores/authStore';
import { useUpgradeStore } from '@/stores/upgradeStore';
import { getActiveWorkspaceId } from '@/stores/workspaceStore';
import type { ApiErrorBody, FeatureGateError } from '@/types/api';
import {
  AccountDeletedException,
  ApiException,
  EmailNotVerifiedException,
  FeatureGateException,
  RateLimitException,
} from '@/types/errors';

/**
 * Single Axios instance per architecture doc §4.1: base URL, auth header
 * injection, workspace header injection, 401/402/429 interception.
 */
export const httpClient = axios.create({
  baseURL: env.apiRoot,
  timeout: 30_000,
});

// ---- Request: attach Authorization + x-workspace-id ----

httpClient.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  const tokens = getAuthTokens();
  if (tokens?.accessToken) {
    config.headers.set('Authorization', `Bearer ${tokens.accessToken}`);
  }

  const workspaceId = getActiveWorkspaceId();
  if (workspaceId) {
    config.headers.set('x-workspace-id', workspaceId);
  }

  return config;
});

// ---- Response: 401 refresh-and-replay, 402 feature gate, 429 rate limit ----

let refreshPromise: Promise<string | null> | null = null;
/** True when the last refresh failed for a reason that does not mean the session is dead (429, 5xx, offline). */
let lastRefreshWasTransient = false;

/**
 * Only an explicit rejection of the refresh token (400/401) ends the session. A 429, a 5xx or a network
 * error says nothing about the token, so the user must stay signed in (audit AW-04).
 */
export function isRefreshTokenRejection(error: unknown): boolean {
  const status = (error as AxiosError | undefined)?.response?.status;
  return status === 400 || status === 401;
}

/**
 * Attempts a single silent token refresh. Concurrent 401s during the same
 * refresh share one in-flight promise rather than firing N parallel
 * refresh calls (architecture doc §4.1: "attempt a single silent token
 * refresh ... and replay the original request once").
 */
async function refreshAccessToken(): Promise<string | null> {
  const tokens = getAuthTokens();
  if (!tokens?.refreshToken) return null;

  if (!refreshPromise) {
    refreshPromise = axios
      .post<{ access_token: string; refresh_token: string; expires_at: string }>(
        `${env.apiRoot}/auth/refresh`,
        { refresh_token: tokens.refreshToken },
        { timeout: 15_000 },
      )
      .then(async (res) => {
        lastRefreshWasTransient = false;
        await useAuthStore.getState().setTokens({
          accessToken: res.data.access_token,
          refreshToken: res.data.refresh_token,
          expiresAt: res.data.expires_at,
        });
        return res.data.access_token;
      })
      .catch(async (error: unknown) => {
        if (isRefreshTokenRejection(error)) {
          lastRefreshWasTransient = false;
          await useAuthStore.getState().clearTokens();
        } else {
          lastRefreshWasTransient = true;
        }
        return null;
      })
      .finally(() => {
        refreshPromise = null;
      });
  }

  return refreshPromise;
}

interface RetryableRequestConfig extends AxiosRequestConfig {
  _retried?: boolean;
}

httpClient.interceptors.response.use(
  (response: AxiosResponse) => response,
  async (error: AxiosError<ApiErrorBody>) => {
    const { response, config } = error;

    if (!response || !config) {
      // Network error / timeout — nothing to special-case, let the caller
      // (React Query's retry policy) handle it.
      return Promise.reject(error);
    }

    const retryableConfig = config as RetryableRequestConfig;

    if (response.status === 401 && !retryableConfig._retried) {
      retryableConfig._retried = true;
      const newAccessToken = await refreshAccessToken();

      if (newAccessToken) {
        retryableConfig.headers = {
          ...retryableConfig.headers,
          Authorization: `Bearer ${newAccessToken}`,
        };
        return httpClient.request(retryableConfig);
      }

      // The refresh was rejected for a transient reason (rate limit, server error, offline): keep the
      // session and surface the original failure so the caller can retry later.
      if (lastRefreshWasTransient) return Promise.reject(new ApiException(response.status, response.data));

      // Refresh token rejected — tokens are already cleared by refreshAccessToken,
      // which routes the app back to (public) via the auth-gate layout.
      return Promise.reject(new ApiException(401, response.data));
    }

    if (response.status === 403 && response.data?.error === 'EMAIL_NOT_VERIFIED') {
      return Promise.reject(new EmailNotVerifiedException(response.data));
    }

    if (response.status === 403 && response.data?.error === 'ACCOUNT_DELETED') {
      return Promise.reject(new AccountDeletedException(response.data));
    }

    if (response.status === 402) {
      const gate = response.data as unknown as FeatureGateError;
      // One global upgrade sheet for every gated action (architecture doc §2.8).
      useUpgradeStore.getState().show(gate);
      return Promise.reject(new FeatureGateException(gate));
    }

    if (response.status === 429) {
      return Promise.reject(new RateLimitException(response.data));
    }

    return Promise.reject(new ApiException(response.status, response.data));
  },
);
