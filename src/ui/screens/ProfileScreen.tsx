import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAsyncButton } from '../../core/hooks/useAsyncButton';
import { useTabRef } from '../TabRefContext';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TextInput,
  Alert,
  Share,
  Image,
  KeyboardAvoidingView,
} from 'react-native';
import { AppPressable } from '../components/AppPressable';
import { AppModal as Modal } from '../components/AppModal';
import * as ImagePicker from 'expo-image-picker';
import { FontAwesome6, Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import Constants from 'expo-constants';
import { BrandedQr } from '../components/BrandedQr';
import { runSyncIfOnline } from '../../core/storage/sync';
import { ipfsId } from '../../core/transport/ipfs/node';
import { deleteContact, listContactsRead, subscribeContactsChanged } from '../../core/social/contacts';
import { ContactsScreen } from './ContactsScreen';
import { isCloudVaultConfigured } from '../../core/backup/cloudVault';
import { seedWarningText, type SeedPresence } from '../../core/backup/seedPresence';
import { log } from '../../core/logger';
import { LOCAL_RADIO_TRANSPORTS_AVAILABLE } from '../platformCapabilities';
import { loadFeedPosts } from '../../core/social/feedService';
import {
  exportEncryptedBackup,
  hasStoredMnemonic,
} from '../../core/backup/seedPhrase';
import { listStarredMessagesRead, setMessageStarred, setGroupMessageStarred, type StarredMessageEntry } from '../../core/storage/local';
import { isUnreadableMessage, UNREADABLE_MESSAGE_TEXT, UNREADABLE_STARRED_TEXT } from '../../core/storage/unreadableText';
import { callLogUnreadable, clearCallLog, getCallLog, reloadCallLog, subscribeCallLog, type CallLogEntry } from '../../core/social/callService';
import {
  callLogNotice,
  CALL_LOG_EMPTY_TITLE,
  CALL_LOG_RETRY,
  CALL_LOG_UNREAD_EMPTY,
  CALL_LOG_UNREAD_SHOWN,
  CALL_LOG_UNREAD_TITLE,
} from '../utils/callLogUnread';
import { profileManager } from '../../core/identity/profileManager';
import { republishOwnUsernameToDirectory } from '../../core/identity/usernameRegistry';
import { getOwnDisplayName, getOwnUsername, ownFieldGet, ownFieldSet, ownFieldTryGet } from '../../core/identity/ownProfile';
import { readLinkProofRecord } from '../../core/identity/linkProof';
import { ownBadgeClaim } from '../../core/identity/ownBadge';
import type { VerificationClaim } from '../../core/identity/verification';

import { normalizeOwnStatus } from '../../core/social/peerStatus';
import { normalizeOwnPronouns } from '../../core/social/peerPronouns';
import { normalizeOwnBio } from '../../core/social/profileEnvelope';
import { ownAvatarUri, saveOwnAvatar } from '../../core/identity/ownAvatar';
import { refreshAvatarTable } from '../../core/social/avatarRegistry';
import { broadcastMyProfile, markProfileChanged } from '../../core/social/profileSync';
import { VerifiedMark, useVerificationAlive } from '../components/VerifiedMark';
import { GlassSurface } from '../components/GlassSurface';
import { ProfileEditModal } from '../components/modals/profile/ProfileEditModal';
import { profileCompletionPct } from '../components/modals/profile/ownProfileEditModel';
import { ProfilePostsModal } from '../components/modals/profile/ProfilePostsModal';
import { LoadingOverlay } from '../components/LoadingOverlay';
import { SafeScreen } from '../components/SafeScreen';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WallpaperBackground } from '../components/WallpaperBackground';
import { defaultWallpaper, feedGround } from '../wallpapers';
import { showError, showSuccess } from '../components/userFeedback';
import { avatarShape, font, glass, inkOn, primaryInk, QR_CODE, radius, scrim, spacing, TOUCH_TARGET_MIN, withAlpha, type AppColors } from '../theme';
import { useTheme, useScaledFont } from '../ThemeContext';
import { useTabBarInset } from '../TabBarInset';
import { safeExternalUrl } from '../../core/net/externalLink';
import { openExternal, openTypedExternal } from '../utils/openExternal';
import { ruPlural } from '../utils/plural';
import { formatSpokenDuration } from '../time/durationLabel';
import { shortIdentity } from '../identity/shortId';
import { findEntities } from '../../core/text/entities';
import { dayMonthShort, dayMonthShortTime } from '../../core/time/ruDateTime';
import { rawErrorText, userErrorText } from '../components/userErrorText';
import { COPY_LINK_ACTION, COPIED_LINK, COPY_FAILED } from '../clipboardText';
import { runGuardedOp } from '../components/runGuardedOp';
import { buildContactLink } from '../../core/net/appLink';

/**
 * Разбивает биографию на куски так, чтобы кандидаты в ссылки шли отдельными
 * элементами. Кандидат — ещё не ссылка: решает `safeExternalUrl`.
 *
 * v4.32.605: разбор общий с лентой, чатами и группами (`core/text/entities`).
 * Своё выражение здесь забирало в адрес всё до пробела — вместе с точкой или
 * скобкой в конце фразы, и «О себе» со ссылкой в конце предложения давало
 * ссылку, которая не открывалась.
 */
function splitBioParts(bio: string): string[] {
  const parts: string[] = [];
  let pos = 0;
  for (const e of findEntities(bio)) {
    if (e.kind !== 'url') continue;
    parts.push(bio.slice(pos, e.start));
    parts.push(e.text);
    pos = e.end;
  }
  parts.push(bio.slice(pos));
  return parts;
}

type Props = {
  did: string;
  /** v4.32.31: пара ключей нужна ContactsScreen для addContact (ECDH shared secret). */
  pair?: import('../../core/crypto/keyManager').KeyPairBytes;
  onOpenSettings?: () => void;
  multiProfileEnabled?: boolean;
  onOpenProfiles?: () => void;
  activeProfileName?: string | null;
  /** После сохранения отображаемого имени — обновить заголовок и т.д. */
  onDisplayNameChanged?: (name: string) => void;
  /** v4.32.30: открыть DM с контактом. Переключает таб на chat и прыгает на нужный peer. */
  onOpenChatWithPeer?: (peerPublicKey: string) => void;
};

/**
 * Местоимения: строка в одну строчку под именем. Дальше своего устройства не
 * уезжают, поэтому правило живёт здесь, а не в конверте профиля — но чистка
 * нужна и им: строка рисуется рядом с именем, и подделать её вид можно ровно
 * теми же невидимыми метками (v4.32.378). Стоит и на чтении: записанное
 * прежним редактором чистить некому.
 */
const cleanPronouns = normalizeOwnPronouns;

const appVersion =
  Constants.expoConfig?.version ?? Constants.nativeAppVersion ?? '1.0.0';

