/** Local-only preparation: devices stay closed until the user enables them. */
import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { acquireCallPreviewMedia, listCallVideoInputs, type CallMediaPreferences, type CallMediaStream } from '../../core/social/callService';
import { AppModal } from './AppModal';
import { AppPressable } from './AppPressable';
import { CallRtcView, stopPreviewStream, streamUrl } from './callMediaView';
import { callLayout, callTone, font, radius, spacing } from '../theme';
import { nameInitials } from '../../core/social/contactLabel';
import { showError } from './userFeedback';

export type CallPrejoinProps = {
  name: string;
  isVideo: boolean;
  incoming?: boolean;
  onJoin: (preferences: CallMediaPreferences) => Promise<boolean>;
  onCancel: () => void;
};
export function CallPrejoin({ name, isVideo, incoming = false, onJoin, onCancel }: CallPrejoinProps): React.ReactElement {
  const [preferences, setPreferences] = useState<CallMediaPreferences>({ audio: false, video: false });
  const [preview, setPreview] = useState<CallMediaStream | null>(null);
  const [cameras, setCameras] = useState<Array<{ deviceId: string; label: string }>>([]);
  const [busy, setBusy] = useState(false);
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState('');
  const owner = useRef<CallMediaStream | null>(null);
  const generation = useRef(0);
  const alive = useRef(true);
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const wide = width > height && width >= callLayout.wideMinWidth;
  const tone = callTone('active');
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      generation.current += 1;
      stopPreviewStream(owner.current);
      owner.current = null;
    };
  }, []);
  const change = async (next: CallMediaPreferences): Promise<void> => {
    if (busy || joining) return;
    const request = ++generation.current;
    setBusy(true); setError('');
    stopPreviewStream(owner.current); owner.current = null; setPreview(null);
    // Keep the visual state honest while permission/capture is pending.
    setPreferences({ audio: false, video: false, videoDeviceId: next.videoDeviceId });
    try {
      const stream = await acquireCallPreviewMedia(next);
      if (!alive.current || generation.current !== request) { stopPreviewStream(stream); return; }
      owner.current = stream;
      setPreview(stream);
      const audio = (stream?.getAudioTracks?.() ?? []).some((track) => track.enabled && track.readyState !== 'ended');
      const videoTracks = stream?.getVideoTracks?.() ?? [];
      const video = videoTracks.some((track) => track.enabled && track.readyState !== 'ended');
      const selected = videoTracks[0]?.getSettings?.().deviceId ?? next.videoDeviceId;
      setPreferences({ audio, video, videoDeviceId: selected });
      if (video) {
        const devices = await listCallVideoInputs();
        if (alive.current && generation.current === request) setCameras(devices);
      }
    } catch {
      if (alive.current && generation.current === request) setError('Не удалось включить устройство. Проверьте доступ к микрофону и камере.');
    } finally { if (alive.current && generation.current === request) setBusy(false); }
  };
  const flip = (): void => {
    if (!preferences.video || cameras.length < 2) return;
    const index = cameras.findIndex((device) => device.deviceId === preferences.videoDeviceId);
    const next = cameras[(index + 1) % cameras.length];
    void change({ ...preferences, videoDeviceId: next.deviceId });
  };
  const join = async (): Promise<void> => {
    if (busy || joining) return;
    setJoining(true); setError('');
    generation.current += 1;
    const selected = { ...preferences };
    stopPreviewStream(owner.current); owner.current = null; setPreview(null);
    try {
      const ok = await onJoin(selected);
      if (alive.current && !ok) {
        setPreferences({ audio: false, video: false });
        setError('Не удалось подключиться. Попробуйте ещё раз.');
      }
    } catch { if (alive.current) showError('Не удалось подключиться к звонку'); }
    finally { if (alive.current) setJoining(false); }
  };
  const url = streamUrl(preview);
  const facing = preview?.getVideoTracks?.()[0]?.getSettings?.().facingMode;
  const mirror = !facing || facing === 'user' || facing === 'front';
  const disabled = busy || joining;
  return (
    <AppModal visible animationType="fade" presentationStyle="fullScreen" onRequestClose={onCancel}>
      <ScrollView style={[s.root, { backgroundColor: tone.fill }]} contentContainerStyle={[s.content, { paddingTop: Math.max(insets.top, spacing.xl), paddingBottom: Math.max(insets.bottom, spacing.xl) }, wide && s.wide]}>
        <View style={[s.stage, wide && s.stageWide]}>
          <Text accessibilityRole="header" style={[s.title, { color: tone.ink }]}>{incoming ? 'Входящий звонок' : 'Перед звонком'}</Text>
          <Text style={[s.name, { color: tone.inkMuted }]} numberOfLines={2}>{name}</Text>
          <View style={[s.preview, { backgroundColor: tone.chip, height: wide ? Math.max(160, height - 160) : Math.min(280, Math.max(160, height * 0.34)) }]}>
            {preferences.video && url && CallRtcView ? <CallRtcView key={url} style={StyleSheet.absoluteFill} streamURL={url} mirror={mirror} objectFit="cover" zOrder={0} accessibilityLabel="Предпросмотр вашей камеры" {...(Platform.OS === 'web' ? { muted: true } : {})} /> : <>
              <Text style={[s.initials, { color: tone.ink }]}>{nameInitials(name)}</Text>
              <Text style={[s.note, { color: tone.inkMuted }]}>{isVideo ? 'Камера выключена' : 'Голосовой звонок'}</Text>
            </>}
          </View>
        </View>
        <View style={[s.controls, wide && s.controlsWide]}>
          <Text style={[s.note, { color: tone.inkMuted }]}>До подключения собеседник вас не слышит и не видит.</Text>
          <AppPressable accessibilityRole="switch" accessibilityLabel="Микрофон" {...(Platform.OS === 'web' ? { 'aria-checked': preferences.audio, 'aria-disabled': disabled } : {})} accessibilityState={{ checked: preferences.audio, disabled }} disabled={disabled} onPress={() => { void change({ ...preferences, audio: !preferences.audio }); }} style={[s.control, { backgroundColor: preferences.audio ? tone.chipActive : tone.chip }]}>
            <Ionicons name={preferences.audio ? 'mic' : 'mic-off'} size={22} color={tone.ink} /><Text style={[s.label, { color: tone.ink }]}>{preferences.audio ? 'Микрофон включён' : 'Микрофон выключен'}</Text>
          </AppPressable>
          {isVideo && <AppPressable accessibilityRole="switch" accessibilityLabel="Камера" {...(Platform.OS === 'web' ? { 'aria-checked': preferences.video, 'aria-disabled': disabled } : {})} accessibilityState={{ checked: preferences.video, disabled }} disabled={disabled} onPress={() => { void change({ ...preferences, video: !preferences.video }); }} style={[s.control, { backgroundColor: preferences.video ? tone.chipActive : tone.chip }]}>
            <Ionicons name={preferences.video ? 'videocam' : 'videocam-off'} size={22} color={tone.ink} /><Text style={[s.label, { color: tone.ink }]}>{preferences.video ? 'Камера включена' : 'Камера выключена'}</Text>
          </AppPressable>}
          {preferences.video && cameras.length > 1 && <AppPressable accessibilityRole="button" accessibilityLabel="Сменить камеру" disabled={disabled} onPress={flip} style={[s.control, { backgroundColor: tone.chip }]}><Ionicons name="camera-reverse" size={22} color={tone.ink} /><Text style={[s.label, { color: tone.ink }]}>Сменить камеру</Text></AppPressable>}
          {error ? <Text accessibilityRole="alert" style={[s.note, { color: tone.ink }]}>{error}</Text> : null}
          {busy && <ActivityIndicator color={tone.ink} accessibilityLabel="Включаем устройство" />}
          <AppPressable accessibilityRole="button" accessibilityLabel={incoming ? 'Присоединиться' : 'Позвонить'} disabled={disabled} accessibilityState={{ disabled, busy: joining }} onPress={() => { void join(); }} style={[s.join, { backgroundColor: tone.accept, opacity: disabled ? 0.6 : 1 }]}><Text style={[s.joinLabel, { color: tone.acceptInk }]}>{joining ? 'Подключаем…' : incoming ? 'Присоединиться' : 'Позвонить'}</Text></AppPressable>
          <AppPressable accessibilityRole="button" accessibilityLabel={incoming ? 'Отклонить' : 'Отмена'} onPress={onCancel} style={s.cancel}><Text style={[s.label, { color: tone.inkMuted }]}>{incoming ? 'Отклонить' : 'Отмена'}</Text></AppPressable>
        </View>
      </ScrollView>
    </AppModal>
  );
}
const s = StyleSheet.create({
  root: { flex: 1 }, content: { flexGrow: 1, paddingHorizontal: spacing.xl, gap: spacing.xl, justifyContent: 'center' },
  wide: { flexDirection: 'row', alignItems: 'center' }, stage: { flexShrink: 1, gap: spacing.sm }, stageWide: { flex: 1 },
  title: { fontSize: font.xxl, fontWeight: '700' }, name: { fontSize: font.lg }, preview: { borderRadius: radius.lg, overflow: 'hidden', alignItems: 'center', justifyContent: 'center', gap: spacing.sm, marginTop: spacing.md },
  initials: { fontSize: font.xxl, fontWeight: '700' }, controls: { gap: spacing.md }, controlsWide: { width: 300, flexShrink: 0 },
  note: { fontSize: font.sm, lineHeight: 21 }, control: { minHeight: 48, borderRadius: radius.md, paddingHorizontal: spacing.lg, paddingVertical: spacing.md, flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  label: { fontSize: font.md }, join: { minHeight: 48, borderRadius: radius.md, justifyContent: 'center', alignItems: 'center', marginTop: spacing.sm, paddingHorizontal: spacing.lg }, joinLabel: { fontSize: font.md, fontWeight: '700' }, cancel: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
});
