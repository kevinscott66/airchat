import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useAsyncButton } from '../../core/hooks/useAsyncButton';
import {
  View,
  Text,
  FlatList,
  RefreshControl,
  TextInput,
  Alert,
  Share,
  KeyboardAvoidingView,
  Platform,
  type StyleProp,
  type ViewStyle,
  type TextStyle,
  type ImageStyle,
  type ViewToken,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { AppPressable } from '../components/AppPressable';
import { AppModal as Modal } from '../components/AppModal';
import { Ionicons } from '@expo/vector-icons';
import {
  addContact,
  deleteContact,
  listContactsRead,
  listContactsReadDetailed,
  parseContactId,
  renameContact,
  subscribeContactsChanged,
  type Contact,
} from '../../core/social/contacts';
import { publicKeyToDidKey, didFromPubB64 } from '../../core/identity/did';
import { getMessagingService } from '../../core/social/messaging';
import { requestPeerProfile } from '../../core/social/profileSync';
import { profileManager } from '../../core/identity/profileManager';
import { BLOCK_CONFIRM_BODY, BLOCK_CONFIRM_TITLE, BLOCK_NOT_SAVED_OFF, BLOCK_NOT_SAVED_ON, rateLimiter } from '../../core/security/rateLimiter';
import { SafeScreen } from '../components/SafeScreen';
import { showError, showSuccess } from '../components/userFeedback';
import { useThemedStyles, useColors } from '../ThemeContext';
import { badgeTint, contrastingInk, font, mediaScrim, mono, radius, scrim } from '../theme';
import { log } from '../../core/logger';
import { shouldApplyRows } from '../../core/storage/readResult';
import { UNREADABLE_CONTACTS_TEXT } from '../../core/storage/unreadableText';
import { ruPlural } from '../../core/text/ruPlural';
import { shortIdentity } from '../identity/shortId';
import { rawErrorText, userErrorText } from '../components/userErrorText';
import { COPY_ID_ACTION, COPY_LINK_ACTION, COPIED_ID, COPY_FAILED } from '../clipboardText';
import { runGuardedOp } from '../components/runGuardedOp';
import { CONTACT_ID_UNPARSED_TEXT, CONTACT_KEY_BROKEN_TEXT, NOT_READY_TEXT } from '../commonText';
import { blockActionLabel, BLOCKED_LIST_UNKNOWN_NOTE, BLOCKED_UNKNOWN_HEAD } from '../utils/blockActionLabel';

type Props = {
  onOpenChatWithPeer: (peerPublicKey: string) => void;
  pair?: import('../../core/crypto/keyManager').KeyPairBytes;
  /** DID текущего пользователя — для кнопки «поделиться моим ID». */
  myDid?: string;
};

const shortenDid = (did: string): string => shortIdentity(did);

type ContactRowProps = {
  item: Contact;
  isBlocked: boolean;
  styles: Record<string, StyleProp<ViewStyle & TextStyle & ImageStyle>>;
  colors: ReturnType<typeof useColors>;
  onPress: (peerPublicKey: string) => void;
  onMenu: (item: Contact) => void;
};

function ContactRowImpl({ item, isBlocked, styles, colors, onPress, onMenu }: ContactRowProps): React.ReactElement {
  const handlePress = useCallback(() => onPress(item.peerPublicKey), [onPress, item.peerPublicKey]);
  const handleMenu = useCallback(() => onMenu(item), [onMenu, item]);
  return (
    <AppPressable
      style={styles.row}
      onPress={handlePress}
      onLongPress={handleMenu}
      delayLongPress={400}
      testID={`contact_${item.peerPublicKey.slice(0, 8)}`}
    >
      <Ionicons
        name={isBlocked ? 'ban' : 'person-circle'}
        size={44}
        color={isBlocked ? colors.error : colors.accent}
      />
      <View style={styles.rowBody}>
        <Text
          style={[styles.name, isBlocked ? { color: colors.textMuted, textDecorationLine: 'line-through' as const } : null]}
          numberOfLines={1}
        >
          {item.displayName || 'Имя пока не получено'}
        </Text>
        <Text style={styles.sub} numberOfLines={1}>
          {isBlocked
            ? '🚫 Заблокирован'
            : shortenDid(didFromPubB64(item.peerPublicKey) ?? '')}
        </Text>
      </View>
      <Ionicons
        name={isBlocked ? 'chatbubble-ellipses-outline' : 'chatbubble-outline'}
        size={22}
        color={isBlocked ? colors.textMuted : colors.accent}
      />
      {/*
        v4.32.985: «Удалить», «Переименовать» и «Заблокировать» открывались
        только долгим нажатием на строку. Нарисовано это нигде не было, и
        единственный видимый на строке значок — чат — говорил ровно обратное:
        что строка умеет одно. Удалить контакт было неоткуда.
      */}
      <AppPressable
        style={styles.rowMore}
        onPress={handleMenu}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={`Действия с контактом ${item.displayName || 'Контакт'}`}
        testID={`contact_menu_${item.peerPublicKey.slice(0, 8)}`}
      >
        <Ionicons name="ellipsis-horizontal" size={20} color={colors.textMuted} />
      </AppPressable>
    </AppPressable>
  );
}
const ContactRow = memo(ContactRowImpl);

function ContactsScreenImpl({ onOpenChatWithPeer, pair, myDid }: Props): React.ReactElement {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [refreshing, setRefreshing] = useState(false);

  // v4.32.31: Add-contact modal state
  const [addVisible, setAddVisible] = useState(false);
  const [addIdInput, setAddIdInput] = useState('');
  const [addNameInput, setAddNameInput] = useState('');
  const [addBusy, setAddBusy] = useState(false);

  // v4.32.43: QR-scanner state — отдельный Modal поверх AddContactModal
  const [scannerVisible, setScannerVisible] = useState(false);
  const [scannerError, setScannerError] = useState<string | null>(null);
  const scanHandledRef = React.useRef(false);
  // v4.32.622: на iOS launchScanner отдаёт обещание сразу после показа
  // контроллера, а не после скана, — снять подписку по её завершении нельзя,
  // иначе сканер перестанет отдавать результат. Держим её здесь: следующий
  // запуск снимает предыдущую, размонтирование — последнюю. Иначе каждый
  // закрытый вручную сканер оставлял за собой живого слушателя.
  const scanSubRef = React.useRef<{ remove: () => void } | null>(null);
  const dropScanSub = React.useCallback(() => {
    try { scanSubRef.current?.remove(); } catch { /* noop */ }
    scanSubRef.current = null;
  }, []);
  useEffect(() => dropScanSub, [dropScanSub]);
  const [camPermission, requestCamPermission] = useCameraPermissions();

  // Rename modal state
  const [renameTarget, setRenameTarget] = useState<Contact | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const colors = useColors();
  const styles = useThemedStyles((c) => ({
    container: { flex: 1, backgroundColor: c.background, paddingHorizontal: 16 },
    headerRow: {
      flexDirection: 'row' as const,
      alignItems: 'center' as const,
      justifyContent: 'space-between' as const,
      paddingVertical: 12,
    },
    title: { color: c.text, fontSize: 22, fontWeight: '700' as const },
    headerActions: { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 6 },
    iconBtn: {
      width: 38,
      height: 38,
      borderRadius: radius.md,
      alignItems: 'center' as const,
      justifyContent: 'center' as const,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.border,
    },
    iconBtnPrimary: {
      width: 38,
      height: 38,
      borderRadius: radius.md,
      alignItems: 'center' as const,
      justifyContent: 'center' as const,
      backgroundColor: c.primary,
    },
    row: {
      flexDirection: 'row' as const,
      alignItems: 'center' as const,
      backgroundColor: c.surface,
      borderRadius: radius.md,
      padding: 12,
      marginBottom: 8,
      borderWidth: 1,
      borderColor: c.border,
    },
    rowBody: { flex: 1, marginLeft: 10 },
    rowMore: { paddingLeft: 12, paddingVertical: 4 },
    name: { color: c.text, fontSize: 16, fontWeight: '600' as const },
    sub: { color: c.textMuted, fontSize: 12, marginTop: 2 },
    blockNote: { fontSize: font.xs, marginHorizontal: 16, marginBottom: 8, lineHeight: 17 },
    empty: { alignItems: 'center' as const, paddingVertical: 40, paddingHorizontal: 16 },
    emptyTitle: { color: c.text, fontSize: 18, fontWeight: '600' as const, marginTop: 12 },
    emptyText: { color: c.textSecondary, textAlign: 'center' as const, marginTop: 8, lineHeight: 20 },
    emptyBtn: {
      marginTop: 18,
      paddingHorizontal: 22,
      paddingVertical: 12,
      borderRadius: radius.xl,
      backgroundColor: c.primary,
      flexDirection: 'row' as const,
      alignItems: 'center' as const,
      gap: 8,
    },
    emptyBtnText: { color: contrastingInk(c.primary), fontSize: 15, fontWeight: '600' as const },

    // Add-contact modal
    modalRoot: { flex: 1, backgroundColor: c.background },
    modalHeader: {
      flexDirection: 'row' as const,
      alignItems: 'center' as const,
      justifyContent: 'space-between' as const,
      paddingHorizontal: 16,
      paddingVertical: 14,
      borderBottomWidth: 1,
      borderBottomColor: c.border,
    },
    modalCancel: { minWidth: 70 },
    modalDone: { minWidth: 70, alignItems: 'flex-end' as const },
    modalTitle: { color: c.text, fontSize: 17, fontWeight: '600' as const },
    modalBody: { padding: 20 },
    label: { color: c.textSecondary, fontSize: 13, marginTop: 14, marginBottom: 6 },
    input: {
      color: c.text,
      backgroundColor: c.surfaceHigh,
      borderColor: c.border,
      borderWidth: 1,
      borderRadius: radius.md,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 15,
    },
    helperRow: {
      flexDirection: 'row' as const,
      alignItems: 'center' as const,
      flexWrap: 'wrap' as const,
      gap: 8,
      marginTop: 8,
    },
    pasteBtn: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: radius.lg,
      backgroundColor: c.surface,
      borderWidth: 1,
      borderColor: c.border,
      flexDirection: 'row' as const,
      alignItems: 'center' as const,
      gap: 6,
    },
    pasteBtnText: { color: c.accent, fontSize: 13, fontWeight: '600' as const },
    hint: { color: c.textMuted, fontSize: 12, marginTop: 8, lineHeight: 17 },
    preview: {
      marginTop: 16,
      padding: 12,
      borderRadius: radius.md,
      backgroundColor: c.surfaceHigh,
      borderWidth: 1,
      borderColor: c.accent,
    },
    previewLabel: { color: c.textSecondary, fontSize: font.xs, fontWeight: '600' as const, textTransform: 'uppercase' as const, letterSpacing: 0.5 },
    previewVal: { color: c.text, fontSize: 13, marginTop: 4, fontFamily: mono },
    // v4.32.409: подложка ошибки подмешивалась на месте, а надпись бралась
    // из палитры — красное по красному, и посчитать это было нельзя.
    errorBox: {
      marginTop: 16,
      padding: 10,
      borderRadius: radius.md,
      backgroundColor: badgeTint(c, 'error', c.background).fill,
      borderWidth: 1,
      borderColor: c.error,
    },
    errorText: { color: badgeTint(c, 'error', c.background).ink, fontSize: 13 },
    // v4.32.43: QR-scanner modal styles
    scannerHeader: {
      flexDirection: 'row' as const,
      alignItems: 'center' as const,
      justifyContent: 'space-between' as const,
      paddingHorizontal: 16,
      paddingVertical: 12,
      backgroundColor: mediaScrim.fill,
    },
    scannerClose: {
      width: 40,
      height: 40,
      alignItems: 'center' as const,
      justifyContent: 'center' as const,
    },
    scannerTitle: { color: mediaScrim.ink, fontSize: 17, fontWeight: '600' as const },
    scannerBody: { flex: 1, backgroundColor: mediaScrim.fill, position: 'relative' as const },
    scannerPermMsg: {
      flex: 1,
      alignItems: 'center' as const,
      justifyContent: 'center' as const,
      padding: 24,
    },
    scannerPermText: { color: mediaScrim.ink, fontSize: 15, marginTop: 12, textAlign: 'center' as const },
    scannerOverlay: {
      position: 'absolute' as const,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      alignItems: 'center' as const,
      justifyContent: 'center' as const,
    },
    scannerFrame: {
      width: 240,
      height: 240,
      borderWidth: 2,
      borderColor: mediaScrim.ink,
      borderRadius: radius.xl,
    },
    scannerHint: {
      color: mediaScrim.inkMuted,
      fontSize: 13,
      marginTop: 24,
      textAlign: 'center' as const,
      paddingHorizontal: 32,
    },
    scannerError: {
      color: mediaScrim.error,
      fontSize: 13,
      marginTop: 12,
      textAlign: 'center' as const,
      paddingHorizontal: 32,
    },
  }));

  const myPubB64 = useMemo(
    () => (pair ? Buffer.from(pair.publicKey).toString('base64') : null),
    [pair]
  );

  // v4.32.44: блок-лист — для быстрого lookup в рендере и long-press menu.
  const [blockedSet, setBlockedSet] = useState<Set<string>>(new Set());
  /**
   * Список не прочитался (v4.32.1066). Отдельно от `blockedSet`, потому что у
   * множества нет разницы между «никого не блокировал» и «не видели списка», а
   * значат они противоположное.
   */
  const [blockUnknown, setBlockUnknown] = useState(false);

  /**
   * v4.32.1089: книгу не удалось прочитать. Показ ошибки всплывашкой беду
   * называл, но экран под ней оставался прежним, а при первом чтении
   * прежнее — это пустой список: «Пока никого в списке» и кнопка «Добавить
   * первый контакт». Всплывашка уходит через секунды, надпись остаётся.
   */
  const [contactsReadFailed, setContactsReadFailed] = useState(false);

  const loadedContactsOwner = React.useRef<string | null>(null);
  const visibleContactsOwner = React.useRef(myPubB64);
  visibleContactsOwner.current = myPubB64;
  const requestVisibleProfiles = useCallback(({ viewableItems }: { viewableItems: ViewToken<Contact>[] }) => {
    const owner = visibleContactsOwner.current;
    if (!owner || loadedContactsOwner.current !== owner || profileManager.getActiveIdentity()?.myPubB64 !== owner) return;
    for (const { item, isViewable } of viewableItems) {
      if (isViewable && !item.profileTs) {
        void requestPeerProfile(item.peerPublicKey).catch(() => {
          log.debug('contact_profile_request_deferred');
        });
      }
    }
  }, []);

  const load = useCallback(async () => {
    if (!myPubB64 || profileManager.getActiveIdentity()?.myPubB64 !== myPubB64) return;
    // v4.32.622: сорванное чтение раньше приходило сюда пустым списком и
    // рисовалось как «Добавьте первый контакт» — то есть как пропавшая
    // записная книжка. Различаем «пусто» и «не прочиталось»: во втором случае
    // оставляем на экране то, что уже показано, и называем беду.
    const detailed = await listContactsReadDetailed();
    if (profileManager.getActiveIdentity()?.myPubB64 !== myPubB64) return;
    const read = detailed?.contacts ?? null;
    if (!shouldApplyRows(read)) {
      setContactsReadFailed(true);
      showError('Не удалось прочитать контакты. Потяните список вниз, чтобы повторить.');
      return;
    }
    setContactsReadFailed(false);
    // v4.32.846: список прочитался, но не весь. Показать его молча — значит
    // предъявить укороченную книжку как полную: человек решит, что контакт
    // пропал, и заведёт его заново. Строки целы, их просто не открыть сейчас.
    if (detailed && detailed.missing > 0) {
      showError(
        `${detailed.missing} ${ruPlural(detailed.missing, ['контакт', 'контакта', 'контактов'])} сейчас не прочитать — они на месте, но в списке их нет. Потяните список вниз, чтобы повторить.`,
      );
    }
    // v4.32.31: «Сохранённые сообщения» (self-contact) не должны появляться в списке контактов —
    // только как закреп в списке чатов. Отфильтровываем запись с peerPublicKey === myPubB64.
    const filtered = myPubB64 ? read.filter((c) => c.peerPublicKey !== myPubB64) : read.slice();
    loadedContactsOwner.current = myPubB64;
    setContacts(filtered);
    // v4.32.44: подгружаем блок-лист, чтобы отображать «заблокирован» в строке
    // и менять пункт контекст-меню между «Заблокировать» / «Разблокировать».
    // v4.32.1066: и спрашиваем, прочитался ли он. `getBlockedPubKeys` отдаёт
    // то, что в памяти, а сорвавшееся чтение оставляет память пустой — сюда
    // это приходило неотличимо от «никого не блокировал». Экран тогда снимал с
    // заблокированного и значок, и зачёркивание, и предлагал в меню
    // «Заблокировать» — то есть снять запрет отсюда было нечем. Ту же разницу
    // переписка спрашивает с v4.32.1048, а карточка собеседника — с v4.32.1051.
    try {
      await rateLimiter.whenReady();
      const readable = rateLimiter.blockedListReadable();
      setBlockUnknown(!readable);
      // Непрочитанным ответом прежде показанное не затираем: удачное чтение
      // было правдой, а это — незнание. То же правило, что строчкой выше у
      // самих контактов (v4.32.622).
      if (readable) setBlockedSet(new Set(await rateLimiter.getBlockedPubKeys()));
    } catch {
      setBlockUnknown(true);
    }
  }, [myPubB64]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    // v4.32.461: экран живёт только пока открыт (модалка из Профиля не держит
    // детей закрытой), поэтому спрашивать «а видно ли меня» больше не у кого.
    const off = subscribeContactsChanged(() => { void load(); });
    return off;
  }, [load]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await load();
    } catch (e) {
      // v4.32.622: try/finally без catch — бросок из load (блок-лист, база)
      // уходил в неперехваченное отклонение, и «потянуть вниз» ничего не
      // делало и ничего не говорило.
      showError(userErrorText(e, 'Не удалось обновить контакты'));
    } finally {
      setRefreshing(false);
    }
  }, [load]);

  const refreshBtn = useAsyncButton(onRefresh, { throttleMs: 500 });

  // ─── Парсинг ID и validation превью ────────────────────────────────────
  const parsedKey = useMemo(() => parseContactId(addIdInput), [addIdInput]);
  const parsedDid = useMemo(() => (parsedKey ? publicKeyToDidKey(parsedKey) : null), [parsedKey]);
  const parsedB64 = useMemo(
    () => (parsedKey ? Buffer.from(parsedKey).toString('base64') : null),
    [parsedKey]
  );
  const isSelf = useMemo(() => {
    if (!parsedB64 || !pair) return false;
    const mine = Buffer.from(pair.publicKey).toString('base64');
    return parsedB64 === mine;
  }, [parsedB64, pair]);
  const isDuplicate = useMemo(() => {
    if (!parsedB64) return null;
    return contacts.find((c) => c.peerPublicKey === parsedB64) ?? null;
  }, [parsedB64, contacts]);

  const validationError: string | null = useMemo(() => {
    if (!addIdInput.trim()) return null;
    if (!parsedKey) return CONTACT_ID_UNPARSED_TEXT;
    if (isSelf) return 'Это ваш собственный ID — нельзя добавить самого себя как контакт.';
    return null;
  }, [addIdInput, parsedKey, isSelf]);

  const canSubmit = !!parsedKey && !isSelf && !addBusy;

  const resetAddForm = useCallback(() => {
    setAddIdInput('');
    setAddNameInput('');
  }, []);

  const openAddModal = useCallback(() => {
    resetAddForm();
    setAddVisible(true);
  }, [resetAddForm]);

  const pasteFromClipboard = useCallback(async () => {
    try {
      const s = await Clipboard.getStringAsync();
      if (s && s.trim()) {
        // v4.32.193 (Round-23 #10): cap pasted string — a megabyte-long
        // clipboard entry rerun parseContactId via useMemo on every render
        // and freezes the JS thread. Real contact IDs are <512 chars.
        if (s.length > 1024) {
          showError('Слишком длинный текст в буфере обмена');
          return;
        }
        setAddIdInput(s.trim());
      } else {
        showError('Буфер обмена пуст');
      }
    } catch (e) {
      showError(userErrorText(e, 'Не удалось прочитать буфер обмена'));
    }
  }, []);

  const onScanResult = useCallback(
    (value: string) => {
      if (scanHandledRef.current) return;
      const trimmed = value.trim();
      if (!trimmed) return;
      const parsed = parseContactId(trimmed);
      if (!parsed) {
        // Не закрываем сканер — пользователь может навести на другой QR,
        // просто показываем подсказку о неверном формате.
        setScannerError('В этом QR-коде нет контакта AirChat.');
        return;
      }
      scanHandledRef.current = true;
      setAddIdInput(trimmed);
      setScannerVisible(false);
      setScannerError(null);
      showSuccess('ID распознан');
    },
    []
  );

  // v4.32.46: QR-scanner — primary path через Google's system scanner (GMS),
  // fallback — inline CameraView Modal. Причина: inline-CameraView 16 на realme
  // RMX3760 открывает превью, но `onBarcodeScanned` не срабатывает. Google's
  // `launchScanner` — полностью нативный overlay (Activity поверх приложения) с
  // ML Kit внутри, никаких RN-bridge / Modal-prop-timing зависимостей. Работает
  // без разрешения CAMERA (GMS сам спрашивает).
  const openScanner = useCallback(async () => {
    scanHandledRef.current = false;
    setScannerError(null);
    dropScanSub();
    try {
      if (CameraView.isModernBarcodeScannerAvailable) {
        log.info('ui_contacts_scanner_gms_launch', {});
        const sub = CameraView.onModernBarcodeScanned((result: { data?: string }) => {
          try {
            const data = result?.data;
            log.info('ui_contacts_scanner_gms_result', { len: data ? String(data).length : 0 });
            if (!data) return;
            onScanResult(String(data));
          } finally {
            dropScanSub();
          }
        });
        scanSubRef.current = sub;
        try {
          await CameraView.launchScanner({ barcodeTypes: ['qr'] });
          log.info('ui_contacts_scanner_gms_done', {});
          return;
        } catch (e) {
          dropScanSub();
          const msg = rawErrorText(e);
          log.warn('ui_contacts_scanner_gms_failed', { err: msg });
          // GMS отвечает четырьмя способами (expo-camera, CameraExceptions.kt):
          // «…is not available…» — сканера на устройстве нет, идём к своему;
          // «…was cancelled» — человек закрыл сканер сам, говорить нечего;
          // «Barcode scanning failed» и потерянный контекст — настоящий отказ.
          // v4.32.622: последние две группы молчали вместе с отменой, и кнопка
          // «Сканировать» выглядела просто мёртвой.
          if (/cancel/i.test(msg)) return;
          if (!/unavailable|not available|play services/i.test(msg)) {
            showError(userErrorText(e, 'Не удалось открыть сканер QR'));
            return;
          }
        }
      }

      // Fallback: inline CameraView в Modal.
      log.info('ui_contacts_scanner_inline_start', {});
      if (!camPermission || !camPermission.granted) {
        const res = await requestCamPermission();
        if (!res.granted) {
          showError('Нужен доступ к камере для сканирования QR');
          return;
        }
      }
      setScannerVisible(true);
    } catch (e) {
      showError(userErrorText(e, 'Не удалось открыть камеру'));
    }
  }, [camPermission, requestCamPermission, onScanResult, dropScanSub]);

  const submitAdd = useCallback(async () => {
    if (!parsedKey) return;
    if (!pair) {
      showError(NOT_READY_TEXT);
      return;
    }
    if (isSelf) {
      showError('Нельзя добавить самого себя');
      return;
    }
    // v4.32.910: имя по умолчанию собиралось своей формой — шесть знаков
    // base64 с головы и без многоточия, — тогда как везде в приложении тот же
    // человек подписан `shortIdentity`. Голова и двусторонняя подпись не
    // пересекаются, и «Контакт sYk1v0» рядом с «sYk1v0…1qA4E=» человек не
    // сведёт; вдобавок шесть знаков без многоточия читаются как законченное
    // слово, а не как обрезанный ключ.
    const name =
      addNameInput.trim() || `Контакт ${shortIdentity(Buffer.from(parsedKey).toString('base64'))}`;

    // v4.32.44: дубликат — один и тот же адрес не может быть добавлен дважды.
    // Предлагаем либо обновить имя, либо удалить старую запись, либо заблокировать пира.
    // v4.32.1089: проверка шла по списку в состоянии экрана, а он остаётся
    // пустым, когда книгу не прочитали. Тогда дубликат «не находился», и
    // addContact дальше ставил displayName из патча — а патч здесь непустой
    // всегда («Контакт xxx», если поле пустое). Человек, повторно вставивший
    // знакомый ID, вместо «Контакт уже добавлен» получал переименованный
    // контакт: ровно то «фантомное повторное добавление», против которого
    // проверку и завели. Тот же отказ в окне списка чатов — с v4.32.999.
    const known = await listContactsRead();
    if (known === null) {
      showError(
        `${UNREADABLE_CONTACTS_TEXT}. Не видно, нет ли такого контакта уже, поэтому добавлять не стали: иначе у знакомого контакта сменилось бы имя. Откройте список заново.`,
      );
      return;
    }
    const duplicate = parsedB64 ? known.find((c) => c.peerPublicKey === parsedB64) ?? null : null;
    if (duplicate) {
      const dup = duplicate;
      const alreadyBlocked = blockedSet.has(dup.peerPublicKey);
      Alert.alert(
        'Контакт уже добавлен',
        `«${dup.displayName}» уже в списке. Один и тот же ID нельзя добавить дважды.`,
        [
          { text: 'Отмена', style: 'cancel' },
          {
            text: 'Обновить имя',
            onPress: () => {
              void (async () => {
                try {
                  await renameContact(dup.peerPublicKey, name);
                  showSuccess('Имя обновлено');
                  setAddVisible(false);
                  resetAddForm();
                } catch (e) {
                  showError(userErrorText(e, 'Не удалось переименовать контакт'));
                }
              })();
            },
          },
          {
            text: blockActionLabel(alreadyBlocked, blockUnknown),
            style: alreadyBlocked ? 'default' : 'destructive',
            onPress: () => {
              const run = () => {
                void (async () => {
                  try {
                    // v4.32.617: успех показывали, не спросив, легла ли запись.
                    if (alreadyBlocked) {
                      if (await rateLimiter.unblockContact(dup.peerPublicKey)) showSuccess('Разблокировано');
                      else showError(BLOCK_NOT_SAVED_OFF);
                    } else {
                      if (await rateLimiter.blockContact(dup.peerPublicKey)) showSuccess('Заблокировано');
                      else showError(BLOCK_NOT_SAVED_ON);
                    }
                    await load();
                    setAddVisible(false);
                    resetAddForm();
                  } catch (e) {
                    showError(userErrorText(e, 'Не удалось изменить блокировку'));
                  }
                })();
              };
              // v4.32.916: здесь запрет вставал с одного нажатия и молча —
              // соседнее «Удалить» переспрашивает, а это нет. Снятие запрета
              // ничего не отнимает, его не переспрашиваем.
              if (alreadyBlocked) { run(); return; }
              Alert.alert(BLOCK_CONFIRM_TITLE, BLOCK_CONFIRM_BODY, [
                { text: 'Отмена', style: 'cancel' },
                { text: 'Заблокировать', style: 'destructive', onPress: run },
              ]);
            },
          },
          {
            text: 'Удалить',
            style: 'destructive',
            onPress: () => {
              void (async () => {
                try {
                  await deleteContact(dup.peerPublicKey);
                  showSuccess('Контакт удалён');
                  setAddVisible(false);
                  resetAddForm();
                } catch (e) {
                  showError(userErrorText(e, 'Не удалось удалить контакт'));
                }
              })();
            },
          },
        ]
      );
      return;
    }

    setAddBusy(true);
    try {
      await addContact(pair, parsedKey, name);
      // ChatListScreen паттерн v4.32.x: сразу же синхронизируем транспорты / историю.
      const svc = getMessagingService();
      if (svc) {
        await svc.refreshSubscriptions().catch(() => undefined);
        const peerB64 = Buffer.from(parsedKey).toString('base64');
        await svc.syncHistoryFromPeer(peerB64, 100).catch(() => undefined);
      }
      showSuccess(`Контакт «${name}» добавлен`);
      setAddVisible(false);
      resetAddForm();
    } catch (e) {
      showError(userErrorText(e, 'Не удалось добавить контакт'));
    } finally {
      setAddBusy(false);
    }
  }, [parsedKey, parsedB64, pair, isSelf, addNameInput, resetAddForm, blockedSet, blockUnknown, load]);

  // ─── Share my ID ───────────────────────────────────────────────────────
  const shareMyId = useCallback(async () => {
    if (!myDid) {
      showError(NOT_READY_TEXT);
      return;
    }
    try {
      await Share.share({
        message: `Добавь меня в AirChat:\n${myDid}`,
      });
    } catch {
      // отмена share — игнор
    }
  }, [myDid]);

  // ─── Меню строки: переименовать / удалить / заблокировать ──────────────
  // Открывается кнопкой «…» на строке и долгим нажатием на неё же.
  const openContextMenu = useCallback((c: Contact) => {
    const isBlocked = blockedSet.has(c.peerPublicKey);
    Alert.alert(
      c.displayName || 'Контакт',
      shortenDid(didFromPubB64(c.peerPublicKey) ?? '') +
        (isBlocked ? '\n\n🚫 Заблокирован' : blockUnknown ? BLOCKED_UNKNOWN_HEAD : ''),
      [
        {
          text: 'Открыть чат',
          onPress: () => onOpenChatWithPeer(c.peerPublicKey),
        },
        {
          text: 'Переименовать',
          onPress: () => {
            setRenameTarget(c);
            setRenameDraft(c.displayName || '');
          },
        },
        {
          text: COPY_ID_ACTION,
          onPress: () => {
            // v4.32.427: копировать нечего, если ключ контакта испорчен —
            // раньше в буфер уезжал did:key, который не примет обратно ни один
            // разборщик, и человек отправлял его собеседнику как свой адрес.
            const did = didFromPubB64(c.peerPublicKey);
            if (!did) { showError(CONTACT_KEY_BROKEN_TEXT); return; }
            // v4.32.837: подтверждение стояло в `.then` без `.catch` — отказ
            // буфера уходил в неперехваченное отклонение, и человек не узнавал
            // ни об успехе, ни о промахе.
            runGuardedOp(async () => {
              await Clipboard.setStringAsync(did);
              showSuccess(COPIED_ID);
            }, COPY_FAILED, 'ui_contacts_copy_id_failed');
          },
        },
        {
          // v4.32.44: быстрый блок/разблок прямо из списка контактов — не надо идти в ChatScreen.
          text: blockActionLabel(isBlocked, blockUnknown),
          style: isBlocked ? 'default' : 'destructive',
          onPress: () => {
            const run = () => {
              void (async () => {
                try {
                  if (isBlocked) {
                    if (await rateLimiter.unblockContact(c.peerPublicKey)) showSuccess('Разблокировано');
                    else showError(BLOCK_NOT_SAVED_OFF);
                  } else {
                    if (await rateLimiter.blockContact(c.peerPublicKey)) showSuccess('Заблокировано');
                    else showError(BLOCK_NOT_SAVED_ON);
                  }
                  await load();
                } catch (e) {
                  showError(userErrorText(e, 'Не удалось изменить блокировку'));
                }
              })();
            };
            // v4.32.916: «быстро» значило «без вопроса»: одно нажатие в меню
            // строки — и запрет стоит. Соседнее «Удалить» переспрашивает.
            if (isBlocked) { run(); return; }
            Alert.alert(BLOCK_CONFIRM_TITLE, BLOCK_CONFIRM_BODY, [
              { text: 'Отмена', style: 'cancel' },
              { text: 'Заблокировать', style: 'destructive', onPress: run },
            ]);
          },
        },
        {
          text: 'Удалить',
          style: 'destructive',
          onPress: () => {
            Alert.alert(
              'Удалить контакт?',
              `«${c.displayName}» будет удалён. История сообщений останется, но новые сообщения от него не будут расшифрованы.`,
              [
                { text: 'Отмена', style: 'cancel' },
                {
                  text: 'Удалить',
                  style: 'destructive',
                  onPress: () => {
                    void (async () => {
                      try {
                        await deleteContact(c.peerPublicKey);
                        showSuccess('Контакт удалён');
                      } catch (e) {
                        showError(userErrorText(e, 'Не удалось удалить контакт'));
                      }
                    })();
                  },
                },
              ]
            );
          },
        },
        { text: 'Отмена', style: 'cancel' },
      ]
    );
  }, [onOpenChatWithPeer, blockedSet, blockUnknown, load]);

  const submitRename = useCallback(async () => {
    if (!renameTarget) return;
    const name = renameDraft.trim();
    if (!name) {
      showError('Имя не может быть пустым');
      return;
    }
    try {
      await renameContact(renameTarget.peerPublicKey, name);
      showSuccess('Имя обновлено');
      setRenameTarget(null);
      setRenameDraft('');
    } catch (e) {
      showError(userErrorText(e, 'Не удалось переименовать контакт'));
    }
  }, [renameTarget, renameDraft]);

  // Stage C.3.5: stable callbacks for memoized ContactRow
  const contactKeyExtractor = useCallback((c: Contact) => c.peerPublicKey, []);
  const handleContactPress = useCallback((peerPublicKey: string) => onOpenChatWithPeer(peerPublicKey), [onOpenChatWithPeer]);
  const renderContact = useCallback(
    ({ item }: { item: Contact }) => (
      <ContactRow
        item={item}
        isBlocked={blockedSet.has(item.peerPublicKey)}
        styles={styles}
        colors={colors}
        onPress={handleContactPress}
        onMenu={openContextMenu}
      />
    ),
    [blockedSet, styles, colors, handleContactPress, openContextMenu],
  );

  return (
    <SafeScreen edges={['left', 'right']} style={{ flex: 1 }}>
      <View style={styles.container} testID="contacts_screen">
        <View style={styles.headerRow}>
          <Text style={styles.title}>Контакты</Text>
          <View style={styles.headerActions}>
            <AppPressable accessibilityRole="button" accessibilityLabel="Обновить список" style={styles.iconBtn} onPress={refreshBtn.onPress} testID="contacts_refresh">
              <Ionicons name="refresh" size={20} color={colors.text} />
            </AppPressable>
            {myDid ? (
              <AppPressable accessibilityRole="button" accessibilityLabel="Поделиться своим кодом" style={styles.iconBtn} onPress={() => void shareMyId()} testID="contacts_share_my_id">
                <Ionicons name="share-outline" size={20} color={colors.text} />
              </AppPressable>
            ) : null}
            <AppPressable
              accessibilityRole="button"
              style={styles.iconBtnPrimary}
              onPress={openAddModal}
              testID="contacts_add"
              accessibilityLabel="Новый контакт"
            >
              <Ionicons name="person-add" size={20} color={contrastingInk(colors.primary)} />
            </AppPressable>
          </View>
        </View>

        {/*
          v4.32.1066: непрочитанный список запретов называется вслух. Без этой
          строки отметок «заблокирован» просто нет, и список выглядит как ответ
          «никто не заблокирован» — которого никто не давал. Янтарь здесь
          второй сигнал, как у прочих непрочитанных настроек.
        */}
        {blockUnknown ? (
          <Text style={[styles.blockNote, { color: colors.warning }]} testID="contacts_block_unknown_note">
            {BLOCKED_LIST_UNKNOWN_NOTE}
          </Text>
        ) : null}
        <FlatList
          data={contacts}
          onViewableItemsChanged={requestVisibleProfiles}
          keyExtractor={contactKeyExtractor}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
          renderItem={renderContact}
          initialNumToRender={12}
          maxToRenderPerBatch={8}
          windowSize={10}
          removeClippedSubviews={Platform.OS === 'android'}
          ListEmptyComponent={
            contactsReadFailed ? (
              // v4.32.1089: книга не прочиталась. Звать сюда «добавить первый
              // контакт» — прямая ложь: записи на диске целы, добавлять
              // некого, а заводить их заново значит потерять и имена, и
              // историю привязок. Помогает повтор чтения, о нём и говорим.
              <View style={styles.empty}>
                <Ionicons name="alert-circle-outline" size={56} color={colors.textMuted} />
                <Text style={styles.emptyTitle}>{UNREADABLE_CONTACTS_TEXT}</Text>
                <Text style={styles.emptyText}>
                  Контакты на месте — их не удалось прочитать сейчас. Потяните список вниз, чтобы повторить.
                </Text>
              </View>
            ) : (
              <View style={styles.empty}>
                <Ionicons name="people-outline" size={56} color={colors.textMuted} />
                <Text style={styles.emptyTitle}>Пока никого в списке</Text>
                <Text style={styles.emptyText}>
                  Добавьте первый контакт — попросите друга открыть «Профиль» → «Мой QR-код», отсканируйте код или вставьте его ID.
                </Text>
                <AppPressable accessibilityRole="button" style={styles.emptyBtn} onPress={openAddModal} testID="contacts_empty_add">
                  <Ionicons name="person-add" size={18} color={contrastingInk(colors.primary)} />
                  <Text style={styles.emptyBtnText}>Добавить контакт</Text>
                </AppPressable>
              </View>
            )
          }
        />
      </View>

      {/* ─── Add contact modal ──────────────────────────────────────────── */}
      <Modal
        visible={addVisible}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setAddVisible(false)}
      >
        {/* v4.32.42: SafeScreen top inset — чтобы header «Отмена / Новый контакт /
            Готово» не лежал под статус-баром (время, батарея). */}
        <SafeScreen edges={['top', 'left', 'right']} style={{ flex: 1 }}>
        <KeyboardAvoidingView
          style={styles.modalRoot}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <View style={styles.modalHeader}>
            <AppPressable onPress={() => { setAddVisible(false); resetAddForm(); }} style={styles.modalCancel} accessibilityRole="button">
              <Text style={{ color: colors.accent, fontSize: 16 }}>Отмена</Text>
            </AppPressable>
            <Text style={styles.modalTitle}>Новый контакт</Text>
            <AppPressable
              style={styles.modalDone}
              onPress={() => void submitAdd()}
              disabled={!canSubmit}
            >
              <Text style={{
                color: canSubmit ? colors.accent : colors.textMuted,
                fontSize: 16,
                fontWeight: '600',
              }}>
                {addBusy ? '…' : 'Готово'}
              </Text>
            </AppPressable>
          </View>
          <View style={styles.modalBody}>
            {/* Поле принимает и ссылку, и голый ID, и deep-link — разбирает
                их parseContactId. Называть его форматами («did:key», «base64»)
                значило требовать от человека знать, что ему прислали.

                v4.32.911: «код» отсюда убран. Двумя строками ниже стоит кнопка
                «Сканировать QR», а пустой список на этом же экране просит
                «отсканируйте код или вставьте его ID», — то есть «код» на
                одном экране означал и картинку, и строку. Строка в доме зовётся
                ID (v4.32.469), кодом остаётся только QR. */}
            <Text style={styles.label}>Ссылка или ID контакта</Text>
            <TextInput
              style={styles.input}
              value={addIdInput}
              onChangeText={setAddIdInput}
              placeholder="Вставьте то, что вам прислали"
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              multiline
              testID="contacts_add_id_input"
            />
            {/* v4.32.43: две кнопки в ряд — вставить из буфера и сканировать QR. */}
            <View style={styles.helperRow}>
              <AppPressable accessibilityRole="button" style={styles.pasteBtn} onPress={() => void pasteFromClipboard()} testID="contacts_add_paste">
                <Ionicons name="clipboard-outline" size={14} color={colors.accent} />
                <Text style={styles.pasteBtnText}>Вставить из буфера</Text>
              </AppPressable>
              <AppPressable accessibilityRole="button" style={styles.pasteBtn} onPress={() => void openScanner()} testID="contacts_add_scan">
                <Ionicons name="qr-code-outline" size={14} color={colors.accent} />
                <Text style={styles.pasteBtnText}>Сканировать QR</Text>
              </AppPressable>
            </View>

            <Text style={styles.label}>Имя (необязательно)</Text>
            <TextInput
              style={styles.input}
              value={addNameInput}
              onChangeText={setAddNameInput}
              placeholder="Как отображать"
              placeholderTextColor={colors.textMuted}
              testID="contacts_add_name_input"
            />

            {validationError ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>{validationError}</Text>
              </View>
            ) : parsedDid ? (
              <View style={styles.preview}>
                <Text style={styles.previewLabel}>Будет добавлен</Text>
                <Text style={styles.previewVal} numberOfLines={2}>{parsedDid}</Text>
                {isDuplicate ? (
                  <Text style={[styles.hint, { color: colors.accent, marginTop: 6 }]}>
                    Уже в списке как «{isDuplicate.displayName}». При сохранении будет предложено обновить имя.
                  </Text>
                ) : null}
              </View>
            ) : (
              <Text style={styles.hint}>
                Попросите друга: «Профиль» → «Мой QR-код» → «{COPY_LINK_ACTION}». Вставьте сюда то, что он пришлёт.
              </Text>
            )}
          </View>
        </KeyboardAvoidingView>
        </SafeScreen>
      </Modal>

      {/* v4.32.43: ─── QR-scanner modal ─────────────────────────────────── */}
      <Modal
        visible={scannerVisible}
        animationType="slide"
        presentationStyle="fullScreen"
        onRequestClose={() => setScannerVisible(false)}
      >
        <SafeScreen edges={['top', 'left', 'right', 'bottom']} backgroundColor={mediaScrim.fill} style={{ flex: 1 }}>
          <View style={styles.scannerHeader}>
            <AppPressable
              accessibilityRole="button"
              accessibilityLabel="Закрыть сканер"
              onPress={() => setScannerVisible(false)}
              style={styles.scannerClose}
              testID="contacts_scanner_close"
            >
              <Ionicons name="close" size={24} color={mediaScrim.ink} />
            </AppPressable>
            <Text style={styles.scannerTitle}>Наведите на QR</Text>
            <View style={{ width: 40 }} />
          </View>
          <View style={styles.scannerBody}>
            {camPermission?.granted ? (
              // v4.32.44: autofocus='on' — без этого в expo-camera 16 фокус фиксированный,
              // QR расплывается и onBarcodeScanned никогда не срабатывает. По умолчанию
              // ensureNativeProps ставит autoFocus='off' (см. expo-camera/build/utils/props.js).
              <CameraView
                style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
                facing="back"
                autofocus="on"
                barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                onCameraReady={() => {
                  log.info('ui_contacts_scanner_ready', {});
                }}
                onMountError={(e) => {
                  // v4.32.907: на экран уходило `e.message` как есть, а его
                  // пишет expo-camera по-английски: поверх видоискателя, между
                  // двумя русскими подсказками, человек читал «Camera is not
                  // running» — или `camera mount error`, если сообщения не было
                  // вовсе. Журналу сырой текст нужен, экрану — нет.
                  setScannerError(userErrorText(e, 'Не удалось включить камеру'));
                  log.warn('ui_contacts_scanner_mount_error', { err: rawErrorText(e) });
                }}
                onBarcodeScanned={(ev) => {
                  const data = (ev as { data?: string; nativeEvent?: { data?: string } })?.data
                    ?? (ev as { nativeEvent?: { data?: string } })?.nativeEvent?.data;
                  log.info('ui_contacts_scanner_inline_barcode', { len: data ? String(data).length : 0 });
                  if (!data) return;
                  onScanResult(String(data));
                }}
              />
            ) : (
              <View style={styles.scannerPermMsg}>
                <Ionicons name="camera-outline" size={48} color={mediaScrim.ink} />
                <Text style={styles.scannerPermText}>
                  Разрешение на камеру не выдано.
                </Text>
                <AppPressable
                  onPress={() => { void requestCamPermission(); }}
                  style={[styles.pasteBtn, { marginTop: 12 }]}
                  accessibilityRole="button"
                >
                  <Text style={styles.pasteBtnText}>Запросить доступ</Text>
                </AppPressable>
              </View>
            )}
            {/* рамка-оверлей для визуальной подсказки */}
            <View pointerEvents="none" style={styles.scannerOverlay}>
              <View style={styles.scannerFrame} />
              <Text style={styles.scannerHint}>
                QR-код виден на «Профиль → QR-код»
              </Text>
              {scannerError ? (
                <Text style={styles.scannerError}>{scannerError}</Text>
              ) : null}
            </View>
          </View>
        </SafeScreen>
      </Modal>

      {/* ─── Rename modal ───────────────────────────────────────────────── */}
      <Modal
        visible={!!renameTarget}
        animationType="fade"
        transparent
        onRequestClose={() => { setRenameTarget(null); setRenameDraft(''); }}
      >
        <View style={{ flex: 1, backgroundColor: scrim.modal, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <View style={{ width: '100%', maxWidth: 400, backgroundColor: colors.surface, borderRadius: radius.lg, padding: 20 }}>
            <Text style={[styles.modalTitle, { marginBottom: 12 }]}>Переименовать контакт</Text>
            <TextInput
              style={styles.input}
              value={renameDraft}
              onChangeText={setRenameDraft}
              placeholder="Новое имя"
              placeholderTextColor={colors.textMuted}
              autoFocus
              testID="contacts_rename_input"
            />
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 12, marginTop: 16 }}>
              <AppPressable onPress={() => { setRenameTarget(null); setRenameDraft(''); }} accessibilityRole="button">
                <Text style={{ color: colors.textSecondary, fontSize: 15, padding: 8 }}>Отмена</Text>
              </AppPressable>
              <AppPressable onPress={() => void submitRename()} accessibilityRole="button">
                <Text style={{ color: colors.accent, fontSize: 15, fontWeight: '600', padding: 8 }}>Сохранить</Text>
              </AppPressable>
            </View>
          </View>
        </View>
      </Modal>
    </SafeScreen>
  );
}

// @stable  НЕ ИЗМЕНЯТЬ без явного запроса пользователя.
// Причина: React.memo — экран mounted через lazy keep-alive; без memo при каждом
// setTab в App.tsx ContactsScreen перерисовывается целиком (v4.32.5).
export const ContactsScreen = React.memo(ContactsScreenImpl);
