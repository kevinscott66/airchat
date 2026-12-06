/** Device-local reserve profiles; the original channel and its settings are retained. */
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';

import { AppSwitch } from './AppSwitch';
import { font, radius } from '../theme';
import { useThemedStyles } from '../ThemeContext';
import { useAsyncButton } from '../../core/hooks/useAsyncButton';
import { showError, showSuccess } from './userFeedback';
import { userErrorText } from './userErrorText';
import { getConfigSync, loadConfig, saveConfigOverride, type AppConfig } from '../../core/config';
import { OPENFLUX_PROFILE_SLOTS, reserveProfiles, withOpenFluxProfile, type OpenFluxProfileSlot } from '../../core/vpn/openFluxProfiles';
import { restartInternetTransport } from '../../core/transport/internet/restartInternetTransport';
import {
  applyOpenFluxProfile,
  enableOpenFluxTunnelStats,
  getOpenFluxHttpLayerActive,
  getOpenFluxRunning,
  getOpenFluxSocksAddr,
  getOpenFluxTunnelStats,
  retryOpenFlux,
  stopOpenFlux,
  type OpenFluxTunnelStats,
  type OpenFluxUiStatus,
} from '../../core/vpn/openFluxController';
import { tunnelStatsRefusalText } from '../../core/vpn/tunnelStatsRefusal';
import { addOpenFluxReviveListener } from '../../core/vpn/openFluxNetworkGuard';
import { clockTimeSec } from '../../core/time/ruDateTime';

/**
 * «Включён», а не «Работает». Разница не косметическая: статус `on` означает
 * ровно то, что ядро поднялось и отдало локальный SOCKS5 — пошёл ли в него
 * трафик приложения, эта надпись не знает. На Android знала (прокси стоит на
 * самом сетевом стеке), на iOS перехват держится на двух отдельных слоях.
 * Ответ на «работает ли» дают строка о перехвате и счётчик ниже, а не эта.
 */
const STATUS_LABEL: Record<OpenFluxUiStatus, string> = {
  off: 'Выключен',
  starting: 'Включаю…',
  // «Включён», а не «Канал поднят»: честно известно только то, что его
  // включили. Пошёл ли в него трафик — вопрос перехвата, и отвечает на него
  // строка ниже, а не эта. Прежняя надпись обещала результат, причём сама
  // оговорка к ней лежала за режимом разработчика — то есть пряталась ровно
  // от того, кому предназначалась.
  on: 'Включён',
  failed: 'Не удалось включить',
  unsupported: 'Недоступно на этом устройстве',
  // «Сборка» и «документ» — слова разработчика. Человеку важно одно: чинить
  // здесь нечего, дело в версии приложения.
  unconfigured: 'В этой версии приложения туннель не настроен',
};

/** Пока счётчик включён, обновляем его сами: считает ядро, событий оно не шлёт. */
const STATS_POLL_MS = 2000;

export type OpenFluxSettingsSectionProps = {
  /**
   * Показывать ли доказательную часть — счётчик соединений ядра.
   *
   * Обычному человеку он не помогает, а мешает: «Ни одного соединения» рядом
   * с «Включён» читается как поломка, хотя чаще всего означает, что он
   * просто ещё ничего не отправил. Включить счёт к тому же нельзя отменить до
   * перезапуска приложения, и он пишет в журнал адрес каждого соединения.
   * Тому, кто разбирается, это ровно та цифра, ради которой сюда идут; тому,
   * кто не разбирается, — кнопка, ухудшающая его же приватность.
   */
  devMode?: boolean;
};

