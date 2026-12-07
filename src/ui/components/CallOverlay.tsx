/**
 * CallOverlay - full-screen UI for voice and video calls.
 * WebRTC ownership stays in callService; this component renders its snapshots.
 *
 * v4.32.587. Оформление приведено к языку приложения — «жидкому стеклу».
 *
 * Стекло здесь не косметика поверх прежнего экрана, а два разных рецепта,
 * и разделены они не по вкусу, а по тому, ЧТО лежит под панелью:
 *
 *   • над чужим кадром (видео собеседника) заливка панели — `mediaScrim.bar`.
 *     Кадр произвольный, худший случай белый, и единственная величина, о
 *     которой в этом файле есть доказанное утверждение, — это 0.6 чёрного:
 *     она даёт белым чернилам 5.2:1 даже поверх белой фотографии (см. токен и
 *     themeContrast.test.ts). Выводить прозрачность «на глаз» над кадром
 *     нельзя — там не из чего выводить.
 *
 *   • над собственным фоном звонка заливка выводится из `callTone`. Итоговый
 *     цвет полупрозрачной панели лежит МЕЖДУ токеном и фоном, а фон темнее
 *     токена (и `chip`, и `chipActive` — это осветление `fill`). То есть
 *     эффективная подложка не светлее той, на которой themeContrast мерил
 *     подписи, и порог 4.5:1 сохраняется в ту сторону, в какую он должен
 *     сохраняться.
 *
 * И главное: размытие показывает то, что под ним. Над РОВНОЙ заливкой под ним
 * нет ничего, и «стеклянная» панель над ней — просто панель другого оттенка.
 * Поэтому у звука появилась подложка `CallBackdrop`: два мягких пятна из
 * `tone.washA/washB`, которые размытию есть что размывать. Без неё стекло
 * пришлось бы рисовать, а не получать.
 *
 * Системное «уменьшить прозрачность» выключает размытие целиком и делает
 * заливки глухими — ровно как в `GlassSurface`.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Easing, Platform, View, Text, StyleSheet, StatusBar, Vibration, ActivityIndicator, useWindowDimensions, type StyleProp, type ViewProps, type ViewStyle } from 'react-native';
import { BlurView } from 'expo-blur';
import Svg, { Defs, Ellipse, RadialGradient, Stop } from 'react-native-svg';
import { AppPressable } from './AppPressable';
import { avatarShape, callLayout, callTone, callWash, font, glass, mediaScrim, radius, spacing, withAlpha, type CallTone } from '../theme';
import { AppModal as Modal } from './AppModal';
import { useReducedMotion, useReducedTransparency } from '../motionPrefs';
import { setAudioModeAsync } from 'expo-audio';
import { Ionicons } from '@expo/vector-icons';
import {
  subscribeCall,
  subscribeCallMedia,
  getCallMediaStreams,
  acceptCall,
  hangupCall,
  setCallAudioEnabled,
  setCallVideoEnabled,
  switchCamera,
  updateIncomingCallerName,
  type CallInfo,
  type CallMediaState,
  type CallMediaPreferences,
} from '../../core/social/callService';
import { listContactsRead } from '../../core/social/contacts';
import { log } from '../../core/logger';
import { formatClockDuration } from '../time/durationLabel';
import { nameInitials } from '../../core/social/contactLabel';
import { callerDisplay, type CallerDisplay } from './callerDisplay';
import { rawErrorText } from './userErrorText';
import { showError } from './userFeedback';
import { CallRtcView as RtcView, streamUrl, resumeCallPlayback, isLocalPreviewMirrored } from './callMediaView';
import { CallPrejoin } from './CallPrejoin';
import { subscribeCallPreparation, cancelCallPreparation, joinPreparedCall, type CallPreparation } from '../callPreparation';

type IoniconName = React.ComponentProps<typeof Ionicons>['name'];

/**
 * Подсветка под фоном звонка: то, что размывает стекло.
 *
 * Живёт ВНУТРИ сцены (портрет и имя), а не в корне экрана, и это не вёрстка,
 * а требование контраста. Фон идущего звонка выведен из того же зелёного, что
 * и кнопка «принять», и подходит к порогу графики 3:1 впритык: любое
 * осветление под круглыми кнопками уводит их за порог. Поэтому область
 * действий остаётся на ровной заливке, а светится только верх экрана.
 *
 * Слой — во всю страницу, БЕЗ отступов контейнера. В 587-й он лежал внутри
 * `s.audioStage`, у которого сверху 56 точек паддинга родителя, а снизу —
 * панель кнопок; SVG режется по своему вьюпорту, и поперёк экрана шёл
 * видимый шов ровно по этой границе. Границу теперь держит геометрия пятен,
 * а не обрезка.
 *
 * `wide` выбирает раскладку: в столбике кнопки внизу и пятна живут вверху, в
 * двух колонках кнопки справа и пятна уходят влево. И геометрия, и пиковые
 * непрозрачности живут в `callWash` — там же записано, из каких замеров они
 * взяты. Проверяется в themeContrast.test.ts.
 */
