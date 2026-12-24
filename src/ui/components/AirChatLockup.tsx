/** Shared key + Manrope brand lockup. Screenshot autograph stays separate. */
import React from 'react';
import { StyleSheet, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import { AirChatMark } from './AirChatMark';
import { AirChatWordmark } from './AirChatWordmark';

const MARK_RATIO = 1.16;
export type AirChatLockupProps = { height?: number; style?: StyleProp<ViewStyle> };

export function AirChatLockup({ height = 34, style }: AirChatLockupProps): React.ReactElement {
  return (
    <View style={[styles.row, { gap: height * 0.24 }, style]}>
      <AirChatMark size={Math.round(height * MARK_RATIO)} />
      <AirChatWordmark height={height} />
    </View>
  );
}

const styles = StyleSheet.create({ row: { flexDirection: 'row', alignItems: 'center' } });