function ProfileScreenImpl({
  did,
  pair,
  onOpenSettings,
  multiProfileEnabled,
  onOpenProfiles,
  activeProfileName,
  onDisplayNameChanged,
  onOpenChatWithPeer,
}: Props): React.ReactElement {
  // v4.32.16: gate через tabRef из Context; prop isActive удалён — React.memo bail-out.
  const tabRef = useTabRef();
  const { colors, scheme } = useTheme();
  // v4.32.540: отступ под часы — теперь дело экрана, а не оболочки (см. App.tsx).
  const insets = useSafeAreaInsets();
  // v4.32.573: постоянный идентификатор аккаунта с экрана убран. Он никуда не
  // делся и по-прежнему выводится из ключа, но человеку показывать его незачем:
  // сверяют собеседника по адресу для связи ниже, а ссылка на аккаунт нужна
  // коду — она читается через core/identity/accountRef.
  // v4.32.540: у профиля появился фон. Это тот же слой, что под перепиской, и
  // тот же пресет по умолчанию — «aurora» в тёмной теме, «daylight» в светлой.
  // Своего выбора у профиля нет умышленно: обои настраиваются у разговора,
  // где их видно за текстом; здесь фон — фирменная подложка, а не настройка,
  // и второй ручкой к тому же предмету он быть не должен.
  const profileWallpaper = useMemo(() => defaultWallpaper(scheme), [scheme]);
  const profileGround = useMemo(
    () => feedGround(colors, profileWallpaper),
    [colors, profileWallpaper],
  );
  const scaleFont = useScaledFont();
  const tabInset = useTabBarInset();
  const styles = useMemo(() => makeStyles(colors, scaleFont), [colors, scaleFont]);
  const [displayName, setDisplayName] = useState('');
  const [bio, setBio] = useState('');
  const [handle, setHandle] = useState('');
  /**
   * v4.32.547: своя бумага на официальную галочку — уже проверенная на
   * собственный DID (см. identity/ownBadge). Держим весь разбор, а не одну
   * галочку: имя из бумаги нужно и полю ввода — оно разрешает занять
   * зарезервированное имя, на которое бумага и выдана.
   */
  const [badge, setBadge] = useState<VerificationClaim | null>(null);
  const [peer, setPeer] = useState<string | null>(null);
  const [showQrModal, setShowQrModal] = useState(false);
  const [starredVisible, setStarredVisible] = useState(false);
  const [starredEntries, setStarredEntries] = useState<StarredMessageEntry[]>([]);
  /**
   * Избранное не прочиталось (v4.32.996). Без этого признака отказ чтения
   * приходил пустым списком, и окно отвечало «Нет избранных сообщений» —
   * при целых на диске отметках.
   */
  const [starredReadFailed, setStarredReadFailed] = useState(false);
  const [hasSeed, setHasSeed] = useState<SeedPresence>('asking');
  const [exportPwd, setExportPwd] = useState('');
  const [exportModal, setExportModal] = useState(false);
  const [busy, _setBusy] = useState(false);
  const [avatarUri, setAvatarUri] = useState<string | null>(null);
  const [postCount, setPostCount] = useState(0);
  const [contactCount, setContactCount] = useState(0);
  // Custom status
  const [customStatus, setCustomStatus] = useState('');
  const [callLogVisible, setCallLogVisible] = useState(false);
  const [callLogEntries, setCallLogEntries] = useState<CallLogEntry[]>(() => getCallLog());
  // v4.32.1069: пустая память значит одно из двух — звонков не было или
  // журнал не открылся. Второе служба знает с v4.32.979, а экран не спрашивал.
  const [callLogUnread, setCallLogUnread] = useState(() => callLogUnreadable());
  const callNotice = callLogNotice(callLogUnread, callLogEntries.length);
  /** v4.32.30: список контактов открывается из Профиля в модалке (VK-style «Друзья»). */
  const [contactsVisible, setContactsVisible] = useState(false);
  // Pronouns
  const [pronouns, setPronouns] = useState('');
  // Social links
  const [website, setWebsite] = useState('');
  const [twitterHandle, setTwitterHandle] = useState('');
  const [githubHandle, setGithubHandle] = useState('');
  /**
   * Подтверждены ли имена на площадках (v4.32.573). Галочка ставится не за
   * то, что имя вписано, а за то, что проверена публикация с подписью этого
   * аккаунта: иначе галочка означала бы «человек это набрал».
   */
  const [twitterVerified, setTwitterVerified] = useState(false);
  const [twitterVerificationExpires, setTwitterVerificationExpires] = useState<number | undefined>();
  const [twitterServerVerified, setTwitterServerVerified] = useState(false);
  const twitterVerificationAlive = useVerificationAlive(twitterVerificationExpires);
  const [githubVerified, setGithubVerified] = useState(false);
  // Account age
  const [accountCreatedAt, setAccountCreatedAt] = useState<number | null>(null);
  /**
   * v4.32.572: «всю информацию в своём профиле можно корректировать в
   * отдельном разделе». Шесть редакторов, живших прямо на карточке, заменил
   * один — ProfileEditModal. Он же открывается из карточки своего профиля, и
   * второго набора полей рядом нет.
   */
  const [editProfileVisible, setEditProfileVisible] = useState(false);
  /** Счётчик перечитывания: редактор сохранил — экран показывает новое. */
  const [profileReload, setProfileReload] = useState(0);
  /** Свои публикации и их архив — те же окна, что и в карточке профиля. */
  const [postsMode, setPostsMode] = useState<'wall' | 'stories' | 'archive' | null>(null);

  const shortDid = shortIdentity(did);

  /**
   * Заполненность профиля, 0–100 (v4.32.921).
   *
   * Здесь стоял второй счёт теми же семью полями, набранный отдельно от того,
   * что живёт в ownProfileEditModel и показывается в самом редакторе. Два
   * счёта одного и того же успели разойтись: ссылки экран проверял без
   * `trim`, поэтому поле из одних пробелов он считал заполненным, а редактор
   * — нет. Полоса на экране обещала на седьмую часть больше, чем показывал
   * редактор, в который по этой полосе и идут дозаполнять.
   *
   * Осталась одна разница, и она не про счёт: имя экран берёт с запасным
   * вариантом из profileManager, а редактор — только из getOwnDisplayName.
   * Это вопрос о том, какое имя считать именем профиля, и решать его надо
   * там, где имя сохраняется, а не в счётчике процентов.
   */
  const completionPct = useMemo(
    () =>
      profileCompletionPct({
        name: displayName,
        bio,
        avatar: !!avatarUri,
        handle,
        status: customStatus,
        pronouns,
        links: `${website}${twitterHandle}${githubHandle}`,
      }),
    [displayName, bio, avatarUri, handle, customStatus, pronouns, website, twitterHandle, githubHandle]
  );

  const accountAgeLabel = useMemo(() => {
    if (!accountCreatedAt) return null;
    const now = Date.now();
    const diffMs = now - accountCreatedAt;
    const days = Math.floor(diffMs / 86_400_000);
    if (days < 1) return 'Сегодня';
    if (days === 1) return '1 день';
    if (days < 30) return `${days} ${ruPlural(days, ['день', 'дня', 'дней'])}`;
    const months = Math.floor(days / 30);
    if (months < 12) return `${months} ${ruPlural(months, ['месяц', 'месяца', 'месяцев'])}`;
    const years = Math.floor(months / 12);
    return `${years} ${ruPlural(years, ['год', 'года', 'лет'])}`;
  }, [accountCreatedAt]);

  const loadDisplayName = useCallback(async (): Promise<void> => {
    const kvName = (await getOwnDisplayName()) ?? '';
    await profileManager.init();
    const ap = profileManager.getActiveProfile();
    const profileName = ap?.name?.trim();
    const initial = multiProfileEnabled
      ? profileName || kvName || ''
      : kvName || profileName || '';
    setDisplayName(initial);
  }, [multiProfileEnabled]);

  useEffect(() => {
    let alive = true;
    // v4.32.993: проверка секретных слов — своя ветка эффекта, со своей
    // ловушкой. Прежде она стояла четвёртой в общей цепочке, за походом в
    // сеть, и до ответа экран показывал «не найдены» стартовым false; а
    // бросок хранилища ключей (Keystore заперт — `readSeedRecord` такое
    // намеренно пробрасывает) оставлял это «не найдены» навсегда и обрывал
    // чтение всего остального, отчего экран выглядел как после переустановки.
    void (async () => {
      try {
        const has = await hasStoredMnemonic();
        if (alive) setHasSeed(has ? 'yes' : 'no');
      } catch (e) {
        log.warn('profile_seed_presence_unknown', { err: rawErrorText(e) });
        if (alive) setHasSeed('unknown');
      }
    })();
    void (async () => {
      const id = await ipfsId();
      if (alive) setPeer(id);
      await runSyncIfOnline();
      // v4.32.607: имена, занятые до появления справочника, лежат в реестре без
      // ключа профиля — по ним никуда не перейти. Один тихий повторный захват
      // за запуск это чинит; ошибка здесь ничего не значит для экрана.
      void republishOwnUsernameToDirectory();
      await loadDisplayName();
      const savedAvatar = await ownAvatarUri();
      if (alive && savedAvatar) setAvatarUri(savedAvatar);
      // v4.32.378: и на чтении — «О себе», набранное до этой версии, лежит в
      // базе без всякой чистки, а показывается оно здесь как есть.
      const savedBio = normalizeOwnBio(await ownFieldGet('user_bio'));
      if (alive) setBio(savedBio);
      // v4.32.375: чистится и на чтении — в базе лежат строки, набранные
      // прежним редактором в настройках: многострочные и до ста символов.
      const savedStatus = normalizeOwnStatus(await ownFieldGet('user_custom_status'));
      if (alive) setCustomStatus(savedStatus);
      const savedHandle = await getOwnUsername();
      if (alive) setHandle(savedHandle ?? '');
      const claim = await ownBadgeClaim();
      if (alive) setBadge(claim);
      const savedPronouns = cleanPronouns(await ownFieldGet('user_pronouns'));
      if (alive) setPronouns(savedPronouns);
      // Social links
      const savedWebsite = await ownFieldGet('user_website');
      const savedTwitter = await ownFieldGet('user_twitter');
      const savedGithub = await ownFieldGet('user_github');
      const savedTwitterProof = readLinkProofRecord(await ownFieldGet('user_twitter_proof'));
      const savedGithubProof = readLinkProofRecord(await ownFieldGet('user_github_proof'));
      if (alive) {
        setWebsite(savedWebsite ?? '');
        setTwitterHandle(savedTwitter ?? '');
        setGithubHandle(savedGithub ?? '');
        setTwitterVerified(!!savedTwitterProof && (savedTwitterProof.source !== 'airchat' || (savedTwitterProof.h?.toLowerCase() === savedTwitter?.toLowerCase() && (savedTwitterProof.expiresAt ?? 0) > Date.now())));
        setTwitterVerificationExpires(savedTwitterProof?.expiresAt);
        setTwitterServerVerified(savedTwitterProof?.source === 'airchat');
        setGithubVerified(!!savedGithubProof);
      }
      // Дата заведения аккаунта — записывается при первом запуске.
      //
      // v4.32.903: тремя состояниями. Прежде чтение сводило «не записано» и
      // «не прочиталось» к одному null, и после отказа базы сюда ложилась
      // сегодняшняя дата — поверх настоящей. Возраст аккаунта обнулялся
      // навсегда: «В AirChat 2 года» превращалось в «В AirChat Сегодня», и
      // вернуть прежнюю дату было уже неоткуда.
      const created = await ownFieldTryGet('account_created_at');
      if (created?.text) {
        if (alive) setAccountCreatedAt(parseInt(created.text, 10));
      } else if (created) {
        // Записи нет — первый запуск. Показываем дату, только если она легла:
        // «В AirChat Сегодня» при неудавшейся записи означало бы отсчёт,
        // который никто не начал.
        const now = Date.now();
        if ((await ownFieldSet('account_created_at', String(now))) && alive) setAccountCreatedAt(now);
      }
      // created === null — база не ответила. Ничего не пишем и ничего не
      // показываем: строка про возраст просто не появится до следующего раза.
      const [posts, contacts] = await Promise.all([
        loadFeedPosts(200, 0),
        listContactsRead(),
      ]);
      if (alive) {
        // v4.32.528: чтение не удалось — счётчик публикаций не трогаем. Ноль
        // здесь был бы неправдой: человек увидел бы «0 публикаций» вместо
        // прежнего числа только потому, что база была занята.
        if (posts !== null) setPostCount(posts.filter((p) => p.authorDid === did).length);
        // v4.32.32: one-off migration — если в БД остался self-contact от v4.32.30
        // (когда ChatScreen auto-добавлял «Сохранённые сообщения»), удаляем физически.
        const mine = pair ? Buffer.from(pair.publicKey).toString('base64') : null;
        // v4.32.999: то же самое, что строкой выше про публикации, и ровно по
        // той же причине. Книгу читал гасящий вход, и её сбой приезжал сюда
        // пустым списком: карточка «Контакты» показывала 0 при целой книге на
        // диске. Заодно чистка self-контакта ниже искала его в пустоте и
        // всякий раз решала, что чистить нечего.
        if (contacts !== null) {
          if (mine && contacts.some((c) => c.peerPublicKey === mine)) {
            try { await deleteContact(mine); } catch { /* ignore */ }
          }
          const realContacts = mine ? contacts.filter((c) => c.peerPublicKey !== mine) : contacts;
          setContactCount(realContacts.length);
        }
      }
    })();
    return () => {
      alive = false;
    };
    // `profileReload` в списке умышленно: редактор профиля — отдельное окно,
    // и после его «Сохранить» экран обязан перечитать поля, а не показывать
    // то, что прочитал при открытии вкладки.
  }, [loadDisplayName, pair, did, profileReload]);

  useEffect(() => {
    void loadDisplayName();
  }, [activeProfileName, loadDisplayName]);

  // Subscribe to call log updates — v4.32.16: подписка 1 раз, gate через tabRef.
  useEffect(() => {
    const unsub = subscribeCallLog((log) => {
      if (tabRef.current !== 'profile') return;
      setCallLogEntries(log);
      setCallLogUnread(callLogUnreadable());
    });
    return unsub;
  }, [tabRef]);

  // v4.32.32: live-обновление счётчика контактов при add/rename/delete.
  // Без этого контактов можно добавить в модалке, закрыть её, а цифра в карточке
  // «Контакты» на Профиле останется старой до перезагрузки вкладки.
  useEffect(() => {
    // v4.32.189 (Round-19 #6): alive guard — listContacts resolves after
    // unmount on fast nav, triggering setContactCount on an unmounted
    // component (RN warns and on strict mode is reproducible).
    let alive = true;
    const unsub = subscribeContactsChanged(() => {
      void listContactsRead().then((contacts) => {
        if (!alive || contacts === null) return;
        const mine = pair ? Buffer.from(pair.publicKey).toString('base64') : null;
        const realContacts = mine ? contacts.filter((c) => c.peerPublicKey !== mine) : contacts;
        setContactCount(realContacts.length);
      });
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [pair]);

  /**
   * v4.32.247: разослать профиль контактам личными сообщениями — единственный
   * путь, который работает на телефоне (IPFS выключен). Сначала отметка
   * «профиль изменён»: по ней получатель отличает новую версию от старой,
   * а отправка идёт по одному разу на версию.
   */
  const publishProfileToContacts = async (): Promise<void> => {
    try {
      await markProfileChanged();
      await broadcastMyProfile();
    } catch {
      /* офлайн — разошлётся при следующем запуске */
    }
  };

  /**
   * v4.32.572: сохранение имени, юзернейма, «О себе», местоимений, статуса и
   * ссылок отсюда ушло целиком — в ProfileEditModal. Держать те же шесть
   * функций и здесь значило бы держать два набора правил на одни и те же поля.
   */
  /**
   * v4.32.606: наружу уходит ссылка на профиль, а не голый DID.
   *
   * Голый `did:key:z…` понимало ровно одно поле во всём мире — «Новый контакт»
   * в этом же приложении. Человек, которому его прислали, видел строку, не
   * похожую ни на что, и должен был догадаться, куда её вставить. Ссылка тем и
   * лучше, что она открывается: с приложением — этим профилем, без него —
   * страницей, где приложение предлагают поставить. Ключ внутри ссылки тот же
   * самый, так что «Новый контакт» принимает обе записи (см. parseContactId).
   */
  const copyDid = async (): Promise<void> => {
    // v4.32.837: отказ буфера больше не пропадает. `useAsyncButton`, через
    // который эта кнопка нажимается, ловит отказ в `console.warn` — то есть
    // в никуда: подтверждение стоит после `await` и не показывалось, но и
    // «не скопировано» человек не слышал. Образец — `UserProfilePeek`.
    try {
      await Clipboard.setStringAsync(buildContactLink(did).web);
      showSuccess(COPIED_LINK);
    } catch {
      showError(COPY_FAILED);
    }
  };

  const pickAvatar = async (): Promise<void> => {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('AirChat', 'Нужен доступ к галерее для выбора фото профиля.');
      return;
    }
    // v4.32.54: quality:1 + exif:false избегает NoSuchMethodError в CompressionImageExporter.
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      allowsEditing: true,
      aspect: [1, 1],
      quality: 1,
      exif: false,
    });
    if (result.canceled || !result.assets[0]) return;
    const rawUri = result.assets[0].uri;
    if (!rawUri || typeof rawUri !== 'string') {
      Alert.alert('AirChat', 'Не удалось получить изображение');
      return;
    }
    // v4.32.175: resize до 512×512 + jpeg 85% (OOM guard).
    // v4.32.180 (Round-10 #9): on manipulateAsync failure (HEIC on old Android
    // OEMs, content:// URI from PHPicker), don't silently keep transient URI —
    // it's unreadable after app restart. Show error and bail.
    // Also copy the resized JPEG to app-scoped dir so stable across reinstalls.
    let resizedUri: string;
    try {
      const { manipulateAsync, SaveFormat } = await import('expo-image-manipulator');
      const resized = await manipulateAsync(rawUri, [{ resize: { width: 512 } }], { compress: 0.85, format: SaveFormat.JPEG });
      resizedUri = resized.uri;
    } catch (e) {
      console.warn('avatar_resize_failed', e);
      Alert.alert('AirChat', 'Не удалось обработать изображение (неподдерживаемый формат?)');
      return;
    }
    // v4.32.556: копия файла, удаление прежнего и запись в базу — в
    // identity/ownAvatar одним куском. Экран этого знать не должен: правило
    // «что именно считается сохранённой фотографией» одно и на показ, и на
    // рассылку карточки, и на уборку осиротевших файлов.
    //
    // v4.32.309: сохранение могло не лечь (нет ключа шифрования, нет места), а
    // экран отвечал «Фото профиля обновлено» — и при следующем открытии
    // возвращался прежний кружок с буквой, будто человеку показалось.
    const finalUri = await saveOwnAvatar(resizedUri);
    if (!finalUri) {
      Alert.alert('AirChat', 'Не удалось сохранить фото профиля');
      return;
    }
    setAvatarUri(finalUri);
    // v4.32.565: реестр лиц слушает изменение контактов, а своё фото не
    // контакт — без явного обновления новый снимок остался бы виден только
    // здесь, а в ленте и в переписке до перезапуска висел бы прежний.
    void refreshAvatarTable();
    // v4.32.247: до этой версии фото профиля вообще никуда не уходило —
    // контакты всегда видели кружок с буквой.
    void publishProfileToContacts();
    showSuccess('Фото профиля обновлено');
  };

  const runExport = async (): Promise<void> => {
    if (!exportPwd.trim() || exportPwd.length < 8) {
      Alert.alert('AirChat', 'Пароль не короче 8 символов.');
      return;
    }
    try {
      const json = await exportEncryptedBackup(exportPwd);
      setExportModal(false);
      setExportPwd('');
      await Share.share({ message: json, title: 'Резервная копия AirChat' });
    } catch (e) {
      Alert.alert('AirChat', userErrorText(e, 'Не удалось создать резервную копию'));
    }
  };

  // ── useAsyncButton wrappers — prevent double-tap on async actions ────────────
  const copyDidBtn = useAsyncButton(copyDid, { throttleMs: 300 });
  const pickAvatarBtn = useAsyncButton(pickAvatar, { throttleMs: 300 });
  const runExportBtn = useAsyncButton(runExport, { throttleMs: 300 });

  return (
    <SafeScreen edges={['left', 'right']} style={{ flex: 1, backgroundColor: colors.background }}>
      <WallpaperBackground wallpaper={profileWallpaper} ground={profileGround.ground} />
      {/* Лента профиля прозрачна — иначе фон под ней не виден; карточки внутри
          и так залиты своими поверхностями. Отступ под часы уходит в
          contentContainer, а не в контейнер: скроллу нужно уезжать ПОД полосу,
          а не начинаться под ней. */}
      <ScrollView style={[styles.container, { backgroundColor: 'transparent' }]} contentContainerStyle={[styles.content, { paddingTop: insets.top + 16, paddingBottom: tabInset + 40 }]} testID="profile_screen">
        <LoadingOverlay visible={busy} message="Обработка…" />

        {multiProfileEnabled && onOpenProfiles ? (
          <View style={styles.profileSwitchGlass}>
          <AppPressable style={styles.profileSwitchCard} onPress={onOpenProfiles}>
            <Ionicons name="person-circle" size={44} color={colors.accent} />
            <View style={styles.profileSwitchBody}>
              <Text style={styles.profileSwitchLabel}>Активный профиль</Text>
              <Text style={styles.profileSwitchName}>{activeProfileName ?? 'Профиль'}</Text>
              <Text style={styles.profileSwitchHint}>Нажмите, чтобы сменить или добавить</Text>
            </View>
            <Ionicons name="chevron-down" size={22} color={colors.textMuted} />
          </AppPressable>
          </View>
        ) : null}

        <View style={styles.avatarSection}>
          <AppPressable
            accessibilityRole="button"
            style={styles.avatarCircle}
            onPress={pickAvatarBtn.onPress}
            testID="avatar_picker"
            accessibilityLabel="Изменить фото профиля"
          >
            {avatarUri ? (
              <Image source={{ uri: avatarUri }} style={styles.avatarImage} />
            ) : (
              <Ionicons name="person" size={48} color={colors.accent} />
            )}
            <View style={styles.avatarEditBadge}>
              <Ionicons name="camera" size={14} color={primaryInk(colors).text} />
            </View>
          </AppPressable>
          {/* v4.32.572: карандашей на карточке больше нет. Всё, что тут
              видно, правится в одном месте — кнопкой «Редактировать профиль»
              ниже. Раньше имя, юзернейм, местоимения, «О себе», статус и
              ссылки правились шестью разными способами, и человек, зашедший
              «поправить профиль», правил то, на что случайно нажал. */}
          <Text style={styles.username} testID="profile_display_name">
            {displayName || 'Без имени'}
          </Text>
          <View style={styles.handleRow}>
            <Text style={handle ? styles.handleText : styles.handlePlaceholder}>
              {handle ? `@${handle}` : 'Юзернейм не занят'}
            </Text>
            {/* Галочка показывается только при совпадении имени с бумагой:
                переименовавшийся аккаунт контакты видят без неё, и он должен
                видеть себя так же — иначе он об этом не узнает. */}
            {badge && badge.username === handle ? (
              <VerifiedMark size={15} expiresAt={badge?.expiresAt} label="Официальный аккаунт" />
            ) : null}
          </View>

          {/* v4.32.914: было «Ваш адрес для связи». Пустой список контактов
              на соседнем экране говорит буквально: «попросите друга открыть
              «Профиль» → «Мой QR-код», отсканируйте код или вставьте его ID»,
              — и присылает человека на этот экран искать ID, которого здесь
              не было ни одного. То же слово стоит на приёмной стороне
              («Ссылка или ID контакта») и в подтверждении копирования («ID
              скопирован», v4.32.469). «Адрес» оставлен группам: у группы
              публичный адрес — это другая вещь, и она правда адрес. */}
          <Text style={styles.userIdLabel}>Ваш ID</Text>
          {/* v4.32.602: QR-код стоит вплотную к «скопировать». Это две руки
              одного действия — отдать свой адрес человеку рядом: кому-то удобнее
              переслать строку, кому-то навести камеру. Пока QR жил отдельной
              карточкой ниже, связь между ним и адресом приходилось угадывать. */}
          <View style={styles.userIdRow}>
            <AppPressable accessibilityRole="button" style={styles.userIdBox} onPress={copyDidBtn.onPress} testID="user_did">
              <Text style={styles.userIdText} numberOfLines={1}>
                {shortDid}
              </Text>
              <Ionicons name="copy-outline" size={18} color={colors.textSecondary} />
            </AppPressable>
            <AppPressable
              style={styles.userIdQrBtn}
              onPress={() => setShowQrModal(true)}
              testID="btn_my_qr"
              accessibilityRole="button"
              accessibilityLabel="Мой QR-код"
            >
              <Ionicons name="qr-code" size={20} color={colors.accent} />
            </AppPressable>
          </View>
          <Text style={styles.userIdHint}>Нажмите, чтобы скопировать, или покажите QR-код — друг добавит вас, не набирая ID вручную.</Text>
        </View>

        {/* «О себе»: подчёркнутым рисуется РОВНО то, что дверь согласна
            открыть — решение одно и принимается один раз, иначе можно
            подчеркнуть ссылку, по которой ничего не будет (v4.32.420). */}
        {bio ? (
          <View style={styles.bioSection}>
            <Text style={styles.bioText}>
              {splitBioParts(bio).map((part, idx) => {
                const href = safeExternalUrl(part);
                return href ? (
                  <Text
                    key={idx}
                    style={{ color: colors.accent, textDecorationLine: 'underline' }}
                    onPress={() => openExternal(href, 'profile_bio')}
                  >
                    {part}
                  </Text>
                ) : (
                  <Text key={idx}>{part}</Text>
                );
              })}
            </Text>
          </View>
        ) : null}

        {customStatus ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, paddingVertical: 10, gap: 10 }}>
            <Text style={{ fontSize: scaleFont(20) }}>{customStatus.match(/^\p{Emoji}/u)?.[0] ?? '💬'}</Text>
            <Text style={{ color: colors.text, fontSize: scaleFont(14), flex: 1 }}>{customStatus}</Text>
          </View>
        ) : null}

        {website || twitterHandle || githubHandle ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, paddingVertical: 8, gap: 10 }}>
            <Ionicons name="link-outline" size={18} color={colors.textMuted} />
            <View style={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {website ? (
                <AppPressable accessibilityRole="link" onPress={() => openTypedExternal(website, 'profile_site')}>
                  <Text style={{ color: colors.accent, fontSize: scaleFont(13) }} numberOfLines={1}>{website.replace(/^https?:\/\//, '')}</Text>
                </AppPressable>
              ) : null}
              {twitterHandle && /^[A-Za-z0-9_]{1,15}$/.test(twitterHandle) ? (
                <AppPressable
                  accessibilityRole="link"
                  accessibilityLabel={`X: @${twitterHandle}${twitterVerified && twitterVerificationAlive && twitterServerVerified ? ', подтверждено AirChat' : ''}`}
                  onPress={() => openExternal(`https://x.com/${twitterHandle}`, 'profile_twitter')}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}
                >
                  <FontAwesome6 name="x-twitter" size={13} color={colors.text} />
                  <Text style={{ color: colors.text, fontSize: scaleFont(13) }}>@{twitterHandle}</Text>
                  {twitterVerified && twitterVerificationAlive ? <Ionicons name="checkmark-circle" size={13} color={colors.success} /> : null}
                </AppPressable>
              ) : null}
              {githubHandle && /^[A-Za-z0-9-]{1,39}$/.test(githubHandle) ? (
                <AppPressable
                  accessibilityRole="link"
                  onPress={() => openExternal(`https://github.com/${githubHandle}`, 'profile_github')}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}
                >
                  <Ionicons name="logo-github" size={14} color={colors.text} />
                  <Text style={{ color: colors.text, fontSize: scaleFont(13) }}>{githubHandle}</Text>
                  {githubVerified ? <Ionicons name="checkmark-circle" size={13} color={colors.success} /> : null}
                </AppPressable>
              ) : null}
            </View>
          </View>
        ) : null}

        {/* Отдельный раздел, о котором просили: одна дверь ко всем полям. */}
        <GlassSurface variant="regular" style={styles.editProfileGlass} wash>
          <AppPressable
            style={styles.editProfileRow}
            onPress={() => setEditProfileVisible(true)}
            testID="btn_edit_profile"
            accessibilityRole="button"
            accessibilityLabel="Редактировать профиль"
          >
            <Ionicons name="create-outline" size={20} color={colors.accent} />
            <Text style={styles.editProfileText}>Редактировать профиль</Text>
            <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
          </AppPressable>
        </GlassSurface>

        {/* Profile completion bar */}
        {completionPct < 100 ? (
          <View style={{ marginHorizontal: 20, marginBottom: 12 }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 4 }}>
              <Text style={{ color: colors.textMuted, fontSize: scaleFont(12) }}>Заполненность профиля</Text>
              <Text style={{ color: colors.accent, fontSize: scaleFont(12), fontWeight: '700' }}>{completionPct}%</Text>
            </View>
            <View style={{ height: 4, backgroundColor: colors.border, borderRadius: 2, overflow: 'hidden' }}>
              <View style={{ height: 4, width: `${completionPct}%`, backgroundColor: colors.primary, borderRadius: 2 }} />
            </View>
          </View>
        ) : null}

        {/* v4.32.572: «плашки публикации, архив публикаций, избранное по
            горизонтали». Полоса, а не три строки списка: это то, ради чего на
            свой профиль и заходят, и вбок они занимают один экран вместо трёх
            прокруток. Плашки — заливка и волосяная рамка, не вложенное стекло:
            десяток размытий друг на друге стоит кадров и мутит надписи.
            575: «Публикации» разошлись на «Стену» и «Истории» — живут они
            по-разному: стена остаётся, истории гаснут через сутки. Порядок
            тот же, что и в карточке чужого профиля, и архив так же последний. */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.stripBox}
          contentContainerStyle={styles.strip}
        >
          {([
            { id: 'wall', label: 'Стена', icon: 'albums-outline', hint: postCount > 0 ? String(postCount) : null, onPress: () => setPostsMode('wall') },
            { id: 'stories', label: 'Истории', icon: 'aperture-outline', hint: null, onPress: () => setPostsMode('stories') },
            {
              id: 'starred',
              label: 'Избранное',
              icon: 'star-outline',
              hint: null,
              onPress: () => {
                const pid = profileManager.getActiveProfile()?.id ?? 1;
                void listStarredMessagesRead(pid).then((entries) => {
                  setStarredReadFailed(entries === null);
                  if (entries !== null) setStarredEntries(entries);
                  setStarredVisible(true);
                });
              },
            },
            { id: 'contacts', label: 'Контакты', icon: 'people-outline', hint: contactCount > 0 ? String(contactCount) : null, onPress: () => setContactsVisible(true) },
            { id: 'archive', label: 'Архив публикаций', icon: 'archive-outline', hint: null, onPress: () => setPostsMode('archive') },
          ] as const).map((pl) => (
            <AppPressable
              key={pl.id}
              style={styles.plaque}
              onPress={pl.onPress}
              testID={`profile_plaque_${pl.id}`}
              accessibilityRole="button"
              accessibilityLabel={pl.label}
            >
              <Ionicons name={pl.icon} size={24} color={colors.accent} />
              <Text style={styles.plaqueLabel} numberOfLines={2}>{pl.label}</Text>
              {pl.hint ? <Text style={styles.plaqueHint}>{pl.hint}</Text> : null}
            </AppPressable>
          ))}
        </ScrollView>

        {accountAgeLabel ? (
          <View style={{ alignItems: 'center', marginBottom: 8 }}>
            <Text style={{ color: colors.textMuted, fontSize: scaleFont(12) }}>В AirChat {accountAgeLabel}</Text>
          </View>
        ) : null}

        <AppPressable accessibilityRole="button" style={styles.exportBtn} onPress={() => setExportModal(true)} testID="btn_export_backup">
          <Ionicons name="archive-outline" size={20} color={colors.text} style={{ marginRight: 8 }} />
          <Text style={styles.exportBtnText}>Сохранить зашифрованную копию</Text>
        </AppPressable>
        {seedWarningText(hasSeed) ? (
          <Text style={styles.warn}>{seedWarningText(hasSeed)}</Text>
        ) : null}

        {peer ? (
          <View style={styles.techBox}>
            <Text style={styles.techLabel}>Распределённое хранилище</Text>
            <Text style={styles.techHint}>Служебный идентификатор узла (для справки)</Text>
            <Text style={styles.techMono} numberOfLines={2}>
              {peer}
            </Text>
          </View>
        ) : null}

        <Text style={styles.sectionTitle}>Ещё</Text>
        {/* v4.32.602: журнал звонков — редкая справка, а не быстрое действие.
            В сетке он занимал четверть экрана рядом с «поделиться собой»; здесь
            он стоит там, где его и ищут, — в списке разделов. */}
        <AppPressable
          style={styles.settingRow}
          onPress={() => {
            // v4.32.620: подписка выше отбрасывает обновления, пока открыта не
            // вкладка «Профиль», а subscribeCallLog не переигрывает снимок при
            // подписке — значит список замирал на том, что было в момент
            // первого монтирования вкладки. Пропущенный звонок, случившийся в
            // «Чатах», не появлялся до перезапуска приложения. Читаем журнал
            // заново ровно там, где его собираются смотреть.
            setCallLogEntries(getCallLog());
            setCallLogUnread(callLogUnreadable());
            setCallLogVisible(true);
          }}
          testID="btn_call_log"
        >
          <Ionicons name="call-outline" size={22} color={colors.text} />
          <Text style={styles.settingText}>Звонки</Text>
          <Ionicons name="chevron-forward" size={20} color={colors.textMuted} />
        </AppPressable>
        {onOpenSettings ? (
          <AppPressable style={styles.settingRow} onPress={onOpenSettings}>
            <Ionicons name="settings-outline" size={22} color={colors.text} />
            <Text style={styles.settingText}>Настройки приложения</Text>
            <Ionicons name="chevron-forward" size={20} color={colors.textMuted} />
          </AppPressable>
        ) : null}

        <View style={styles.infoSection}>
          <Text style={styles.version}>AirChat · версия {appVersion}</Text>
          <Text style={styles.infoText}>
            Сообщения шифруются на устройстве. Прочитать их могут только участники чата.
          </Text>
          {/* v4.32.594: одной строки про шифрование уже мало. Аккаунт уехал на
              сервер, и человек должен знать это отсюда, а не догадываться по
              тому, что переписка сама появилась на втором телефоне.
              v4.32.723: но только если хранилище в сборке задано — иначе эта
              строка обещает синхронизацию, которой нет, и человек узнаёт об
              этом уже после переустановки. См. isCloudVaultConfigured. */}
          <Text style={styles.infoText}>
            {isCloudVaultConfigured()
              ? 'Аккаунт хранится на сервере в зашифрованном виде и открывается на других ваших устройствах.'
              : 'Аккаунт хранится только на этом телефоне: синхронизации с другими устройствами в этой версии приложения нет.'}
          </Text>
          {/* v4.32.528: в браузере эта строка была неправдой. Wi-Fi LAN держится
              на слушающем сокете и mDNS — странице не дают ни того, ни другого,
              то есть «обнаруживаются автоматически» обещало то, чего не будет
              никогда. Обещание, которое платформа не может сдержать, хуже
              молчания: пользователь ждёт собеседника и считает виноватым себя.
              См. platformCapabilities. */}
          {LOCAL_RADIO_TRANSPORTS_AVAILABLE ? (
            <Text style={styles.infoText}>Собеседники в локальной сети обнаруживаются автоматически по Wi-Fi LAN.</Text>
          ) : null}
        </View>

        <Modal visible={showQrModal} transparent animationType="fade" onRequestClose={() => setShowQrModal(false)}>
          <View style={styles.modalBg}>
            <View style={styles.modalBox}>
              <Text style={styles.modalTitle}>Ваш QR-код</Text>
              <View style={styles.qrWrap}>
                <BrandedQr value={buildContactLink(did).web} size={200} />
              </View>
              <Text style={styles.modalHint}>Друг может отсканировать код — или открыть вашу ссылку. Её же можно вставить у себя: «Профиль» → «Контакты» → «Новый контакт»</Text>
              {/* v4.32.31: прямая кнопка — чтобы человек мог скинуть себя в любой
                  мессенджер, а получатель вставил у себя в «Новый контакт».
                  v4.32.724: в буфер с v4.32.606 уезжает ссылка, а надпись до сих
                  пор говорила «Копировать ID» — и всплывающее подтверждение
                  сразу же возражало ей «Ссылка скопирована». */}
              <AppPressable
                style={styles.btn}
                onPress={() => {
                  runGuardedOp(async () => {
                    await Clipboard.setStringAsync(buildContactLink(did).web);
                    showSuccess(COPIED_LINK);
                  }, COPY_FAILED, 'ui_profile_copy_link_failed');
                }}
              >
                <Text style={styles.btnText}>{COPY_LINK_ACTION}</Text>
              </AppPressable>
              <AppPressable
                style={styles.linkBtn}
                onPress={() => {
                  void Share.share({ message: `Добавь меня в AirChat:\n${buildContactLink(did).web}` });
                }}
                accessibilityRole="button"
              >
                <Text style={styles.linkText}>Поделиться…</Text>
              </AppPressable>
              <AppPressable style={styles.linkBtn} onPress={() => setShowQrModal(false)} accessibilityRole="button">
                <Text style={styles.linkText}>Закрыть</Text>
              </AppPressable>
            </View>
          </View>
        </Modal>

        {/* v4.32.30: VK-style список контактов в fullscreen-модалке. Вместо ContactsScreen
             в скрытом табе — теперь прямо из Профиля. */}
        <Modal
          visible={contactsVisible}
          animationType="slide"
          onRequestClose={() => setContactsVisible(false)}
          presentationStyle="overFullScreen"
        >
          <SafeScreen edges={['top']} style={{ flex: 1, backgroundColor: colors.background }}>
            <View style={{
              flexDirection: 'row',
              alignItems: 'center',
              paddingHorizontal: 12,
              paddingVertical: 10,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderColor: colors.border,
              backgroundColor: colors.surface,
            }}>
              <AppPressable accessibilityRole="button" accessibilityLabel="Назад" onPress={() => setContactsVisible(false)} hitSlop={12} style={{ paddingRight: 10 }}>
                <Ionicons name="chevron-back" size={26} color={colors.text} />
              </AppPressable>
              <Text style={{ fontSize: scaleFont(18), fontWeight: '700', color: colors.text, flex: 1 }}>
                Контакты
              </Text>
            </View>
            <ContactsScreen
              pair={pair}
              myDid={did}
              onOpenChatWithPeer={(peer) => {
                // Сначала закрываем модалку, потом через rAF переключаем таб,
                // чтобы анимация закрытия не ломалась сменой tab state.
                setContactsVisible(false);
                requestAnimationFrame(() => {
                  onOpenChatWithPeer?.(peer);
                });
              }}
            />
          </SafeScreen>
        </Modal>

        {/* Starred messages modal */}
        <Modal visible={starredVisible} transparent animationType="slide" onRequestClose={() => setStarredVisible(false)}>
          <View style={{ flex: 1, backgroundColor: scrim.modal }}>
            <AppPressable accessibilityRole="button" accessibilityLabel="Закрыть" style={{ flex: 1 }} onPress={() => setStarredVisible(false)} />
            <View style={{ borderTopLeftRadius: 18, borderTopRightRadius: 18, backgroundColor: colors.surface, maxHeight: '80%' }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>
                <Ionicons name="star" size={18} color={colors.star} style={{ marginRight: 10 }} />
                <Text style={{ fontSize: scaleFont(17), fontWeight: '700', color: colors.text, flex: 1 }}>Избранные сообщения</Text>
                <AppPressable accessibilityRole="button" accessibilityLabel="Закрыть" onPress={() => setStarredVisible(false)} hitSlop={8}>
                  <Ionicons name="close" size={22} color={colors.textMuted} />
                </AppPressable>
              </View>
              <ScrollView contentContainerStyle={{ paddingBottom: 32 }}>
                {starredEntries.length === 0 ? (
                  <Text style={{ textAlign: 'center', marginTop: 40, color: colors.textMuted, fontSize: scaleFont(15) }}>
                    {starredReadFailed
                      ? `${UNREADABLE_STARRED_TEXT}. Отметки на месте — откройте список заново.`
                      : 'Нет избранных сообщений'}
                  </Text>
                ) : starredEntries.map((entry) => (
                  <View key={entry.message.id} style={{ paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 4 }}>
                      <Ionicons name="star" size={12} color={colors.star} style={{ marginRight: 6 }} />
                      <Text style={{ color: colors.accent, fontSize: scaleFont(12), fontWeight: '600', flex: 1 }} numberOfLines={1}>
                        {entry.kind === 'group' ? '👥 ' : ''}{entry.contextName}
                      </Text>
                      <Text style={{ color: colors.textMuted, fontSize: scaleFont(font.xs) }}>
                        {dayMonthShort(entry.message.createdAt)}
                      </Text>
                    </View>
                    <Text
                      style={
                        isUnreadableMessage(entry.message)
                          ? { color: colors.textMuted, fontSize: scaleFont(14), fontStyle: 'italic' }
                          : { color: colors.text, fontSize: scaleFont(14) }
                      }
                      numberOfLines={4}
                    >{isUnreadableMessage(entry.message) ? UNREADABLE_MESSAGE_TEXT : entry.message.text}</Text>
                    <AppPressable
                      onPress={() => {
                        // v4.32.812: обе записи бросают, а `.catch` тут не было —
                        // отказ базы уходил в необработанный промис, строка
                        // оставалась в списке, и почему она осталась, человек не
                        // узнавал. Избранное он чистит ровно затем, чтобы эта
                        // переписка не лежала на виду в отдельном окне.
                        const id = entry.message.id;
                        const unstar = entry.kind === 'chat' ? setMessageStarred(id, false) : setGroupMessageStarred(id, false);
                        void unstar
                          .then(() => setStarredEntries((prev) => prev.filter((e) => e.message.id !== id)))
                          .catch(() => Alert.alert('Избранное', 'Не удалось убрать: хранилище занято. Попробуйте ещё раз.'));
                      }}
                      style={{ marginTop: 6 }}
                      accessibilityRole="button"
                    >
                      <Text style={{ color: colors.textMuted, fontSize: scaleFont(12) }}>Убрать из избранного</Text>
                    </AppPressable>
                  </View>
                ))}
              </ScrollView>
            </View>
          </View>
        </Modal>

        {/* Call history modal */}
        <Modal visible={callLogVisible} transparent animationType="slide" onRequestClose={() => setCallLogVisible(false)}>
          <View style={{ flex: 1, backgroundColor: scrim.modal }}>
            <AppPressable accessibilityRole="button" accessibilityLabel="Закрыть" style={{ flex: 1 }} onPress={() => setCallLogVisible(false)} />
            <View style={{ borderTopLeftRadius: 18, borderTopRightRadius: 18, backgroundColor: colors.surface, maxHeight: '75%' }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>
                <Ionicons name="call" size={18} color={colors.accent} style={{ marginRight: 10 }} />
                <Text style={{ fontSize: scaleFont(17), fontWeight: '700', color: colors.text, flex: 1 }}>История звонков</Text>
                {callLogEntries.length > 0 ? (
                  <AppPressable hitSlop={8} onPress={() => {
                    // v4.32.800: пустой список ставим только если журнал
                    // действительно стёрт. Иначе служба вернула его в память и
                    // на экран — а человеку надо сказать словами, иначе он
                    // уйдёт уверенным, что метаданные звонков удалены.
                    void clearCallLog().then((ok) => {
                      if (ok) setCallLogEntries([]);
                      else Alert.alert('История звонков', 'Не удалось очистить: хранилище занято. Попробуйте ещё раз.');
                    });
                  }} style={{ marginRight: 12 }}
                  accessibilityRole="button">
                    <Text style={{ color: colors.error, fontSize: scaleFont(13) }}>Очистить</Text>
                  </AppPressable>
                ) : null}
                <AppPressable accessibilityRole="button" accessibilityLabel="Закрыть" onPress={() => setCallLogVisible(false)} hitSlop={8}>
                  <Ionicons name="close" size={22} color={colors.textMuted} />
                </AppPressable>
              </View>
              <ScrollView contentContainerStyle={{ paddingBottom: 32 }}>
                {/* v4.32.1069: прежний журнал не поднялся, а строки этого
                    запуска на месте — сказать надо над ними, иначе короткий
                    список читается как вся история. */}
                {callNotice === 'unread_shown' ? (
                  <Text
                    style={{ color: colors.warning, fontSize: scaleFont(13), paddingHorizontal: 16, paddingTop: 12 }}
                    testID="call_log_unread_shown"
                  >
                    {CALL_LOG_UNREAD_SHOWN}
                  </Text>
                ) : null}
                {callLogEntries.length === 0 ? (
                  <View style={{ alignItems: 'center', paddingVertical: 40 }}>
                    <Ionicons name="call-outline" size={44} color={colors.textMuted} />
                    <Text style={{ color: colors.textMuted, fontSize: scaleFont(15), marginTop: 12 }}>
                      {callNotice === 'unread_empty' ? CALL_LOG_UNREAD_TITLE : CALL_LOG_EMPTY_TITLE}
                    </Text>
                    {callNotice === 'unread_empty' ? (
                      <>
                        <Text
                          style={{ color: colors.warning, fontSize: scaleFont(13), marginTop: 8, paddingHorizontal: 24, textAlign: 'center' }}
                          testID="call_log_unread_empty"
                        >
                          {CALL_LOG_UNREAD_EMPTY}
                        </Text>
                        <AppPressable
                          style={{ marginTop: 12, paddingHorizontal: 16, paddingVertical: 8 }}
                          onPress={() => {
                            // Показывать нечего — перечитывание ничего не уносит.
                            void reloadCallLog().then((ok) => {
                              setCallLogEntries(getCallLog());
                              setCallLogUnread(!ok);
                            });
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={CALL_LOG_RETRY}
                          testID="call_log_unread_retry"
                        >
                          <Text style={{ color: colors.accent, fontSize: scaleFont(15), fontWeight: '600' }}>{CALL_LOG_RETRY}</Text>
                        </AppPressable>
                      </>
                    ) : null}
                  </View>
                ) : callLogEntries.map((entry) => {
                  const isOut = entry.direction === 'outgoing';
                  const isMissed = entry.outcome === 'missed';
                  // v4.32.393: пропущенный и входящий звонок — те же «ошибка» и
                  // «успех», что и везде, а не второй красный с зелёным.
                  const iconColor = isMissed ? colors.error : isOut ? colors.accent : colors.success;
                  const iconName = isOut ? 'arrow-up' : 'arrow-down';
                  /**
                   * v4.32.441: подпись по исходу, а не по длительности. Разговор
                   * короче секунды давал durationMs === 0 — и состоявшийся звонок
                   * подписывался «Отклонён». А несостоявшийся исходящий назывался
                   * «Пропущен», хотя пропустить собственный звонок нельзя.
                   */
                  // v4.32.745: «не соединились» — свой исход. Трубку сняли, а
                  // звук не пошёл: подписать это «Нет ответа» значило бы
                  // обвинить собеседника в том, чего он не делал.
                  const durationStr = entry.outcome === 'answered'
                    ? formatSpokenDuration(entry.durationMs ?? 0)
                    : entry.outcome === 'failed'
                      ? 'Не соединились'
                      : isMissed
                        ? (isOut ? 'Нет ответа' : 'Пропущен')
                        : 'Отклонён';
                  const dateStr = dayMonthShortTime(entry.startedAt);
                  return (
                    <View key={entry.id} style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>
                      <View style={{ ...avatarShape(40), backgroundColor: colors.surfaceHigh, alignItems: 'center', justifyContent: 'center', marginRight: 12 }}>
                        <Ionicons name={entry.isVideo ? 'videocam' : 'call'} size={20} color={colors.text} />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={{ color: isMissed ? colors.error : colors.text, fontWeight: '600', fontSize: scaleFont(15) }} numberOfLines={1}>{entry.peerName}</Text>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2 }}>
                          <Ionicons name={iconName as 'arrow-up' | 'arrow-down'} size={12} color={iconColor} />
                          <Text style={{ color: iconColor, fontSize: scaleFont(12) }}>{durationStr}</Text>
                        </View>
                      </View>
                      <Text style={{ color: colors.textMuted, fontSize: scaleFont(12) }}>{dateStr}</Text>
                    </View>
                  );
                })}
              </ScrollView>
            </View>
          </View>
        </Modal>

        <Modal visible={exportModal} transparent animationType="fade" onRequestClose={() => setExportModal(false)}>
          {/* v4.32.102 K.8: внутри Modal на Android нужно behavior="padding" (height не работает с flex:1 sheet) */}
          <KeyboardAvoidingView
            style={styles.exportKav}
            behavior="padding"
            keyboardVerticalOffset={0}
          >
            <ScrollView
              style={styles.exportScroll}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.exportModalScroll}
              showsVerticalScrollIndicator={false}
            >
              <View style={styles.modalBox} testID="export_backup_modal">
                <Text style={styles.modalTitle}>Пароль для файла копии</Text>
                <TextInput
                  style={styles.input}
                  secureTextEntry
                  value={exportPwd}
                  onChangeText={setExportPwd}
                  placeholder="минимум 8 символов"
                  placeholderTextColor={colors.textMuted}
                  testID="export_password_input"
                />
                {/* v4.32.376: копия молчала о том, как ею пользоваться, — а
                    загрузить её до этой версии было и правда некуда. */}
                <Text style={{ color: colors.textMuted, fontSize: scaleFont(12), marginBottom: 12 }}>
                  Копию вставляют в поле восстановления при первом запуске приложения. Пароль не
                  хранится нигде: забудете — копия не откроется.
                </Text>
                <AppPressable style={styles.btn} onPress={runExportBtn.onPress} testID="btn_confirm_export" accessibilityRole="button">
                  <Text style={styles.btnText}>Экспортировать</Text>
                </AppPressable>
                <AppPressable style={styles.linkBtn} onPress={() => setExportModal(false)} testID="btn_cancel_export" accessibilityRole="button">
                  <Text style={styles.linkText}>Отмена</Text>
                </AppPressable>
              </View>
            </ScrollView>
          </KeyboardAvoidingView>
        </Modal>

        {/* v4.32.572: отдельный раздел со всеми полями профиля. Окна
            «Мой статус» и «Ссылки профиля» ушли внутрь него — держать их ещё и
            здесь значило бы держать два редактора одного поля. */}
        <ProfileEditModal
          visible={editProfileVisible}
          onClose={() => setEditProfileVisible(false)}
          onSaved={(name) => {
            setProfileReload((n) => n + 1);
            onDisplayNameChanged?.(name);
          }}
        />
        <ProfilePostsModal
          visible={postsMode !== null}
          isSelf
          mode={postsMode ?? 'wall'}
          authorDid={did}
          authorPubB64={pair ? Buffer.from(pair.publicKey).toString('base64') : ''}
          authorName={displayName || 'профиль'}
          ownerProfileId={profileManager.getActiveProfile()?.id ?? 1}
          onClose={() => setPostsMode(null)}
        />
      </ScrollView>
    </SafeScreen>
  );
}