export function OpenFluxSettingsSection({ devMode = false }: OpenFluxSettingsSectionProps = {}): React.ReactElement {
  const [enabled, setEnabled] = useState(false);
  const [profile, setProfile] = useState('');
  const [profileSlot, setProfileSlot] = useState<OpenFluxProfileSlot>('legacy');
  const [storedProfiles, setStoredProfiles] = useState<Partial<Record<OpenFluxProfileSlot, string>>>({});
  const [profileMode, setProfileMode] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [status, setStatus] = useState<OpenFluxUiStatus>('off');
  /**
   * v4.32.1058: состояние ядра прочитать не удалось.
   *
   * Отдельным признаком, а не шестым значением `OpenFluxUiStatus`: этот тип —
   * итог включения и выключения, его же отдаёт наружу мост агента, и лишнее
   * значение в нём пришлось бы разбирать всюду, где разбирают исход нажатия.
   */
  const [statusUnknown, setStatusUnknown] = useState(false);
  const [socks, setSocks] = useState<string | null>(null);
  /** См. `getOpenFluxHttpLayerActive`. `null` — неизвестно, а не «нет». */
  const [httpLayer, setHttpLayer] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  /** `null` — счётчика на этой платформе нет, весь блок ниже не показываем. */
  const [stats, setStats] = useState<OpenFluxTunnelStats | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const cfg = await loadConfig();
      if (!alive) return;
      setEnabled(!!cfg.openflux?.enabled);
      const savedProfiles = reserveProfiles(cfg.openflux);
      const requestedSlot = cfg.openflux?.selectedProfile ?? 'legacy';
      const validSlot = OPENFLUX_PROFILE_SLOTS.some((item) => item.id === requestedSlot);
      const savedSlot = validSlot ? requestedSlot : 'legacy';
      setStoredProfiles(savedProfiles);
      setProfileSlot(savedSlot);
      setProfile(validSlot ? savedProfiles[savedSlot] ?? '' : '');
      setProfileMode(cfg.openflux?.transport === 'official');
      // v4.32.1058: `null` — спросить не удалось, а не «ядро погашено».
      // `catch` тут стоял зря: обёртка свой отказ гасила внутри себя.
      const live = await getOpenFluxRunning();
      if (!alive) return;
      setStatusUnknown(live === null);
      if (live === true) {
        setStatus('on');
        const addr = await getOpenFluxSocksAddr();
        if (!alive) return;
        setSocks(addr);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  // Попал ли перехват HTTP в поднятое ядро — вопрос отдельный от «поднялось
  // ли», и ответ на него меняется на каждом подъёме: порт резервируется
  // заранее, и занять его мог кто угодно. Поэтому спрашиваем на каждую смену
  // статуса и адреса, а не один раз при открытии.
  useEffect(() => {
    setHttpLayer(status === 'on' ? getOpenFluxHttpLayerActive() : null);
  }, [status, socks]);

  // Счётчик спрашиваем только тогда, когда его есть кому показать: без режима
  // разработчика весь блок не рисуется, и опрос ядра был бы работой в стол.
  useEffect(() => {
    if (!devMode) return;
    let alive = true;
    void (async () => {
      const s = await getOpenFluxTunnelStats();
      if (alive) setStats(s);
    })();
    return () => {
      alive = false;
    };
  }, [devMode]);

  // Опрашиваем, только пока счёт идёт: до включения там нули, и обновлять их
  // раз в две секунды — просто будить процессор.
  useEffect(() => {
    if (!devMode || !stats?.counting) return;
    const id = setInterval(() => {
      void (async () => {
        const s = await getOpenFluxTunnelStats();
        if (s) setStats(s);
      })();
    }, STATS_POLL_MS);
    return () => clearInterval(id);
  }, [devMode, stats?.counting]);

  // Экран читает состояние один раз, при открытии, а туннель за его спиной
  // переподнимается сам при смене сети — и порт у ядра каждый раз новый. Без
  // этой подписки открытый экран показывал бы номер, которого уже нет, и
  // «Работает» в ту самую секунду, когда ядро как раз не поднялось.
  useEffect(
    () =>
      addOpenFluxReviveListener(({ status: s, socks: addr, transport }) => {
        // Ядро поднялось, а соединения приложения переоткрыть не удалось —
        // значит трафик никуда не идёт, и «Работает» здесь было бы враньём.
        setStatus(transport === 'failed' ? 'failed' : s);
        setSocks(addr);
      }),
    [],
  );

  /** Записать решение пользователя в override и вернуть свежий конфиг. */
  const persist = useCallback(async (on: boolean): Promise<AppConfig> => {
    const base = getConfigSync().openflux;
    return saveConfigOverride({
      openflux: { ...base, enabled: on },
    } as Partial<AppConfig>);
  }, []);

  /**
   * Переподнять интернет-транспорт после переключения туннеля.
   *
   * Сама процедура переехала в core (`restartInternetTransport`): ровно то же
   * самое понадобилось мосту внешнего агента, который переключает туннель без
   * участия этого экрана. Почему без перезапуска «нажал, и ничего не
   * изменилось» — см. шапку того модуля.
   */
  const restartTransport = useCallback(
    async (cfg: AppConfig): Promise<void> => restartInternetTransport(cfg),
    [],
  );

  const onToggle = useCallback(
    async (on: boolean) => {
      // Переключатель двигаем сразу: канал поднимается секундами, и застывший
      // в прежнем положении рычажок в этот момент читается как «не нажалось».
      setEnabled(on);
      setStatusUnknown(false);
      setBusy(true);
      try {
        const cfg = await persist(on);
        if (!on) {
          // v4.32.1014: «Выключен» рисовали, не спросив, выключилось ли.
          // Отказ ядра на остановке уходил в лог, а человек видел серую
          // надпись и уходил в сеть в уверенности, что идёт напрямую.
          const stopped = await stopOpenFlux();
          if (!stopped) {
            setStatus('on');
            setSocks(await getOpenFluxSocksAddr());
            await restartTransport(cfg);
            showError('Туннель выключен в настройках, но ядро не погасло: трафик пока идёт через него. Помогает перезапуск приложения');
            return;
          }
          setStatus('off');
          setSocks(null);
          await restartTransport(cfg);
          return;
        }
        setStatus('starting');
        const s = await retryOpenFlux(cfg, { renew: false });
        setStatus(s);
        if (s === 'on') {
          setSocks(await getOpenFluxSocksAddr());
          await restartTransport(cfg);
          showSuccess('Обходной канал поднят');
        } else if (s === 'failed') {
          showError('Не удалось поднять канал. Проверьте подключение к сети');
        }
      } catch (e) {
        // v4.32.729: рычажок возвращаем на место. Решение пишется первым, и
        // запись теперь вправе отказаться (прежние переопределения не
        // прочитались) — тогда в конфиге осталось прежнее значение, и
        // показывать новое значило бы врать о том, что настроено.
        setEnabled(!on);
        setStatus('failed');
        showError(userErrorText(e, 'Не удалось переключить туннель'));
      } finally {
        setBusy(false);
      }
    },
    [persist, restartTransport],
  );

  const applyProfile = useCallback(async (official: boolean) => {
    const value = profile.trim();
    if (official && (!value || value.length > 256 * 1024 || !(value.startsWith('openflux://') || value.startsWith('{')))) {
      showError('Вставьте ссылку openflux:// или JSON-профиль выходной ноды');
      return;
    }
    setBusy(true);
    try {
      const previous = await loadConfig();
      const base = previous.openflux;
      const candidate = { ...previous, openflux: official
        ? { ...withOpenFluxProfile(base!, profileSlot, value), transport: 'official' as const }
        : { ...base!, transport: 'yandex' as const } };
      const next = await applyOpenFluxProfile(previous, candidate, async (accepted) =>
        saveConfigOverride({ openflux: accepted.openflux } as Partial<AppConfig>));
      const cfg = await loadConfig();
      setStoredProfiles(reserveProfiles(cfg.openflux));
      setProfileMode(official);
      setStatus(next);
      setSocks(await getOpenFluxSocksAddr());
      await restartTransport(cfg);
      showSuccess('Канал проверен по HTTPS и сохранён. Проверьте отправку и получение сообщения');
    } catch (e) {
      showError(userErrorText(e, 'Не удалось сохранить профиль'));
    } finally { setBusy(false); }
  }, [profile, profileSlot, restartTransport]);

  const retryBtn = useAsyncButton(async () => {
    const cfg = await loadConfig();
    setStatus('starting');
    setStatusUnknown(false);
    const s = await retryOpenFlux(cfg, { renew: true });
    setStatus(s);
    if (s === 'on') {
      setSocks(await getOpenFluxSocksAddr());
      await restartTransport(cfg);
      showSuccess('Обходной канал поднят');
    } else {
      showError('Снова не вышло. Проверьте подключение к сети');
    }
  });

  /**
   * Включить подсчёт соединений. Отдельной кнопкой, а не само собой, по двум
   * причинам: в ядре это отладочный режим без выключателя (до перезапуска
   * приложения), и он печатает в журнал адрес каждого соединения — включать
   * такое за спиной пользователя нельзя.
   */
  const countBtn = useAsyncButton(async () => {
    // v4.32.1081: отказов три, и про сборку — только один. Прежде на все
    // отвечали «в этой версии счётчика нет», и человек переставал пробовать
    // там, где помогло бы второе нажатие.
    const start = await enableOpenFluxTunnelStats();
    if (start !== 'on') {
      showError(tunnelStatsRefusalText(start));
      return;
    }
    const first = await getOpenFluxTunnelStats();
    if (!first) {
      // Включили, а отсчёта нет: строка статистики не появится, и без слов
      // нажатие выглядело бы пустым.
      showError(tunnelStatsRefusalText('silent'));
      return;
    }
    setStats(first);
  });

  const styles = useThemedStyles((c) => ({
    sectionTitle: {
      color: c.textSecondary,
      fontSize: font.sm,
      fontWeight: '600' as const,
      marginTop: 16,
      marginBottom: 8,
    },
    hint: { color: c.textMuted, fontSize: font.xs, marginBottom: 8, lineHeight: 16 },
    card: {
      backgroundColor: c.surface,
      borderRadius: radius.lg,
      borderWidth: 1,
      borderColor: c.border,
      padding: 12,
    },
    switchRow: {
      flexDirection: 'row' as const,
      alignItems: 'center' as const,
      justifyContent: 'space-between' as const,
      gap: 12,
    },
    switchLabel: { color: c.text, fontSize: font.md, fontWeight: '600' as const, flexShrink: 1 },
    statusRow: {
      flexDirection: 'row' as const,
      alignItems: 'center' as const,
      gap: 8,
      marginTop: 10,
    },
    statusDot: { width: 10, height: 10, borderRadius: radius.full },
    statusText: { fontSize: font.sm, fontWeight: '600' as const },
    socks: { color: c.textMuted, fontSize: font.xs, marginTop: 6 },
    retryBtn: {
      marginTop: 12,
      backgroundColor: c.surfaceHigh,
      borderRadius: radius.md,
      paddingVertical: 10,
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      justifyContent: 'center' as const,
      gap: 6,
    },
    retryText: { color: c.text, fontSize: font.sm, fontWeight: '700' as const },
    proof: {
      marginTop: 12,
      paddingTop: 10,
      borderTopWidth: 1,
      borderTopColor: c.border,
    },
    proofTitle: {
      color: c.textSecondary,
      fontSize: font.xs,
      fontWeight: '700' as const,
      marginBottom: 6,
    },
    proofLine: { color: c.text, fontSize: font.sm, marginTop: 2 },
    proofNote: { color: c.textMuted, fontSize: font.xs, marginTop: 6, lineHeight: 16 },
    dotOn: { backgroundColor: c.success },
    dotWarn: { backgroundColor: c.warning },
    dotErr: { backgroundColor: c.error },
    dotOff: { backgroundColor: c.textMuted },
    onColor: { color: c.success },
    warnColor: { color: c.warning },
    errColor: { color: c.error },
    offColor: { color: c.textMuted },
    accent: { color: c.accent },
  }));

  // v4.32.1058: непрочитанное состояние — не «Выключен». Лампочка не серая:
  // серая читается как «всё погашено, беспокоиться не о чем».
  const statusText = statusUnknown ? 'Состояние не удалось прочитать' : STATUS_LABEL[status];
  const tone = statusUnknown
    ? { text: styles.warnColor, dot: styles.dotWarn }
    : status === 'on'
    ? { text: styles.onColor, dot: styles.dotOn }
    : status === 'starting'
      ? { text: styles.warnColor, dot: styles.dotWarn }
      : status === 'failed'
        ? { text: styles.errColor, dot: styles.dotErr }
        : { text: styles.offColor, dot: styles.dotOff };

  // Повтор предлагаем только там, где он может помочь. При «нет ссылки» и
  // «недоступно на устройстве» кнопка была бы обманом: сколько ни нажимай,
  // результат один и тот же.
  const canRetry = enabled && status === 'failed';

  return (
    <View>
      <Text style={styles.sectionTitle}>OPENFLUX</Text>
      <Text style={styles.hint}>
        Когда оператор пускает только разрешённые сайты, приложение не достучится до сервера
        доставки напрямую. OpenFlux использует альтернативный путь связи, доступность которого
        зависит от сети. В обычной сети туннель можно выключить: без него быстрее.
        При первом включении может открыться окно входа.
        Это экспериментальная функция AirChat, а не VPN для всего устройства.
        После включения проверьте отправку и получение сообщения: запуск туннеля сам по себе
        не подтверждает, что связь работает.
      </Text>
      <View style={styles.card}>
        <Text style={styles.proofLine}>{profileMode ? 'Профиль OpenFlux' : 'Текущий канал Яндекса'}</Text>
        <Pressable accessibilityRole="button" disabled={busy} onPress={() => setShowProfile(!showProfile)} style={styles.retryBtn}>
          <Text style={styles.retryText}>{showProfile ? 'Скрыть настройку канала' : 'Настроить другой канал'}</Text>
        </Pressable>
        {showProfile && <View style={styles.proof}>
          {OPENFLUX_PROFILE_SLOTS.map((slot) => (
            <Pressable key={slot.id} accessibilityRole="button" accessibilityState={{ selected: profileSlot === slot.id }}
              disabled={busy} style={styles.retryBtn} onPress={() => { setProfileSlot(slot.id); setProfile(storedProfiles[slot.id] ?? ''); }}>
              <Text style={styles.retryText}>{slot.label}{profileSlot === slot.id ? ' · выбран' : ''}</Text>
            </Pressable>
          ))}
          <Text style={styles.proofNote}>Резервы сохраняются отдельно. Пустой профиль не переключает канал; название не подтверждает его доступность.</Text>
          <Text style={styles.proofNote}>Яндекс.Документы, Volga, Доски, Mail.ru и Direct — по профилю совместимой ноды. MAX требует отдельного шлюза. Телемост, Cups и Avito пока не подтверждены. Приоритеты задаёт профиль.</Text>
          <TextInput value={profile} onChangeText={setProfile} secureTextEntry autoCapitalize="none" autoCorrect={false}
            editable={!busy} accessibilityLabel="Профиль ноды OpenFlux" placeholder="openflux:// или JSON-профиль" style={[styles.proofLine, { minHeight: 44 }]} />
          <Pressable accessibilityRole="button" disabled={busy} style={styles.retryBtn} onPress={() => { void applyProfile(true); }}>
            <Text style={styles.retryText}>Применить профиль</Text>
          </Pressable>
          <Pressable accessibilityRole="button" disabled={busy} style={styles.retryBtn} onPress={() => { void applyProfile(false); }}>
            <Text style={styles.retryText}>Использовать текущий Яндекс</Text>
          </Pressable>
        </View>}
        <View style={styles.switchRow}>
          <Text style={styles.switchLabel}>Вести трафик в обход ограничений</Text>
          <AppSwitch
            accessibilityLabel="Вести трафик в обход ограничений"
            value={enabled}
            onValueChange={(v) => {
              void onToggle(v);
            }}
            disabled={busy}
            testID="openflux_switch"
          />
        </View>

        <View style={styles.statusRow}>
          <View style={[styles.statusDot, tone.dot]} />
          <Text style={[styles.statusText, tone.text]}>{statusText}</Text>
          {busy ? <ActivityIndicator size="small" color={styles.accent.color} /> : null}
        </View>

        {/*
          Номер порта нужен тому, кто пойдёт проверять туннель руками, — и
          только ему. Обычному человеку это набор символов, с которым он ничего
          сделать не может, поэтому строка ушла за режим разработчика, к
          остальной диагностике.
        */}
        {devMode && socks && status === 'on' ? (
          <Text style={styles.socks}>Локальный SOCKS5: {socks}</Text>
        ) : null}

        {/*
          Строка не для инженеров, поэтому и стоит здесь, а не в блоке ниже за
          режимом разработчика. Туннель поднят, но перехват HTTP нацелен в порт,
          который к моменту старта успели занять, — и запросы приложения тихо
          идут напрямую. Человек включал туннель ровно затем, чтобы этого не
          было; молчать об этом и показывать «Включён» — врать.

          v4.32.953: и сказано это теперь без слов «перехват» и «порт». Причина
          человеку ничего не даёт: переставить перехват нельзя, RN спрашивает
          конфигурацию сессии один раз за жизнь процесса (openFluxController,
          noteHttpLayer). Даёт следствие — трафик идёт напрямую — и действие:
          перезапустить приложение.
        */}
        {status === 'on' && httpLayer === false ? (
          <Text style={[styles.socks, styles.errColor]}>
            Туннель включён, но запросы приложения идут мимо него — напрямую. Так вышло при
            запуске, и само это не исправится: перезапустите приложение.
          </Text>
        ) : null}

        {canRetry ? (
          <Pressable style={styles.retryBtn} onPress={retryBtn.onPress} disabled={retryBtn.loading} accessibilityState={{ disabled: retryBtn.loading, busy: retryBtn.loading }}>
            {retryBtn.loading ? (
              <ActivityIndicator color={styles.accent.color} />
            ) : (
              <>
                <Ionicons name="refresh" size={16} color={styles.accent.color} />
                <Text style={styles.retryText}>Повторить</Text>
              </>
            )}
          </Pressable>
        ) : null}

        {/*
          Блок существует только там, где есть чем считать (сейчас — iOS).
          Ничего не рисовать честнее, чем рисовать галочку «работает» по факту
          «ядро поднялось»: на iOS перехват идёт двумя отдельными слоями, и
          какой из них накрыл конкретное соединение, из JS не видно. Числа
          ниже приходят из самого ядра — оно считает соединения, которые
          приняло на свой SOCKS5.
        */}
        {devMode && stats ? (
          <View style={styles.proof}>
            <Text style={styles.proofTitle}>ИДЁТ ЛИ ТРАФИК ЧЕРЕЗ ТУННЕЛЬ</Text>
            {stats.counting ? (
              <>
                <Text style={styles.proofLine}>Соединений через туннель: {stats.connections}</Text>
                {stats.failures > 0 ? (
                  <Text style={[styles.proofLine, styles.errColor]}>
                    Из них не дошло до адресата: {stats.failures}
                  </Text>
                ) : null}
                {/* v4.32.929: время здесь считал свой formatTime — третья в доме
                    копия «часы:минуты:секунды» и единственная без проверки метки.
                    Нулевой lastAt она рисовала как «03:00:00»: час не тот, но
                    выглядит как настоящий ответ. clockTimeSec на такое молчит. */}
                {stats.lastTarget && stats.lastAt ? (
                  <Text style={styles.proofLine}>
                    Последнее: {stats.lastTarget}, в {clockTimeSec(stats.lastAt)}
                  </Text>
                ) : null}
                <Text style={styles.proofLine}>
                  Перехват: системный {stats.systemProxy ? 'включён' : 'выключен'}, запросы
                  приложения {stats.httpProxy ? 'направлены в туннель' : 'идут напрямую'}
                </Text>
                <Text style={styles.proofNote}>
                  {stats.connections === 0
                    ? 'Ни одного соединения. Если приложение сейчас работает, значит, трафик идёт мимо туннеля. Откройте чат или отправьте сообщение и посмотрите, изменится ли число.'
                    : 'Число растёт только от соединений, которые действительно приняло ядро. Если оно стоит на месте, пока приходят сообщения, — веб-сокет идёт мимо туннеля.'}
                </Text>
              </>
            ) : (
              <>
                <Text style={styles.proofNote}>
                  «Включён» не означает, что трафик пошёл через туннель. Счётчик показывает,
                  сколько соединений приняло ядро, — другого подтверждения нет. Работает до
                  перезапуска приложения и пишет в журнал адреса соединений, поэтому включается
                  вручную.
                </Text>
                <Pressable
                  style={styles.retryBtn}
                  onPress={countBtn.onPress}
                  disabled={countBtn.loading}
                  accessibilityState={{ disabled: countBtn.loading, busy: countBtn.loading }}
                  testID="openflux_count"
                >
                  {countBtn.loading ? (
                    <ActivityIndicator color={styles.accent.color} />
                  ) : (
                    <>
                      <Ionicons name="stats-chart" size={16} color={styles.accent.color} />
                      <Text style={styles.retryText}>Считать соединения</Text>
                    </>
                  )}
                </Pressable>
              </>
            )}
          </View>
        ) : null}
      </View>
    </View>
  );
}
