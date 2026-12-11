import { Redirect, useLocalSearchParams } from 'expo-router';
import React from 'react';

/**
 * Auth emails link to `/reset-password?token=<token>`. On the web build that URL
 * used to hit "Unmatched Route", because the screen lives at
 * `/reset-password/[token]`. Forward the query-string form to it.
 */
export default function ResetFromQueryString() {
  const { token } = useLocalSearchParams<{ token?: string | string[] }>();
  const value = Array.isArray(token) ? token[0] : token;
  if (!value) return <Redirect href="/(public)/welcome" />;
  return <Redirect href={{ pathname: '/(public)/reset-password/[token]', params: { token: value } }} />;
}