function CallBackdrop({ tone, wide }: { tone: CallTone; wide: boolean }): React.ReactElement {
  const g = wide ? callWash.landscape : callWash.portrait;
  return (
    <Svg pointerEvents="none" style={StyleSheet.absoluteFill} width="100%" height="100%">
      <Defs>
        <RadialGradient id="call-wash-a" cx="50%" cy="50%" r="50%">
          <Stop offset="0" stopColor={tone.washA} stopOpacity={callWash.peakA} />
          <Stop offset="0.55" stopColor={tone.washA} stopOpacity={callWash.midA} />
          <Stop offset="1" stopColor={tone.washA} stopOpacity={0} />
        </RadialGradient>
        <RadialGradient id="call-wash-b" cx="50%" cy="50%" r="50%">
          <Stop offset="0" stopColor={tone.washB} stopOpacity={callWash.peakB} />
          <Stop offset="0.55" stopColor={tone.washB} stopOpacity={callWash.midB} />
          <Stop offset="1" stopColor={tone.washB} stopOpacity={0} />
        </RadialGradient>
      </Defs>
      {/* Со стороны, противоположной кнопкам, пятна выходят за края экрана —
          так их собственный край гарантированно не читается. Со стороны кнопок
          наоборот: край обязан остаться внутри экрана и не дойти до них. */}
      <Ellipse cx={`${g.a.cx}%`} cy={`${g.a.cy}%`} rx={`${g.a.rx}%`} ry={`${g.a.ry}%`} fill="url(#call-wash-a)" />
      <Ellipse cx={`${g.b.cx}%`} cy={`${g.b.cy}%`} rx={`${g.b.rx}%`} ry={`${g.b.ry}%`} fill="url(#call-wash-b)" />
    </Svg>
  );
}

/**
 * Стеклянная панель экрана звонка: размытие, полупрозрачная заливка и кромки.
 *
 * `overMedia` выбирает рецепт (см. шапку файла). Кромки — те же, что у
 * `GlassSurface`: светлая сверху, тёмная снизу; именно они и отличают стекло
 * от матового окна, показывая толщину.
 */
function CallGlass({ tone, fill, overMedia = false, style, children, ...viewProps }: ViewProps & {
  tone: CallTone;
  fill: string;
  overMedia?: boolean;
  style?: StyleProp<ViewStyle>;
  children?: React.ReactNode;
}): React.ReactElement {
  const solid = useReducedTransparency();
  const background = solid || overMedia ? fill : withAlpha(fill, glass.fill.prominent);
  return (
    <View {...viewProps} style={[cg.panel, { backgroundColor: background, borderColor: withAlpha(tone.ink, glass.rim) }, style]}>
      {solid ? null : (
        <BlurView pointerEvents="none" intensity={glass.intensity.prominent} tint="dark" style={StyleSheet.absoluteFill} />
      )}
      <View pointerEvents="none" style={[cg.rim, { backgroundColor: withAlpha(tone.ink, glass.rim) }]} />
      <View pointerEvents="none" style={[cg.shade, { backgroundColor: withAlpha(glass.shadeInk, glass.shade) }]} />
      {children}
    </View>
  );
}

const cg = StyleSheet.create({
  panel: { overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth },
  rim: { position: 'absolute', top: 0, left: 0, right: 0, height: StyleSheet.hairlineWidth * 2 },
  shade: { position: 'absolute', bottom: 0, left: 0, right: 0, height: StyleSheet.hairlineWidth * 2 },
});

function CallerAvatar({ name, tone, compact = false }: { name: string; tone: CallTone; compact?: boolean }): React.ReactElement {
  const initials = nameInitials(name);
  return (
    <View style={[av.circle, compact && av.compactCircle, { backgroundColor: tone.avatarFill, borderColor: withAlpha(tone.ink, glass.rim) }]}>
      <Text style={[av.text, compact && av.compactText, { color: tone.avatarInk }]}>{initials}</Text>
    </View>
  );
}

