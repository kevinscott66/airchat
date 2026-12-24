import React, { act } from 'react';
import { Alert } from 'react-native';
import { ProfileLinksRow } from '../ProfileLinksRow';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const renderer = require('react-test-renderer');
jest.mock('../../../../ThemeContext', () => ({ useColors: () => ({ text: '#000', textSecondary: '#444', success: '#080' }) }));
jest.mock('@expo/vector-icons', () => ({ FontAwesome6: () => null, Ionicons: () => null }));
jest.mock('../../../AppPressable', () => ({ AppPressable: 'AppPressable' }));
jest.mock('../../../../../core/identity/peerLinkVerify', () => ({
  peerLinkVerifiedAtTry: async () => ({ at: 123, source: mockSource }),
  verifyPeerLink: async () => ({ ok: true, verifiedAt: 123, source: mockSource }),
}));
let mockSource: 'airchat' | undefined;

it('renders administrative provenance only when the verifier returned it', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const props = { links: [{ p: 'x' as const, h: 'dobropalm', u: 'https://x.com/dobropalm/status/123', a: 'forged' }], peerPubB64: 'peer', isSelf: false, username: 'founder' };
  let tree: ReturnType<typeof renderer.create>;
  try {
    mockSource = undefined;
    await act(async () => { tree = renderer.create(<ProfileLinksRow {...props} />); });
    expect(JSON.stringify(tree!.toJSON())).not.toContain('"AirChat"');
    await act(async () => { tree!.root.findByType('AppPressable').props.onPress(); });
    expect(alert.mock.calls[0][1]).toContain('публикация');
    expect(alert.mock.calls[0][1]).not.toContain('администрацией AirChat');
    await act(async () => { tree!.unmount(); });
    mockSource = 'airchat';
    await act(async () => { tree = renderer.create(<ProfileLinksRow {...props} />); });
    expect(JSON.stringify(tree!.toJSON())).toContain('"AirChat"');
    await act(async () => { tree!.root.findByType('AppPressable').props.onPress(); });
    expect(alert.mock.calls[1][1]).toContain('Подтверждено администрацией AirChat');
    await act(async () => { tree!.unmount(); });
  } finally { alert.mockRestore(); }
});
