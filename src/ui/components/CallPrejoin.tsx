/** Local-only preparation: devices stay closed until the user enables them. */
import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { acquireCallPreviewMedia, listCallVideoInputs, type CallMediaPreferences, type CallMediaStream } from '../../core/social/callService';
import { AppModal } from './AppModal';
import { AppPressable } from './AppPressable';
import { CallRtcView, stopPreviewStream, streamUrl, isLocalPreviewMirrored } from './callMediaView';
import { avatarShape, font, primaryInk, radius, scrim, spacing } from '../theme';
import { useColors } from '../ThemeContext';
import { GlassSurface } from './GlassSurface';
import { nameInitials } from '../../core/social/contactLabel';
import { showError } from './userFeedback';
import { log } from '../../core/logger';
import { cameraFacing, nextCallCamera, nativeCameraDirections, type CallVideoInput } from '../../core/social/callCameras';

export type CallPrejoinProps = {
  name: string;
  avatarName?: string;
  isVideo: boolean;
  incoming?: boolean;
  onJoin: (preferences: CallMediaPreferences) => Promise<boolean>;
  onCancel: () => void;
};
export function CallPrejoin({ name, avatarName = name, isVideo, incoming = false, onJoin, onCancel }: CallPrejoinProps): React.ReactElement {
  const [preferences, setPreferences] = useState<CallMediaPreferences>({ audio: false, video: false });
  const [preview, setPreview] = useState<CallMediaStream | null>(null);
  const [cameras, setCameras] = useState<CallVideoInput[]>([]);
  const [busy, setBusy] = useState(false);
  const [previewVideoRequested, setPreviewVideoRequested] = useState(false);
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState('');
  const owner = useRef<CallMediaStream | null>(null);
  const generation = useRef(0);
  const alive = useRef(true);
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const desktop = width >= 640;
  const colors = useColors();
  const primary = primaryInk(colors);
  // Fit the complete camera image in an upright phone frame.
  const portraitPreview = !desktop && height > width;
  const previewRatio = portraitPreview ? 9 / 16 : 16 / 9;
  const previewHeight = Math.min(portraitPreview ? 400 : 240, Math.max(100, height * (portraitPreview ? 0.42 : 0.3)));
  const previewWidth = Math.min(Math.max(1, (desktop ? 480 : width) - spacing.lg * 2), previewHeight * previewRatio);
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
    setBusy(true); setPreviewVideoRequested(next.video); setError('');
    stopPreviewStream(owner.current); owner.current = null; setPreview(null);
    // Keep the visual state honest while permission/capture is pending.
    setPreferences({ audio: false, video: false, videoDeviceId: next.videoDeviceId,
      ...(next.videoFacingMode ? {videoFacingMode: next.videoFacingMode} : {}) });
    try {
      const stream = await acquireCallPreviewMedia(next);
      if (!alive.current || generation.current !== request) { stopPreviewStream(stream); return; }
      owner.current = stream;
      setPreview(stream);
      const audio = (stream?.getAudioTracks?.() ?? []).some((track) => track.enabled && track.readyState !== 'ended');
      const videoTracks = stream?.getVideoTracks?.() ?? [];
      const video = videoTracks.some((track) => track.enabled && track.readyState !== 'ended');
      const settings = videoTracks[0]?.getSettings?.();
      const selected = settings?.deviceId ?? next.videoDeviceId;
      const facing = settings?.facingMode === 'user' || settings?.facingMode === 'environment' ? settings.facingMode : next.videoFacingMode;
      setPreferences({ audio, video, videoDeviceId: selected,
        ...(next.videoFacingMode && facing ? {videoFacingMode: facing} : {}) });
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
    const next = nextCallCamera(cameras, preferences.videoDeviceId, preferences.videoFacingMode);
    if (!next) return;
    const facing = nativeCameraDirections(Platform.OS) ? cameraFacing(next) : undefined;
    void change({ ...preferences, videoDeviceId: facing ? undefined : next.deviceId,
      ...(facing ? {videoFacingMode: facing} : {}) });
  };
  const join = async (): Promise<void> => {
    if (busy || joining) return;
    log.info('ui_call_prejoin_action', { control: 'join', incoming, audio: preferences.audio, video: preferences.video });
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
  const mirror = isLocalPreviewMirrored(preview);
  const disabled = busy || joining;
  return (
    <AppModal visible transparent animationType="fade" onRequestClose={onCancel}>
      <View style={[s.overlay, { paddingTop: insets.top + spacing.md }, desktop && s.overlayDesktop]}>
        <AppPressable noScale accessibilityRole="button" accessibilityLabel={incoming ? 'Отклонить звонок' : 'Закрыть подготовку к звонку'} style={[StyleSheet.absoluteFill, { backgroundColor: scrim.modal }]} onPress={onCancel} />
        <GlassSurface variant="prominent" style={[s.sheet, { maxHeight: height - insets.top - spacing.md }, desktop && s.sheetDesktop]}>
          <View style={s.heading}>
            <View style={[s.avatar, { backgroundColor: colors.background }]}><Text style={[s.initials, { color: colors.text }]}>{nameInitials(avatarName)}</Text></View>
            <View style={s.identity}>
              <Text accessibilityRole="header" style={[s.name, { color: colors.text }]} numberOfLines={2}>{name}</Text>
              <Text style={[s.note, { color: colors.textSecondary }]}>{incoming ? (isVideo ? 'Входящий видеозвонок' : 'Входящий звонок') : (isVideo ? 'Видеозвонок' : 'Звонок')}</Text>
            </View>
            <AppPressable accessibilityRole="button" accessibilityLabel={incoming ? 'Отклонить' : 'Отмена'} onPress={onCancel} style={s.close}><Ionicons name="close" size={22} color={colors.textMuted} /></AppPressable>
          </View>
          <ScrollView style={s.body} contentContainerStyle={s.bodyContent}>
            {(preferences.video || (busy && previewVideoRequested)) && CallRtcView && <View testID="call-camera-preview-frame" style={[s.preview, { backgroundColor: colors.background, width: previewWidth, aspectRatio: previewRatio }]}>
              {url ? <CallRtcView key={url} style={StyleSheet.absoluteFill} streamURL={url} mirror={mirror} objectFit="contain" zOrder={0} accessibilityLabel="Предпросмотр вашей камеры" {...(Platform.OS === 'web' ? { muted: true } : {})} /> : <ActivityIndicator color={colors.primary} accessibilityLabel="Подготовка камеры" />}
            </View>}
            <View style={s.deviceRow}>
              <AppPressable accessibilityRole="switch" accessibilityLabel="Микрофон" {...(Platform.OS === 'web' ? { 'aria-checked': preferences.audio, 'aria-disabled': disabled } : {})} accessibilityState={{ checked: preferences.audio, disabled }} disabled={disabled} onPress={() => { log.info('ui_call_prejoin_action', { control: 'microphone', incoming, audio: preferences.audio, video: preferences.video }); void change({ ...preferences, audio: !preferences.audio }); }} style={s.device}>
                <View style={[s.deviceGlyph, { backgroundColor: preferences.audio ? colors.primary : colors.background }]}><Ionicons name={preferences.audio ? 'mic' : 'mic-off'} size={24} color={preferences.audio ? primary.text : colors.textMuted} /></View>
                <Text style={[s.label, { color: colors.text }]}>Микрофон</Text>
              </AppPressable>
              {isVideo && <AppPressable accessibilityRole="switch" accessibilityLabel="Камера" {...(Platform.OS === 'web' ? { 'aria-checked': preferences.video, 'aria-disabled': disabled } : {})} accessibilityState={{ checked: preferences.video, disabled }} disabled={disabled} onPress={() => { log.info('ui_call_prejoin_action', { control: 'camera', incoming, audio: preferences.audio, video: preferences.video }); void change({ ...preferences, video: !preferences.video }); }} style={s.device}>
                <View style={[s.deviceGlyph, { backgroundColor: preferences.video ? colors.primary : colors.background }]}><Ionicons name={preferences.video ? 'videocam' : 'videocam-off'} size={24} color={preferences.video ? primary.text : colors.textMuted} /></View>
                <Text style={[s.label, { color: colors.text }]}>Камера</Text>
              </AppPressable>}
              {(preferences.video || (busy && previewVideoRequested)) && cameras.length > 1 && <AppPressable accessibilityRole="button" accessibilityLabel="Сменить камеру" disabled={disabled} onPress={flip} style={s.device}><View style={[s.deviceGlyph, { backgroundColor: colors.background }]}><Ionicons name="camera-reverse" size={24} color={colors.text} /></View><Text style={[s.label, { color: colors.text }]}>Сменить</Text></AppPressable>}
            </View>
            <Text style={[s.note, { color: colors.textSecondary }]}>До подключения вас не слышно и не видно.</Text>
            {error ? <Text accessibilityRole="alert" style={[s.note, { color: colors.text }]}>{error}</Text> : null}
            {busy && <ActivityIndicator color={colors.primary} accessibilityLabel="Включаем устройство" />}
          </ScrollView>
          <View style={[s.footer, { paddingBottom: Math.max(desktop ? spacing.lg : insets.bottom, spacing.lg) }]}>
            <AppPressable accessibilityRole="button" accessibilityLabel={incoming ? 'Присоединиться' : 'Позвонить'} disabled={disabled} accessibilityState={{ disabled, busy: joining }} onPress={() => { void join(); }} style={[s.join, { backgroundColor: colors.primary, opacity: disabled ? 0.6 : 1 }]}><Text style={[s.joinLabel, { color: primary.text }]}>{joining ? 'Подключаем…' : incoming ? 'Присоединиться' : 'Позвонить'}</Text></AppPressable>
          </View>
        </GlassSurface>
      </View>
    </AppModal>
  );
}
const s = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end' }, overlayDesktop: { justifyContent: 'center', alignItems: 'center', paddingHorizontal: spacing.xl },
  sheet: { borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, overflow: 'hidden', width: '100%' }, sheetDesktop: { maxWidth: 480, borderRadius: radius.lg },
  heading: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingHorizontal: spacing.lg, paddingTop: spacing.lg, paddingBottom: spacing.md },
  avatar: { ...avatarShape(44), alignItems: 'center', justifyContent: 'center' }, initials: { fontSize: font.md, fontWeight: '700' }, identity: { flex: 1, gap: spacing.xs }, name: { fontSize: font.lg, fontWeight: '600' },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: radius.full },
  body: { flexGrow: 0, flexShrink: 1 }, bodyContent: { paddingHorizontal: spacing.lg, gap: spacing.md },
  preview: { alignSelf: 'center', alignItems: 'center', justifyContent: 'center', borderRadius: radius.md, overflow: 'hidden' }, deviceRow: { flexDirection: 'row', justifyContent: 'center', gap: spacing.md },
  device: { flex: 1, minHeight: 80, alignItems: 'center', justifyContent: 'center', borderRadius: radius.md, paddingVertical: spacing.sm, gap: spacing.sm }, deviceGlyph: { width: 52, height: 52, borderRadius: radius.full, alignItems: 'center', justifyContent: 'center' },
  label: { fontSize: font.sm, fontWeight: '500' }, note: { fontSize: font.sm, lineHeight: 20 },
  footer: { paddingHorizontal: spacing.lg, paddingTop: spacing.lg }, join: { minHeight: 48, borderRadius: radius.md, justifyContent: 'center', alignItems: 'center', paddingHorizontal: spacing.lg }, joinLabel: { fontSize: font.md, fontWeight: '600' },
});
