/**
 * ProfileLinksRow — привязанные учётные записи в карточке профиля
 * (v4.32.575).
 *
 * До этой версии GitHub и X были видны только их владельцу: привязка
 * доказывалась и записывалась на одном устройстве, а собеседник не видел ни
 * имени, ни того, что оно подтверждено. Теперь имя и адрес публикации едут
 * конвертом профиля (core/identity/profileLinks), и здесь они показываются
 * так, как есть на самом деле:
 *
 *  - у СВОЕЙ карточки подтверждение уже сделано — это оно и записано рядом;
 *  - у ЧУЖОЙ галочка появляется только после того, как её проверило это
 *    устройство. До проверки имя показывается заявленным, даже если адрес
 *    публикации приехал: конверт сообщает, где смотреть, а не что там лежит.
 *
 * Проверка — по нажатию, отдельным пунктом, и это не лишний шаг ради строгости.
 * Проверить значит сходить на github.com или x.com с IP человека, открывшего
 * карточку. Делать это самому при каждом тапе по имени в чате — значит
 * рассказывать двум чужим площадкам, кого он смотрит и когда.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';
import { FontAwesome6, Ionicons } from '@expo/vector-icons';

import { AppPressable } from '../../AppPressable';
import { useColors } from '../../../ThemeContext';
import { font, glass, radius, spacing, withAlpha } from '../../../theme';
import { openExternal } from '../../../utils/openExternal';
import { showError, showSuccess } from '../../userFeedback';
import { PLATFORM_LABEL, profileUrl, proofFailureText } from '../../../../core/identity/linkProof';
import type { ProfileLink } from '../../../../core/identity/profileLinks';
import { peerLinkVerifiedAtTry, verifyPeerLink } from '../../../../core/identity/peerLinkVerify';
import { rawErrorText } from '../../userErrorText';
import { log } from '../../../../core/logger';
import { dayMonthShortYear } from '../../../../core/time/ruDateTime';

export function ProfileLinksRow({
  links,
  peerPubB64,
  isSelf,
  username,
}: {
  links: ProfileLink[];
  peerPubB64: string;
  isSelf: boolean;
  username?: string | null;
}): React.ReactElement | null {
  const colors = useColors();
  /**
   * Когда эта привязка проверена ЭТИМ устройством. `null` — ещё нет,
   * `'unread'` — запись не открылась (v4.32.1041).
   *
   * Третий ответ нужен не ради галочки, а ради кнопки: «Проверить привязку»
   * показывается непроверенным, а нажатие уходит на площадку с IP человека.
   * Пока отказ базы был неотличим от «не проверяли», занятый SQLite
   * предлагал сходить в GitHub или X и уверял, что человек этого ещё не
   * делал.
   */
  const [checked, setChecked] = useState<Record<string, number | null | 'unread'>>({});
  const [sources, setSources] = useState<Record<string, 'airchat' | undefined>>({});
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setChecked({});
    setSources({});
    const load = async (): Promise<void> => {
      const out: Record<string, number | null | 'unread'> = {};
      const expiries: number[] = [];
      const verifiedSources: Record<string, 'airchat' | undefined> = {};
      for (const link of links) {
        if (isSelf && link.u && !link.a) { out[link.p] = Date.now(); continue; }
        const read = await peerLinkVerifiedAtTry(peerPubB64, link, username);
        out[link.p] = read === null ? 'unread' : read.at;
        if (typeof read?.at === 'number') verifiedSources[link.p] = read.source;
        if (read?.expiresAt && read.expiresAt > Date.now()) expiries.push(read.expiresAt);
      }
      if (cancelled) return;
      setChecked(out);
      setSources(verifiedSources);
      if (expiries.length) timer = setTimeout(() => {
        setChecked({});
        void load().catch((e: unknown) => { log.warn('peer_link_state_failed', { err: rawErrorText(e) }); });
      }, Math.max(1, Math.min(...expiries) - Date.now()));
    };
    void load().catch((e: unknown) => { log.warn('peer_link_state_failed', { err: rawErrorText(e) }); });
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [links, peerPubB64, isSelf, username]);

  const runCheck = useCallback(
    async (link: ProfileLink) => {
      setBusy(link.p);
      try {
        const res = await verifyPeerLink(peerPubB64, link, username);
        if (res.ok) {
          setChecked((prev) => ({ ...prev, [link.p]: res.verifiedAt }));
          setSources((prev) => ({ ...prev, [link.p]: res.source }));
          showSuccess(res.source === 'airchat' ? 'Подтверждено администрацией AirChat' : `${PLATFORM_LABEL[link.p]} подтверждён: публикация принадлежит @${link.h}`);
        } else {
          showError(proofFailureText(res.reason, link.p));
        }
      } catch (e) {
        showError(proofFailureText('network', link.p));
        log.warn('peer_link_check_error', { err: rawErrorText(e) });
      } finally {
        setBusy(null);
      }
    },
    [peerPubB64, username]
  );

  const onPress = useCallback(
    (link: ProfileLink) => {
      const label = PLATFORM_LABEL[link.p];
      const url = profileUrl(link.p, link.h);
      const state = checked[link.p] ?? null;
      const unread = state === 'unread';
      const at = typeof state === 'number' ? state : null;
      const verified = isSelf ? (!!link.u && !link.a) || at !== null : at !== null;
      const buttons: { text: string; style?: 'cancel'; onPress?: () => void }[] = [];
      if (url) {
        buttons.push({ text: `Открыть ${label}`, onPress: () => openExternal(url, 'profile_link') });
      }
      if (link.u) {
        buttons.push({
          text: 'Открыть публикацию',
          onPress: () => openExternal(link.u ?? '', 'profile_link_proof'),
        });
      }
      if (!isSelf && link.u && !verified) {
        buttons.push({ text: 'Проверить привязку', onPress: () => void runCheck(link) });
      }
      buttons.push({ text: 'Отмена', style: 'cancel' });
      Alert.alert(
        `${label}: @${link.h}`,
        verified
          ? sources[link.p] === 'airchat'
            ? 'Подтверждено администрацией AirChat. Это административное подтверждение ссылки, а не проверка со стороны X или GitHub.'
            : isSelf
            ? 'Подтверждено вашей публикацией.'
            : `Вы проверили это ${dayMonthShortYear(at ?? 0)}: публикация по указанному адресу принадлежит @${link.h}, и подписана она ключом этого аккаунта.`
          : unread
            ? // v4.32.1041: «вы не проверяли» — утверждение, а мы не знаем.
              'Проверяли ли вы эту привязку, выяснить не удалось: запись на этом устройстве не открылась. Проверить можно и сейчас — но запрос уйдёт на площадку с вашего устройства, и она увидит, что вы смотрите этот профиль. Если это лишнее, откройте карточку ещё раз.'
            : link.u
              ? 'Имя заявлено, и указан адрес публикации с доказательством. Пока вы её не проверили, это остаётся словами: проверка сходит по адресу с вашего устройства.'
              : 'Имя указано владельцем аккаунта и ничем не подтверждено.',
        buttons
      );
    },
    [checked, sources, isSelf, runCheck]
  );

  if (links.length === 0) return null;

  return (
    <View style={styles.row}>
      {links.map((l) => {
        const state = checked[l.p] ?? null;
        const unread = state === 'unread';
        const at = typeof state === 'number' ? state : null;
        const verified = isSelf ? (!!l.u && !l.a) || at !== null : at !== null;
        return (
          <AppPressable
            key={l.p}
            style={[
              styles.chip,
              {
                backgroundColor: withAlpha(colors.text, 0.06),
                borderColor: withAlpha(verified ? colors.success : colors.text, glass.rim),
              },
            ]}
            onPress={() => onPress(l)}
            disabled={busy === l.p}
            accessibilityRole="button"
            accessibilityLabel={`${PLATFORM_LABEL[l.p]}: @${l.h}, ${
              verified ? 'подтверждено' : unread ? 'состояние проверки неизвестно' : 'без подтверждения'
            }`}
          >
            {l.p === 'x' ? <FontAwesome6 name="x-twitter" size={14} color={colors.text} /> : <Ionicons name="logo-github" size={14} color={colors.textSecondary} />}
            <Text style={[styles.handle, { color: colors.text }]} numberOfLines={1}>
              @{l.h}
            </Text>
            {verified ? (
              <><Ionicons name="checkmark-circle" size={14} color={colors.success} />{sources[l.p] === 'airchat' ? <Text style={[styles.state, { color: colors.textSecondary }]}>AirChat</Text> : null}</>
            ) : (
              <Text style={[styles.state, { color: colors.textSecondary }]} numberOfLines={1}>
                {busy === l.p
                  ? 'проверка…'
                  : unread
                    ? 'неизвестно'
                    : l.u && !isSelf
                      ? 'проверить'
                      : 'заявлено'}
              </Text>
            )}
          </AppPressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: spacing.sm },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: '100%',
  },
  handle: { fontSize: font.xs, flexShrink: 1 },
  state: { fontSize: font.xs },
});