function makeStyles(c: AppColors, sf: (base: number) => number) { return StyleSheet.create({
  container: { flex: 1, backgroundColor: c.background },
  content: { padding: 16, paddingBottom: 40 },
  profileSwitchCard: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 14,
    backgroundColor: 'transparent',
    paddingHorizontal: 14,
  },
  // v4.32.530: последняя из четырёх стеклянных поверхностей. Карточка
  // активного профиля — строка настройки, а не всплывающий слой; §9 оставляет
  // стекло одному таббару.
  profileSwitchGlass: {
    borderRadius: radius.lg,
    marginBottom: spacing.lg,
    backgroundColor: c.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.border,
  },
  profileSwitchBody: { flex: 1, marginLeft: 10 },
  profileSwitchLabel: { color: c.textMuted, fontSize: sf(font.xs), fontWeight: '600' },
  profileSwitchName: { color: c.text, fontSize: sf(font.lg), fontWeight: '700', marginTop: 2 },
  profileSwitchHint: { color: c.textSecondary, fontSize: sf(font.xs), marginTop: 4 },
  avatarSection: { alignItems: 'center', marginBottom: 20 },
  editProfileGlass: {
    borderRadius: radius.lg,
    marginHorizontal: 20,
    marginBottom: spacing.md,
  },
  editProfileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: 14,
    paddingVertical: 14,
  },
  editProfileText: { color: c.text, fontSize: sf(font.md), fontWeight: '600', flex: 1 },
  stripBox: {
    // Полоса выходит за отступ ленты: обрезанная плашка у правого края — это и
    // есть подсказка, что её листают.
    marginHorizontal: -16,
    marginBottom: spacing.md,
  },
  strip: {
    flexDirection: 'row',
    gap: spacing.xs,
    paddingHorizontal: 16,
    paddingVertical: spacing.xs,
  },
  plaque: {
    width: 104,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.xs,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: withAlpha(c.text, glass.rim),
    backgroundColor: withAlpha(c.text, 0.06),
  },
  plaqueLabel: { color: c.text, fontSize: sf(font.xs), textAlign: 'center' },
  plaqueHint: { color: c.textMuted, fontSize: sf(font.xs) },
  avatarCircle: {
    ...avatarShape(88),
    backgroundColor: c.surface,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: c.border,
    overflow: 'hidden',
  },
  avatarImage: avatarShape(88),
  avatarEditBadge: {
    position: 'absolute',
    bottom: 2,
    right: 2,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: c.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 12,
    maxWidth: '100%',
    paddingHorizontal: 8,
  },
  username: { fontSize: sf(22), fontWeight: '700', color: c.text, flexShrink: 1 },
  nameEditBlock: { alignItems: 'center', marginTop: 12, width: '100%', paddingHorizontal: 8 },
  nameInput: {
    fontSize: sf(20),
    fontWeight: '600',
    color: c.text,
    textAlign: 'center',
    borderBottomWidth: 1,
    borderBottomColor: c.primary,
    paddingVertical: 6,
    minWidth: 200,
    maxWidth: '100%',
  },
  nameEditActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 28,
    marginTop: 12,
  },
  nameEditCancel: { color: c.textMuted, fontSize: sf(15) },
  nameEditSave: { color: c.accent, fontSize: sf(15), fontWeight: '600' },
  handleRow: { flexDirection: 'row', alignItems: 'center', marginTop: 4 },
  handleText: { color: c.accent, fontSize: sf(15) },
  handlePlaceholder: { color: c.textMuted, fontSize: sf(14) },
  handleEditBlock: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    backgroundColor: c.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.primary,
  },
  handleAt: { color: c.accent, fontSize: sf(16), fontWeight: '600' },
  handleInput: {
    flex: 1,
    color: c.text,
    fontSize: sf(15),
    padding: 0,
  },
  userIdLabel: { color: c.textSecondary, fontSize: sf(13), marginTop: 16 },
  userIdRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  userIdBox: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: c.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
  },
  // Квадрат в рост соседней плашки: цель не меньше пальца, а рамка та же, что
  // у адреса, — обе двери ведут к одному и тому же.
  userIdQrBtn: {
    marginTop: 8,
    width: TOUCH_TARGET_MIN,
    height: TOUCH_TARGET_MIN,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
  },
  userIdText: { color: c.text, fontSize: sf(13), flex: 1, marginRight: 8 },
  userIdHint: { color: c.textMuted, fontSize: sf(font.xs), marginTop: 8, textAlign: 'center', paddingHorizontal: 8 },
  bioSection: {
    marginBottom: 16,
    paddingHorizontal: 4,
  },
  bioRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    backgroundColor: c.surface,
    borderRadius: radius.md,
    padding: 12,
    borderWidth: 1,
    borderColor: c.border,
  },
  bioText: { flex: 1, color: c.text, fontSize: sf(14), lineHeight: sf(20) },
  bioPlaceholder: { flex: 1, color: c.textMuted, fontSize: sf(14) },
  bioInput: {
    backgroundColor: c.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.primary,
    padding: 12,
    color: c.text,
    fontSize: sf(14),
    lineHeight: sf(20),
    minHeight: 72,
    textAlignVertical: 'top',
  },
  bioEditActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 24,
    marginTop: 8,
  },
  exportBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.primaryMuted,
    padding: 14,
    borderRadius: radius.md,
    marginBottom: 8,
  },
  // v4.32.407: надпись лежит на приглушённой заливке — от неё и считается.
  exportBtnText: { color: inkOn(c, c.primaryMuted).text, fontWeight: '600' },
  warn: { color: c.warning, marginTop: 8, fontSize: sf(12) },
  techBox: { marginTop: 12, padding: 10, backgroundColor: c.surface, borderRadius: radius.md },
  techLabel: { color: c.textMuted, fontSize: sf(font.xs), marginBottom: 4 },
  techHint: { color: c.textMuted, fontSize: sf(font.xs), marginBottom: 4 },
  techMono: { color: c.textSecondary, fontSize: sf(font.xs) },
  sectionTitle: { color: c.text, fontWeight: '700', fontSize: sf(16), marginTop: 20, marginBottom: 8 },
  settingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
  },
  settingText: { color: c.text, fontSize: sf(16), marginLeft: 12, flex: 1 },
  infoSection: { marginTop: 24 },
  version: { color: c.textSecondary, fontSize: sf(13), marginBottom: 8 },
  infoText: { color: c.textMuted, fontSize: sf(13), lineHeight: sf(18), marginBottom: 8 },
  exportKav: { flex: 1 },
  exportScroll: {
    flex: 1,
    backgroundColor: scrim.modal,
  },
  exportModalScroll: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: 20,
  },
  modalBg: {
    flex: 1,
    backgroundColor: scrim.modal,
    justifyContent: 'center',
    padding: 20,
  },
  modalBox: {
    backgroundColor: c.surface,
    borderRadius: radius.lg,
    padding: 16,
    maxHeight: '85%',
    borderWidth: 1,
    borderColor: c.border,
  },
  modalTitle: { color: c.text, fontWeight: '700', fontSize: sf(17), marginBottom: 8 },
  modalHint: { color: c.textSecondary, fontSize: sf(13), marginBottom: 12, textAlign: 'center' },
  // v4.32.418: код лежал прямо на поверхности модалки — в тёмной теме без
  // светлого поля тишины, которого требует декодер. Белая плашка здесь не
  // оформление, а часть кода.
  qrWrap: {
    alignItems: 'center',
    alignSelf: 'center',
    padding: QR_CODE.quietZone,
    borderRadius: radius.lg,
    backgroundColor: QR_CODE.fill,
    marginVertical: 12,
  },
  input: {
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radius.md,
    padding: 10,
    color: c.text,
    marginBottom: 12,
  },
  btn: {
    backgroundColor: c.primary,
    padding: 12,
    borderRadius: radius.md,
    alignItems: 'center',
  },
  // v4.32.418: белым было вписано в StyleSheet, то есть от заливки кнопки
  // не зависело вовсе. Заливка — `primary`, а его выбирает пользователь.
  btnText: { color: primaryInk(c).text, fontWeight: '600' },
  linkBtn: { alignItems: 'center', padding: 8 },
  linkText: { color: c.accent },
}); }

// @stable  НЕ ИЗМЕНЯТЬ без явного запроса пользователя.
// Причина: React.memo — предотвращает re-render при каждом setTab в App.tsx (v4.32.5).
export const ProfileScreen = React.memo(ProfileScreenImpl);