const av = StyleSheet.create({
  circle: { ...avatarShape(100), alignItems: 'center', justifyContent: 'center', marginBottom: spacing.xl, borderWidth: StyleSheet.hairlineWidth },
  compactCircle: { ...avatarShape(64), marginBottom: 0 },
  text: { fontSize: 36, fontWeight: '700' },
  compactText: { fontSize: font.xxl },
});

/**
 * Кольца входящего вызова.
 *
 * Кольца ПУЛЬСИРУЮТ: входящий звонок — единственное состояние экрана, которое
 * требует ответа прямо сейчас, и движение здесь несёт этот смысл, а не украшает.
 * При системном «уменьшить движение» пульсация не запускается вовсе, и кольца
 * остаются такими же, какими были до 587-й, — статичными.
 */
function RingingRings({ tone }: { tone: CallTone }): React.ReactElement {
  const still = useReducedMotion();
  const pulse = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (still) return;
    const loop = Animated.loop(
      Animated.timing(pulse, { toValue: 1, duration: 2200, easing: Easing.out(Easing.ease), useNativeDriver: true }),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse, still]);

  return (
    <View style={ring.rings} pointerEvents="none">
      {[1, 0.7, 0.45].map((scale, i) => (
        <Animated.View
          key={i}
          style={[
            ring.circle,
            {
              width: 160 * scale,
              height: 160 * scale,
              borderRadius: radius.full,
              borderColor: tone.ring,
              opacity: still ? 1 : pulse.interpolate({ inputRange: [0, 1], outputRange: [0.85, 0.15] }),
              transform: [{ scale: still ? 1 : pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.35] }) }],
            },
          ]}
        />
      ))}
    </View>
  );
}

function CallControl({ icon, label, caption = label, tone, overMedia, active = false, loading = false, onPress }: {
  icon: IoniconName;
  label: string;
  caption?: string;
  loading?: boolean;
  tone: CallTone;
  overMedia: boolean;
  active?: boolean;
  onPress: () => void;
}): React.ReactElement {
  return (
    <AppPressable
      style={s.controlSlot}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active, busy: loading }}
    >
      <CallGlass
        tone={tone}
        fill={active ? tone.chipActive : tone.chip}
        // Над кадром нажатая кнопка обязана оставаться отличимой от ненажатой,
        // а прозрачная заливка поверх произвольного видео этого не гарантирует:
        // на пёстром кадре обе читаются как «немного мутное пятно». Поэтому
        // над видео заливка глухая — различие несёт она, а не подложка.
        overMedia={overMedia}
        style={s.controlBtn}
      >
        {loading ? <ActivityIndicator size="small" color={tone.ink} /> : <Ionicons name={icon} size={24} color={tone.ink} />}
      </CallGlass>
      <Text style={[s.controlLabel, { color: tone.ink }]}>{caption}</Text>
    </AppPressable>
  );
}

function VideoFallback({ who, tone, stateLabel, incoming, wide }: { who: CallerDisplay; tone: CallTone; stateLabel: string; incoming: boolean; wide: boolean }): React.ReactElement {
  return (
    <View style={s.videoFallback}>
      <CallBackdrop tone={tone} wide={wide} />
      {incoming && <RingingRings tone={tone} />}
      <CallerAvatar name={who.avatarName} tone={tone} />
      <Text style={[s.videoFallbackName, { color: mediaScrim.ink }]}>{who.name}</Text>
      <Text style={[s.videoFallbackLabel, { color: mediaScrim.inkMuted }]}>{stateLabel}</Text>
    </View>
  );
}

/**
 * `locked` — заперт ли замок приложения. Оверлей рисуется РЯДОМ с экраном
 * пароля (App.tsx), а не внутри разблокированной ветки, поэтому знать об этом
 * он может только снаружи. Что именно скрывается под замком — в callerDisplay.
 */
