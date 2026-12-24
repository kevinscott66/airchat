import React, { act } from 'react';
import { Text } from 'react-native';
import { useVerificationAlive } from '../VerifiedMark';

jest.mock('../../ThemeContext', () => ({ useColors: () => ({ accent: '#000000' }) }));
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const renderer = require('react-test-renderer');

function Expiry({ until }: { until?: number }): React.ReactElement {
  return <Text>{useVerificationAlive(until) ? 'verified' : 'expired'}</Text>;
}

it('a displayed verification expires without a new profile message and can be renewed', async () => {
  jest.useFakeTimers(); jest.setSystemTime(1_800_000_000_000);
  let tree: ReturnType<typeof renderer.create>;
  try {
    await act(async () => { tree = renderer.create(<Expiry until={Date.now() + 1_000} />); });
    expect(tree!.root.findByType(Text).props.children).toBe('verified');
    await act(async () => { jest.advanceTimersByTime(1_001); });
    expect(tree!.root.findByType(Text).props.children).toBe('expired');
    await act(async () => { tree!.update(<Expiry until={Date.now() + 5_000} />); });
    expect(tree!.root.findByType(Text).props.children).toBe('verified');
    await act(async () => { tree!.unmount(); });
  } finally { jest.useRealTimers(); }
});

it('legacy nonexpiring grants stay visible, invalid expiry fails closed', async () => {
  let tree: ReturnType<typeof renderer.create>;
  await act(async () => { tree = renderer.create(<Expiry />); });
  expect(tree!.root.findByType(Text).props.children).toBe('verified');
  await act(async () => { tree!.update(<Expiry until={NaN} />); });
  expect(tree!.root.findByType(Text).props.children).toBe('expired');
  await act(async () => { tree!.unmount(); });
});
