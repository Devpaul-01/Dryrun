import React from 'react';
import { ActivityIndicator, View } from 'react-native';

import { Button, Text } from '@/components/ui';
import { useLogout } from '@/hooks/useAuth';
import type { GateErrorReason } from '@/hooks/useGateState';
import { useTheme } from '@/theme/ThemeProvider';

function Centered({ children }: { children: React.ReactNode }) {
  const theme = useTheme();
  return (
    <View
      style={{
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.bg.canvas,
        padding: theme.spacing.xl,
        gap: theme.spacing.md,
      }}
    >
      {children}
    </View>
  );
}

export function GateLoading() {
  const theme = useTheme();
  return (
    <Centered>
      <ActivityIndicator color={theme.colors.accent.primary} />
    </Centered>
  );
}

/** Button sets alignSelf: 'flex-start', which beats the column's centering; wrap it to centre it. */
function CenteredAction({ children }: { children: React.ReactNode }) {
  return <View style={{ alignSelf: 'center' }}>{children}</View>;
}

const GATE_ERROR_COPY: Record<GateErrorReason, { title: string; body: string }> = {
  offline: { title: 'Couldn’t reach DryRun', body: 'Check your connection and try again.' },
  forbidden: {
    title: 'You don’t have access right now',
    body: 'Your account couldn’t open this workspace. Try again, or log out and sign back in.',
  },
  server: { title: 'Something went wrong on our side', body: 'This one’s on us. Please try again in a moment.' },
};

export function GateError({ reason = 'offline', onRetry }: { reason?: GateErrorReason; onRetry: () => void }) {
  const logout = useLogout();
  const copy = GATE_ERROR_COPY[reason];
  return (
    <Centered>
      <Text variant="heading" style={{ textAlign: 'center' }}>
        {copy.title}
      </Text>
      <Text variant="caption" color="secondary" style={{ textAlign: 'center' }}>
        {copy.body}
      </Text>
      <CenteredAction>
        <Button label="Retry" variant="secondary" onPress={onRetry} />
      </CenteredAction>
      {reason === 'forbidden' ? (
        <CenteredAction>
          <Button label="Log out" variant="ghost" loading={logout.isPending} onPress={() => logout.mutate(undefined)} />
        </CenteredAction>
      ) : null}
    </Centered>
  );
}

/**
 * Fallback for an account with no workspace. Signup normally provisions
 * one, and the API has no endpoint to create one, so the only honest
 * options are retrying or signing out.
 */
export function GateNoWorkspace({ onRetry }: { onRetry: () => void }) {
  const logout = useLogout();
  return (
    <Centered>
      <Text variant="heading" style={{ textAlign: 'center' }}>
        No workspace found
      </Text>
      <Text variant="caption" color="secondary" style={{ textAlign: 'center' }}>
        Your account isn&apos;t part of a workspace yet. If you were invited to one, accept the
        invite first, then try again.
      </Text>
      <CenteredAction>
        <Button label="Try again" variant="secondary" onPress={onRetry} />
      </CenteredAction>
      <CenteredAction>
        <Button
          label="Log out"
          variant="ghost"
          loading={logout.isPending}
          onPress={() => logout.mutate(undefined)}
        />
      </CenteredAction>
    </Centered>
  );
}