export function CallOverlay({ locked }: { locked: boolean }): React.ReactElement | null {
  const [call, setCall] = useState<CallInfo | null>(null);
  const [media, setMedia] = useState<CallMediaState>(() => ({
    ...getCallMediaStreams(),
    localAudioEnabled: false,
    localVideoEnabled: false,
    canSwitchCamera: false,
  }));
  const [preparation, setPreparation] = useState<CallPreparation | null>(null);
  const acceptController = useRef<AbortController | null>(null);
  const mediaIntent = useRef<{ audio?: boolean; video?: boolean }>({});
  const mediaSequence = useRef({ audio: 0, video: 0 });
  const [pendingMedia, setPendingMedia] = useState<{ audio?: boolean; video?: boolean }>({});
  const flipping = useRef<number | null>(null);
  const [readyVideoUrl, setReadyVideoUrl] = useState<string | null>(null);
  const [blockedAudioUrl, setBlockedAudioUrl] = useState<string | null>(null);
  const callFinished = !call || call.state === 'ended' || call.state === 'idle';
  useEffect(() => subscribeCallPreparation(setPreparation), []);
  useEffect(() => {
    if (locked || call?.state === 'incoming') cancelCallPreparation();
    if (locked) { acceptController.current?.abort(); acceptController.current = null; }
  }, [locked, call?.state]);
  useEffect(() => () => {
    cancelCallPreparation();
    acceptController.current?.abort();
  }, []);
  const [speakerOn, setSpeakerOn] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => subscribeCallMedia(setMedia), []);
  useEffect(() => {
    // UI intents belong to one call; late results must not affect its successor.
    const sequence = mediaSequence.current;
    sequence.audio += 1;
    sequence.video += 1;
    mediaIntent.current = {};
    flipping.current = null;
    setPendingMedia({});
    setReadyVideoUrl(null);
    setBlockedAudioUrl(null);
    return () => {
      sequence.audio += 1;
      sequence.video += 1;
    };
  }, [call?.peerPubB64, call?.startedAt, callFinished]);


  useEffect(() => {
    const unsubscribe = subscribeCall((info) => {
      setCall(info);
      if (info?.state === 'incoming') Vibration.vibrate([0, 500, 500, 500, 500, 500], true);
      else Vibration.cancel();

      if (info?.state === 'connected' && info.connectedAt) {
        if (timerRef.current) clearInterval(timerRef.current);
        setElapsed(Date.now() - info.connectedAt);
        timerRef.current = setInterval(() => setElapsed(Date.now() - (info.connectedAt ?? Date.now())), 1000);
      } else {
        if (timerRef.current) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }
        setElapsed(0);
      }

      if (!info || info.state === 'idle' || info.state === 'ended') {
        setSpeakerOn(false);
        if (Platform.OS !== 'web') void setAudioModeAsync({ allowsRecording: false, playsInSilentMode: false }).catch(() => {});
      } else if (info.state === 'connected' && Platform.OS !== 'web') {
        void setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true, shouldRouteThroughEarpiece: !speakerOn }).catch(() => {});
      }
    });
    return () => {
      unsubscribe();
      if (timerRef.current) clearInterval(timerRef.current);
      Vibration.cancel();
    };
  }, [speakerOn]);

  const nameResolvedForRef = useRef<string | null>(null);
  /**
   * v4.32.1087: книгу контактов прочитать не вышло. Отдельное состояние, а
   * не пустой список: иначе «не открылась» неотличимо от «его нет в
   * контактах», и на экран идёт обрубок ключа вместо имени.
   */
  const [bookUnreadable, setBookUnreadable] = useState(false);
  useEffect(() => {
    const peer = call?.peerPubB64;
    if (!peer) {
      nameResolvedForRef.current = null;
      setBookUnreadable(false);
      return;
    }
    // v4.32.627. Под замком книгу контактов не трогаем вовсе: имя звонящего
    // всё равно не показывается (callerDisplay), а чтение зашифрованной книги
    // — само по себе то, от чего замок стоит. Пометку о разобранном имени
    // здесь не ставим: иначе после разблокировки имя бы уже не подтянулось.
    if (locked || call?.state !== 'incoming' || nameResolvedForRef.current === peer) return;
    nameResolvedForRef.current = peer;
    let cancelled = false;
    void (async () => {
      /*
       * v4.32.1087: отметку о разобранном имени снимаем на любом отказе.
       * Она ставится ДО чтения, и одного неудачного прохода хватало, чтобы
       * имя не подтянулось до конца звонка — даже когда книга становилась
       * читаемой через секунду. Снятая отметка даёт повтор на ближайшей
       * смене замка или состояния звонка, а это ровно тот случай: чаще
       * всего книга не читается, пока телефон не разблокировали.
       */
      const failed = (error: unknown): void => {
        nameResolvedForRef.current = null;
        setBookUnreadable(true);
        log.warn('call_caller_name_resolve_failed', { err: rawErrorText(error) });
      };
      try {
        const contacts = await listContactsRead();
        if (cancelled) return;
        if (contacts === null) {
          failed(new Error('contacts_unreadable'));
          return;
        }
        setBookUnreadable(false);
        const name = contacts.find((contact) => contact.peerPublicKey === peer)?.displayName?.trim();
        if (name) updateIncomingCallerName(peer, name);
      } catch (error) {
        if (cancelled) return;
        failed(error);
      }
    })();
    return () => { cancelled = true; };
  }, [call?.peerPubB64, call?.state, locked]);

  const joinIncoming = useCallback(async (preferences: CallMediaPreferences, source: 'prejoin' | 'locked' = 'prejoin'): Promise<boolean> => {
    log.info('ui_call_accept_action', { source, audio: preferences.audio, video: preferences.video });
    if (acceptController.current) return false;
    const controller = new AbortController();
    acceptController.current = controller;
    Vibration.cancel();
    try { return await acceptCall(preferences, controller.signal); }
    finally { if (acceptController.current === controller) acceptController.current = null; }
  }, []);
  const onAccept = useCallback(() => {
    void joinIncoming({ audio: false, video: false }, 'locked')
      .then((ok) => { if (!ok) showError('Не удалось принять звонок'); })
      .catch(() => { showError('Не удалось принять звонок'); });
  }, [joinIncoming]);
  const onHangup = useCallback(() => {
    Vibration.cancel();
    mediaSequence.current.audio += 1;
    mediaSequence.current.video += 1;
    mediaIntent.current = {};
    flipping.current = null;
    setPendingMedia({});
    acceptController.current?.abort(); acceptController.current = null;
    void hangupCall();
  }, []);
  const changeMedia = useCallback((kind: 'audio' | 'video', actual: boolean): void => {
    const desired = !(mediaIntent.current[kind] ?? actual);
    const request = ++mediaSequence.current[kind];
    mediaIntent.current[kind] = desired;
    setPendingMedia((current) => ({ ...current, [kind]: desired }));
    // OFF must reach the service immediately, including while capture/flip is pending.
    const setter = kind === 'audio' ? setCallAudioEnabled : setCallVideoEnabled;
    void setter(desired).then((enabled) => {
      if (mediaSequence.current[kind] === request && enabled !== desired) showError(kind === 'audio' ? 'Не удалось включить микрофон' : 'Не удалось включить камеру');
    }).catch(() => {
      if (mediaSequence.current[kind] === request) showError('Не удалось изменить состояние устройства');
    }).finally(() => {
      if (mediaSequence.current[kind] !== request) return;
      delete mediaIntent.current[kind];
      setPendingMedia((current) => ({ ...current, [kind]: undefined }));
    });
  }, []);
  const onMute = useCallback(() => changeMedia('audio', media.localAudioEnabled), [changeMedia, media.localAudioEnabled]);
  const onVideoToggle = useCallback(() => changeMedia('video', media.localVideoEnabled), [changeMedia, media.localVideoEnabled]);
  const onCameraFlip = useCallback(() => {
    if (flipping.current !== null) return;
    const request = mediaSequence.current.video;
    flipping.current = request;
    void switchCamera().then((ok) => {
      if (mediaSequence.current.video === request && !ok) showError('Переключение камеры недоступно');
    }).catch(() => { if (mediaSequence.current.video === request) showError('Не удалось сменить камеру'); })
      .finally(() => { if (flipping.current === request) flipping.current = null; });
  }, []);
  const onSpeakerToggle = useCallback(() => {
    setSpeakerOn((current) => {
      const next = !current;
      void setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true, shouldRouteThroughEarpiece: !next }).catch(() => {});
      return next;
    });
  }, []);

  const phase = call?.state === 'ended' ? 'ended' : 'active';
  const tone = useMemo(() => callTone(phase), [phase]);
  // v4.32.589. Раскладка выбирается по ОКНУ, а не по устройству: на сайте это
  // окно браузера, которое пользователь тянет как хочет, а на iPad — реальная
  // ориентация. Списка моделей здесь быть не может; условие — то, что видно.
  const { width: winW, height: winH } = useWindowDimensions();
  const wide = winW > winH && winW >= callLayout.wideMinWidth;
  const controlsWidth = Math.round(
    Math.min(callLayout.controlsMax, Math.max(callLayout.controlsMin, winW * callLayout.controlsFraction)),
  );

  if (preparation && !locked && (!call || call.state === 'idle' || call.state === 'ended')) {
    return <CallPrejoin key={preparation.id} name={preparation.peerName} isVideo={preparation.isVideo} onJoin={(preferences) => joinPreparedCall(preparation.id, preferences)} onCancel={() => cancelCallPreparation(preparation.id)} />;
  }
  if (!call || call.state === 'idle') return null;

  const who = callerDisplay(locked, call.peerName, bookUnreadable);
  const isIncoming = call.state === 'incoming';
  if (isIncoming && !locked) {
    return <CallPrejoin key={`${call.peerPubB64}:${call.startedAt}`} name={who.name} isVideo={call.isVideo} incoming onJoin={joinIncoming} onCancel={onHangup} />;
  }
  const isOutgoing = call.state === 'outgoing';
  const isConnected = call.state === 'connected';
  const isEnded = call.state === 'ended';
  /**
   * v4.32.745: у разговора появилась своя первая фаза — трубку сняли, а
   * проходимого пути для звука ICE ещё не нашёл (`connectedAt === null`).
   * Раньше её не было видно: часы запускались от снятой трубки и шли поверх
   * тишины, а у звонка, который так и не соединился, набегала «длительность».
   *
   * Слово для дозвона заодно стало «Вызов…»: рядом с «Соединением…» прежнее
   * «Подключение…» читалось как то же самое, сказанное дважды.
   */
  const stateLabel = isIncoming
    ? (call.isVideo ? 'Входящий видеозвонок' : 'Входящий звонок…')
    : isOutgoing
      ? 'Вызов…'
      : isConnected
        ? (call.connectedAt ? formatClockDuration(elapsed) : 'Соединение…')
        : (call.endReason === 'media_setup_timeout' ? 'Не удалось соединиться' : 'Звонок завершён');
  const localUrl = streamUrl(media.localStream);
  const remoteUrl = streamUrl(media.remoteStream);
  const hasLocalVideo = call.isVideo && !!localUrl && !!media.localStream?.getVideoTracks?.().some((track) => track.readyState !== 'ended');
  // Receiving a negotiated track does not prove that the peer has enabled their camera.
  const remoteVideoCandidate = call.isVideo && !!remoteUrl && !!RtcView && !!media.remoteStream?.getVideoTracks?.().some((track) => track.readyState !== 'ended');
  const hasRemoteVideo = remoteVideoCandidate && readyVideoUrl === remoteUrl;
  const showCallControls = !isIncoming && !isEnded;

  return (
    <Modal visible animationType="fade" presentationStyle="fullScreen" statusBarTranslucent onRequestClose={onHangup}>
      {Platform.OS === 'web' && remoteUrl && !remoteVideoCandidate && RtcView && (
        <View pointerEvents="none" style={s.audioSink}>
          <RtcView key={remoteUrl} streamURL={remoteUrl} muted={false} onPlaybackBlocked={() => setBlockedAudioUrl(remoteUrl)} accessibilityLabel="Звук собеседника" />
        </View>
      )}
      <StatusBar barStyle="light-content" backgroundColor={hasRemoteVideo ? mediaScrim.fill : tone.fill} />
      <View style={[s.root, { backgroundColor: hasRemoteVideo ? mediaScrim.fill : tone.fill }]}>
        {/* Подсветка — отдельным слоем НАД заливкой и ПОД содержимым, во всю
            страницу. Внутри `s.container` её держать нельзя: у того есть
            отступы, а SVG режется по вьюпорту — отсюда и был шов. */}
        {!call.isVideo && <CallBackdrop tone={tone} wide={wide} />}
        <View style={[s.container, wide && s.containerWide]}>
          {call.isVideo ? (
            <View style={[s.videoStage, wide && s.stageWide]}>
              {remoteVideoCandidate && RtcView && (
                <RtcView key={remoteUrl} style={s.remoteVideo} streamURL={remoteUrl ?? undefined} objectFit="cover" zOrder={0} accessibilityLabel="Видео собеседника" onDimensionsChange={(event) => { if (event.nativeEvent.width > 0 && event.nativeEvent.height > 0) setReadyVideoUrl(remoteUrl); }} {...(Platform.OS === 'web' ? { muted: false, onPlaybackBlocked: () => setBlockedAudioUrl(remoteUrl) } : {})} />
              )}
              {!hasRemoteVideo && <VideoFallback who={who} tone={tone} stateLabel={isConnected ? 'Ожидаем видео собеседника…' : stateLabel} incoming={isIncoming} wide={wide} />}
              <CallGlass tone={tone} fill={mediaScrim.bar} overMedia={hasRemoteVideo} style={s.videoHeader} pointerEvents="none">
                <Text style={[s.videoPeerName, { color: mediaScrim.ink }]} numberOfLines={1}>{who.name}</Text>
                <Text style={[s.videoState, { color: mediaScrim.inkMuted }]}>{stateLabel}</Text>
              </CallGlass>
              {hasLocalVideo && media.localVideoEnabled && RtcView ? (
                <View style={[s.localPreviewFrame, wide && s.localPreviewWide, { borderColor: withAlpha(mediaScrim.ink, glass.rim) }]}>
                  <RtcView style={s.localPreview} streamURL={localUrl ?? undefined} objectFit="contain" mirror={isLocalPreviewMirrored(media.localStream)} {...(Platform.OS === 'web' ? { muted: true } : {})} zOrder={1} accessibilityLabel="Предпросмотр вашей камеры" />
                </View>
              ) : (
                <CallGlass tone={tone} fill={tone.chip} overMedia={hasRemoteVideo} style={[s.localPreviewFrame, wide && s.localPreviewWide, s.localVideoOff]}>
                  <Ionicons name="videocam-off" size={24} color={tone.ink} />
                  <Text style={[s.localVideoOffText, { color: tone.ink }]}>Камера выключена</Text>
                </CallGlass>
              )}
            </View>
          ) : (
            <View style={[s.audioStage, wide && s.stageWide]}>
              {isIncoming && <RingingRings tone={tone} />}
              <CallerAvatar name={who.avatarName} tone={tone} />
              <Text style={[s.callerName, { color: tone.ink }]}>{who.name}</Text>
              <Text style={[s.stateLabel, { color: tone.inkMuted }]}>{stateLabel}</Text>
            </View>
          )}

          <View style={[s.controls, wide && [s.controlsWide, { width: controlsWidth }]]}>
            {Platform.OS === 'web' && remoteUrl && blockedAudioUrl === remoteUrl && <AppPressable accessibilityRole="button" accessibilityLabel="Включить звук собеседника" style={[s.playAudio, { backgroundColor: tone.chip }]} onPress={() => {
              void resumeCallPlayback(remoteUrl).then((ok) => { if (ok) setBlockedAudioUrl(null); else showError('Браузер не разрешил воспроизведение звука'); });
            }}><Text style={{ color: tone.ink }}>Включить звук собеседника</Text></AppPressable>}
            {showCallControls && (
              <View style={s.controlRow}>
                <CallControl caption="Микрофон" loading={pendingMedia.audio === true && !media.localAudioEnabled} icon={media.localAudioEnabled ? 'mic' : 'mic-off'} label={pendingMedia.audio === true && !media.localAudioEnabled ? 'Отменить включение микрофона' : media.localAudioEnabled ? 'Выключить микрофон' : 'Включить микрофон'} tone={tone} overMedia={hasRemoteVideo} active={!media.localAudioEnabled} onPress={onMute} />
                {Platform.OS !== 'web' && <CallControl icon={speakerOn ? 'volume-high' : 'volume-medium'} label={speakerOn ? 'Динамик' : 'Трубка'} tone={tone} overMedia={hasRemoteVideo} active={speakerOn} onPress={onSpeakerToggle} />}
                {call.isVideo && (
                  <>
                    <CallControl caption="Камера" loading={pendingMedia.video === true && !media.localVideoEnabled} icon={media.localVideoEnabled ? 'videocam' : 'videocam-off'} label={pendingMedia.video === true && !media.localVideoEnabled ? 'Отменить включение камеры' : media.localVideoEnabled ? 'Выключить камеру' : 'Включить камеру'} tone={tone} overMedia={hasRemoteVideo} active={!media.localVideoEnabled} onPress={onVideoToggle} />
                    {media.localVideoEnabled && media.canSwitchCamera && <CallControl caption="Сменить" icon="camera-reverse" label="Сменить камеру" tone={tone} overMedia={hasRemoteVideo} onPress={onCameraFlip} />}
                  </>
                )}
              </View>
            )}

            <View style={s.hangupRow}>
              {isIncoming && (
                <View style={s.answerAction}>
                  <AppPressable style={[s.roundBtn, { backgroundColor: tone.accept, borderColor: withAlpha(tone.acceptInk, glass.rim) }]} onPress={onAccept} accessibilityRole="button" accessibilityLabel="Принять">
                    <Ionicons name="call" size={30} color={tone.acceptInk} />
                  </AppPressable>
                  <Text style={[s.incomingLabel, { color: tone.inkMuted }]}>Принять</Text>
                </View>
              )}
              <View style={s.answerAction}>
                <AppPressable style={[s.roundBtn, { backgroundColor: tone.hangup, borderColor: withAlpha(tone.hangupInk, glass.rim) }]} onPress={onHangup} accessibilityRole="button" accessibilityLabel={isEnded ? 'Закрыть' : 'Отклонить'}>
                  <Ionicons name={isEnded ? 'close' : 'call'} size={30} color={tone.hangupInk} style={isEnded ? undefined : s.rotateIcon} />
                </AppPressable>
                {isIncoming && <Text style={[s.incomingLabel, { color: tone.inkMuted }]}>Отклонить</Text>}
              </View>
            </View>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const ring = StyleSheet.create({
  rings: { position: 'absolute', width: 160, height: 160, alignItems: 'center', justifyContent: 'center' },
  circle: { position: 'absolute', borderWidth: 1.5 },
});

const s = StyleSheet.create({
  // `root` — заливка и подсветка во всю страницу; `container` — содержимое с
  // отступами. Разделены ровно ради этого: подсветке нужен полный экран.
  root: { flex: 1 },
  audioSink: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', opacity: 0 },
  playAudio: { padding: spacing.md, borderRadius: radius.md, minHeight: 44, justifyContent: 'center' },
  container: { flex: 1, alignItems: 'center', justifyContent: 'space-between', paddingTop: 56, paddingBottom: 40 },
  // Широкое окно: сцена слева, кнопки колонкой справа.
  //
  // 56 точек сверху набраны под строку состояния телефона в портрете; в альбоме
  // её там нет, а высоты, наоборот, мало — отступ снимается. По горизонтали
  // наоборот добавляется: в альбоме у iPhone в браузере по краям вырез и
  // скруглённые углы, и содержимое к самому краю прижимать нельзя.
  containerWide: { flexDirection: 'row', alignItems: 'center', paddingTop: spacing.xl, paddingBottom: spacing.xl, paddingHorizontal: spacing.xl },
  audioStage: { flex: 1, width: '100%', alignItems: 'center', justifyContent: 'center' },
  // `width: '100%'` в строке распёрло бы сцену на всё окно и выдавило колонку
  // кнопок за экран: в ряду ширину задаёт `flex`, а не проценты.
  stageWide: { width: 'auto', height: '100%' },
  callerName: { fontSize: font.xxl, fontWeight: '700', textAlign: 'center', marginBottom: spacing.sm },
  stateLabel: { fontSize: font.md, textAlign: 'center' },
  videoStage: { flex: 1, width: '100%', overflow: 'hidden', backgroundColor: mediaScrim.fill },
  remoteVideo: { ...StyleSheet.absoluteFillObject },
  videoFallback: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', backgroundColor: mediaScrim.fill },
  videoFallbackName: { fontSize: font.xxl, fontWeight: '700', marginTop: spacing.lg },
  videoFallbackLabel: { fontSize: font.md, marginTop: spacing.sm },
  videoHeader: { position: 'absolute', top: spacing.lg, left: spacing.lg, right: spacing.lg, borderRadius: radius.lg, paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
  videoPeerName: { fontSize: font.xl, fontWeight: '700' },
  videoState: { fontSize: font.sm, marginTop: spacing.xs },
  localPreviewFrame: { position: 'absolute', right: spacing.lg, bottom: spacing.lg, width: 112, aspectRatio: 9 / 16, borderRadius: radius.lg, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth, backgroundColor: mediaScrim.fill },
  localPreviewWide: { width: 144, aspectRatio: 16 / 9 },
  localPreview: { flex: 1 },
  localVideoOff: { alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.sm },
  localVideoOffText: { fontSize: font.xs, textAlign: 'center', marginTop: spacing.sm },
  controls: { width: '100%', alignItems: 'center', gap: spacing.xl, paddingHorizontal: spacing.lg, paddingTop: spacing.lg },
  // Ширину колонки считает сам компонент (зажим из `callLayout`), здесь — то,
  // что от ширины не зависит. `flexShrink: 0`: колонка не сжимается под сценой,
  // иначе «принять» и «отклонить» перестали бы помещаться рядом.
  // `controlRow` уже умеет переносить строки, поэтому четыре кнопки видеозвонка
  // в узкой колонке встают 2×2 сами.
  controlsWide: { flexShrink: 0, paddingTop: 0, paddingHorizontal: 0, marginLeft: spacing.xl },
  controlRow: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'center', flexWrap: 'wrap', columnGap: spacing.md, rowGap: spacing.md },
  controlSlot: { minWidth: 60, maxWidth: 80, alignItems: 'center', borderRadius: radius.md },
  controlBtn: { alignItems: 'center', justifyContent: 'center', width: 52, height: 52, borderRadius: radius.full },
  controlLabel: { fontSize: font.xs, marginTop: spacing.sm, textAlign: 'center' },
  hangupRow: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'center', columnGap: 48 },
  answerAction: { alignItems: 'center' },
  incomingLabel: { fontSize: font.sm, minWidth: 72, textAlign: 'center', marginTop: spacing.sm },
  roundBtn: { width: 68, height: 68, borderRadius: radius.full, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth },
  rotateIcon: { transform: [{ rotate: '135deg' }] },
});
