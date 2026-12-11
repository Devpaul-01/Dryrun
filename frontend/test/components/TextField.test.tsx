import { render, screen } from '@testing-library/react-native';
import React from 'react';

import { TextField } from '@/components/ui/TextField';
import { ThemeProvider } from '@/theme/ThemeProvider';

describe('TextField', () => {
  it('exposes its label as the input accessible name', async () => {
    await render(
      <ThemeProvider>
        <TextField label="Email" value="" onChangeText={() => undefined} />
      </ThemeProvider>,
    );
    expect(screen.getByLabelText('Email')).toBeTruthy();
  });
});
