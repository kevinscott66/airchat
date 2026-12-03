/**
 * Доставка собственного профиля контактам: имя, фото, «О себе».
 *
 * v4.32.247. Раньше единственным путём был buildSignedProfile → IPFS: на
 * телефоне он всегда возвращал пустой CID, поэтому фото профиля и описание
 * никогда не покидали устройство владельца. Здесь профиль едет тем же
 * зашифрованным личным сообщением, что и переписка (см. profileEnvelope).
 *
 * Фото загружается зашифрованным вложением (`nb:`), как фотографии в чате:
 * ключ лежит внутри конверта, а конверт — внутри шифрования личного
 * сообщения, поэтому расшифровать вложение может только адресат.
 *
 * Кому уже отправлено — помнится в kv, чтобы открытие чата не превращалось в
 * повторную рассылку одного и того же.
 */
import {
  scopedKvGetFor,
  scopedKvSet,
  scopedKvSetCheckedFor,
  scopedKvSetFor,
  scopedKvSetSecretCheckedFor,
  scopedKvTryGetFor,
  scopedKvTryGetSecretFor,
} from '../storage/profileScopedKv';
import {
  getOwnDisplayNameTryFor,
  getOwnUsernameTryFor,
  ownFieldTryGetFor,
} from '../identity/ownProfile';
import { ownAvatarNameTryFor, ownAvatarUriTryFor } from '../identity/ownAvatar';
import { listContactsFor, setPeerProfileForChecked } from './contacts';
import { profileManager } from '../identity/profileManager';
import { mergeSentMap, parseSentMap, isSentVersion, trimSentMap } from './sentMap';
import { getMessagingService } from './messaging';
import { canReachPeer } from './sendGate';
import { avatarVisibilityTryFor, type AvatarVisibility } from '../settings/avatarVisibility';
import {
  PROFILE_PREFIX,
  PROFILE_REQ_PREFIX,
  encodeProfileEnvelope,
  encodeProfileRequest,
  decodeProfileEnvelope,
  isProfileRequest,
  normalizeOwnBio,
  type PeerProfileEnvelope,
} from './profileEnvelope';
import { normalizeOwnStatus } from './peerStatus';
import { ownBadgeGrantTryFor } from '../identity/ownBadge';
// v4.32.575: привязки едут тем же конвертом, что и имя. Едут именем и адресом
// публикации, а не признаком «подтверждено»: проверяет получатель — см.
// identity/profileLinks.
import { ownLinksTryFor } from '../identity/ownLinks';
import { profileLinksKey, type ProfileLink } from '../identity/profileLinks';
import { readGrant } from '../identity/verification';
import { normalizeUsername } from '../identity/username';
import { didFromPubB64 } from '../identity/did';
import type { EnvelopeIntake } from '../transport/envelopeIntake';
import { log } from '../logger';
import { publishOwnAvatarToDirectory } from './publicAvatar';

export { PROFILE_PREFIX, PROFILE_REQ_PREFIX };

/**
 * Кому какая версия профиля уже отправлена: { pubB64: ts }.
 *
 * v4.32.325: своё у каждого аккаунта (scopedKvGet/Set) — как и остальные
 * ключи этого модуля. Это список открытых ключей собеседников, то есть граф
 * связей: общая запись смешивала адресатов разных аккаунтов и переживала
 * удаление профиля, доставаясь следующему с тем же номером.
 *
 * v4.32.946: и шифртекстом. Та фраза «список открытых ключей собеседников, то
 * есть граф связей» была сказана про разделение по аккаунтам, а про открытый
 * столбец базы — нет, хотя она про него ровно в той же мере: карта называет
 * всех, кому этот аккаунт слал профиль, и когда. Остальные ключи модуля
 * (отметка времени, дескриптор своей загрузки) о других людях не говорят и
 * остаются как были.
 */
const SENT_KEY = 'profile:sent';
const SENT_MAX = 1000;
/** Что уже загружено вложением: { name, cid, at } — см. currentAvatarCid. */
const UPLOAD_KEY = 'profile:avatar_upload';
/** Когда профиль последний раз меняли — отметка версии, см. buildEnvelope. */
const CHANGED_AT_KEY = 'profile:changed_at';
/**
 * Ntfy хранит вложение около трёх часов (см. media/mediaBlob), поэтому ссылка
 * в конверте живёт недолго. Перед отправкой вложение перезаливается, если
 * прошлой загрузке больше двух часов, — адресат успевает скачать файл, пока
 * ссылка ещё рабочая. Тем, кто уже скачал, перезалив ничего не портит: файл
 * лежит в их кэше и повторно не запрашивается.
 */
const AVATAR_FRESH_MS = 2 * 60 * 60 * 1000;

type SentMap = Record<string, number>;

/** Готовый к отправке конверт вместе с ключом «эту версию уже отправляли». */
type Built = { env: PeerProfileEnvelope; version: number };

/**
 * Чем кончилась сборка конверта (v4.32.960).
 *
 * `'empty'` — посылать нечего: профиль не заполнен. Исход обычный и
 * окончательный до тех пор, пока человек его не заполнит.
 *
 * `'unreadable'` — отметку версии не прочитали (или не смогли записать
 * первую). Не знаем номер версии — не рассылаем: отличить «то же самое» от
 * «уже другое» нечем, а ошибка в эту сторону уводит карточку всем контактам
 * заново. Исход временный, следующее открытие переписки попробует снова.
 *
 * v4.32.1023: тем же словом отвечает и нечитаемая ячейка любого поля карточки.
 * Причина другая, а цена выше: пустое поле в конверте значит не «не знаем», а
 * «стёрто», и получатель кладёт его поверх своего (`peerName: profile.name ??
 * ''` и соседние строки в contacts). Один отказ SQLite или Keychain —
 * и человек у всех своих контактов без имени, без фотографии и без «О себе».
 */
type BuildOutcome = Built | 'empty' | 'unreadable';

function activeProfileId(): number {
  return profileManager.getActiveProfile()?.id ?? 1;
}

/**
 * Карта из базы; `null` — прочитать не удалось (v4.32.693).
 *
 * То же место и та же причина, что в presencePrefSync: отказ базы приходил
 * сюда пустой картой, правка домешивалась к пустоте и записывалась поверх
 * настоящей. Здесь потеря дешевле — «эту версию он уже видел» восстановится
 * лишней рассылкой, — но повод один, и правило должно быть одним.
 */
async function loadSent(pid: number): Promise<SentMap | null> {
  const read = await scopedKvTryGetSecretFor(pid, SENT_KEY);
  return read === null ? null : parseSentMap(read.value, isSentVersion);
}

/**
 * Очередь записей карты (v4.32.479).
 *
 * Рассылка и досылка при открытии чата ходят сюда одновременно, а между
 * чтением и записью у каждой — сеть. Правки применяются по одной и поверх
 * того, что лежит в базе на момент записи, иначе последний пришедший затирал
 * бы соседа своим снимком; см. sentMap.
 */
let sentTx: Promise<unknown> = Promise.resolve();

async function recordSent(pid: number, patch: SentMap): Promise<void> {
  if (Object.keys(patch).length === 0) return;
  const run = async () => {
    // v4.32.693: не прочитали — не пишем; см. loadSent.
    const stored = await loadSent(pid);
    if (stored === null) {
      log.warn('profile_sent_unreadable', { pid, patch: Object.keys(patch).length });
      return;
    }
    const merged = trimSentMap(mergeSentMap(stored, patch), SENT_MAX);
    // v4.32.946: отказ записи больше не молчит. Открытым текстом взамен не
    // пишем (см. scopedKvSetSecretCheckedFor), поэтому незамеченный отказ
    // означал бы потерянную правку; цена ей — лишняя рассылка профиля на
    // следующем заходе, и в журнале это должно быть видно.
    if (!await scopedKvSetSecretCheckedFor(pid, SENT_KEY, JSON.stringify(merged))) {
      log.warn('profile_sent_write_failed', { pid, patch: Object.keys(patch).length });
    }
  };
  const started = sentTx.then(run, run);
  sentTx = started.catch(() => {});
  await started;
}

/**
 * Локальный файл фото → `nb:`-дескриптор. В пределах двух часов используется
 * прошлая загрузка: без кэша каждое изменение имени перезаливало бы и фото.
 *
 * v4.32.556: «какая это фотография» помечается ИМЕНЕМ файла, а не путём к
 * нему. Путь у одного и того же снимка меняется при каждом обновлении
 * приложения (см. identity/ownAvatar), и по нему загрузка считалась чужой:
 * фотография перезаливалась заново, хотя лежала та же самая. Запись прежнего
 * образца (с полем `uri`) под это условие не подходит и просто считается
 * промахом — один лишний перезалив на устройство.
 */
/*
 * v4.32.1039: третий ответ — `'unreadable'`. Путь собирается из шифрованных
 * ячеек карточки, и раньше их отказ приходил сюда неотличимо от «фотографии
 * нет»: конверт уходил без `avatarCid`, а получатель по такому конверту
 * стирает снимок у себя (contacts, setPeerProfileForChecked). Остальные
 * восемь полей конверта отказ ячейки уже отличают — см. `unreadableField`;
 * фотография оставалась последней, кто этого не делал.
 *
 * Неудача ЗАЛИВКИ — по-прежнему `null`: это сеть, она вернётся сама, и
 * останавливать из-за неё рассылку имени и «о себе» незачем.
 */
async function currentAvatarCid(
  pid: number,
  name: string,
  now: number,
): Promise<string | null | 'unreadable'> {
  try {
    const raw = await scopedKvGetFor(pid, UPLOAD_KEY);
    if (raw) {
      const c = JSON.parse(raw) as { name?: unknown; cid?: unknown; at?: unknown };
      if (
        c.name === name &&
        typeof c.cid === 'string' && c.cid &&
        typeof c.at === 'number' && now - c.at < AVATAR_FRESH_MS
      ) {
        return c.cid;
      }
    }
  } catch { /* кэш испорчен — просто зальём заново */ }

  try {
    // Путь собирается здесь и сейчас: он годен ровно до следующей установки.
    const read = await ownAvatarUriTryFor(pid);
    if (read === null) return 'unreadable';
    const uri = read.uri;
    if (!uri) return null;
    const { uploadEncryptedBlob, makeNbCid } = await import('../media/mediaBlob');
    const { guessImageMime } = await import('../media/blobRef');
    // Тип берётся по расширению файла: у PNG с подписью image/jpeg получатель
    // сохранял бы фото под чужим расширением.
    const ref = await uploadEncryptedBlob(uri, guessImageMime(uri));
    if (!ref) return null;
    const cid = makeNbCid(ref);
    await scopedKvSetFor(pid, UPLOAD_KEY, JSON.stringify({ name, cid, at: now }));
    return cid;
  } catch (e) {
    log.warn('profile_avatar_upload_failed', { err: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/**
 * Собрать конверт из текущих настроек. `ts` — не «сейчас», а отметка
 * последнего изменения профиля: иначе каждая пересборка выглядела бы как
 * новая версия и рассылка шла бы по кругу.
 */
/**
 * v4.32.540: фотография профиля подчиняется отдельному решению человека.
 *
 * `audience` — кому этот конверт: `contacts` для рассылки по списку контактов,
 * `direct` для того, кто просто открыл переписку и в контактах может не
 * значиться. Настройка «кто видит фото» разбирается ЗДЕСЬ, на сборке, а не на
 * экране: конверт уезжает и из фоновых служб, и правило должно быть одним
 * куском кода на всех отправителей.
 *
 * `nobody` — фотография не покидает устройство совсем. `contacts` — уходит
 * только по списку контактов. `everybody` (по умолчанию, как было до этой
 * версии) — уходит всем, с кем идёт переписка.
 */
type Audience = 'contacts' | 'direct';

/** Есть ли собеседник в списке контактов этого профиля. Ошибку чтения списка
 *  трактуем как «нет»: показать фотографию тому, кому не положено, хуже, чем
 *  не показать её тому, кому положено, — второе чинится следующей рассылкой. */
async function isMyContact(pid: number, peerPubB64: string): Promise<boolean> {
  try {
    return (await listContactsFor(pid)).some((c) => c.peerPublicKey === peerPubB64);
  } catch (e) {
    log.warn('profile_contact_check_failed', { err: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

/**
 * Отдаётся ли фотография этой аудитории.
 *
 * v4.32.654: `null` — настройку прочитать не удалось, и ответ тогда тот же, что
 * у непрочитанного списка контактов выше: не отправляем. Неотправленную
 * фотографию дошлёт следующая рассылка, отправленную не вернуть.
 */
function avatarAllowed(visibility: AvatarVisibility | null, audience: Audience): boolean {
  if (visibility === null || visibility === 'nobody') return false;
  if (visibility === 'contacts') return audience === 'contacts';
  return true;
}

/**
 * Собрать конверт профиля.
 *
 * v4.32.707: положение переключателя «кто видит фото» приходит сверху готовым,
 * а не читается здесь во второй раз. Прежде его читали дважды: один раз —
 * чтобы решить, считать ли собеседника посторонним, второй — уже здесь, чтобы
 * решить, класть ли фотографию. Между двумя чтениями стоит база, и ответы у
 * них расходятся: первое не удалось (`null`) или застало прежнее `everybody`,
 * второе вернуло `contacts`. Тогда собеседника по списку контактов не
 * проверяли вовсе — и фотография уходила ровно тому, от кого её и прятали.
 * Одно чтение на отправку такого расхождения не допускает, а отозвать
 * отправленную фотографию нельзя.
 */
/** Ячейка поля карточки не открылась: назвать поле в журнале и промолчать. */
function unreadableField(field: string, pid: number): 'unreadable' {
  log.warn('profile_field_unreadable', { field, pid });
  return 'unreadable';
}

async function buildEnvelope(
  pid: number,
  audience: Audience,
  visibility: AvatarVisibility | null,
): Promise<BuildOutcome> {
  // v4.32.1023: все поля спрашиваются различающей формой. Ячейки читаются по
  // одной, разными запросами: занята база на одном запросе из восьми —
  // остальные семь отвечают, и конверт уходит непустым, с провалом на месте
  // отказавшего поля. Рассылку зовут на запуске и из фона, то есть в занятую
  // секунду и при запертом устройстве.
  const readName = await getOwnDisplayNameTryFor(pid);
  if (readName === null) return unreadableField('name', pid);
  const name = readName.name;
  const readUsername = await getOwnUsernameTryFor(pid);
  if (readUsername === null) return unreadableField('username', pid);
  const username = readUsername.username;
  // v4.32.378: тем же правилом, каким конверт чистится на сборке. Иначе
  // проверка «есть ли что рассылать» ниже считала «О себе» из одних невидимых
  // символов заполненным полем, и всем контактам уходил конверт, в котором
  // после чистки не оставалось ничего, кроме отметки времени.
  const readBio = await ownFieldTryGetFor(pid, 'user_bio');
  if (readBio === null) return unreadableField('bio', pid);
  const bio = normalizeOwnBio(readBio.text) || null;
  // v4.32.616: местоимения и статус едут тем же конвертом, что имя и «О
  // себе», — это поля того же редактора профиля, и место им там же. Статус
  // ездил и раньше, но конвертом присутствия: значит доезжал только пока
  // человек в сети и только в шапку переписки, а в карточке профиля его не
  // было. Чистятся тем же правилом, каким чистятся на приёме.
  // Legacy pronoun cells remain in backups; new public cards omit the field.
  const pronouns = null;
  const readStatus = await ownFieldTryGetFor(pid, 'user_custom_status');
  if (readStatus === null) return unreadableField('status', pid);
  const status = normalizeOwnStatus(readStatus.text) || null;
  // v4.32.556: имя файла, а не путь к нему. Путь входил в свёртку версии ниже
  // и менялся при каждом обновлении приложения — то есть после каждого
  // обновления карточка заново уезжала всем контактам, не сообщая им ничего
  // нового.
  const avatarName = await ownAvatarNameTryFor(pid);
  if (avatarName === null) return unreadableField('avatar', pid);
  const readLinks = await ownLinksTryFor(pid);
  if (readLinks === 'unreadable') return unreadableField('links', pid);
  const links = readLinks;
  if (!name && !username && !bio && !pronouns && !status && !avatarName && !links) return 'empty';
  const now = Date.now();
  // v4.32.960: отметку спрашиваем тремя состояниями. Прежде её читала
  // `scopedKvGetFor`, а та отказ базы отдаёт неотличимо от «записи нет»: занятый
  // SQLite приводил сюда `stamp = 0`, то есть ветку «первый запуск после
  // обновления» — и она затирала НАСТОЯЩУЮ отметку сегодняшним временем.
  // Свёртка версии менялась, `sent[peer] === version` переставало совпадать, и
  // карточка с именем и фотографией уезжала заново каждому контакту. Это ровно
  // тот «круг рассылки», который запрещает комментарий ниже, — только заходящий
  // не через отсутствие записи, а через невозможность её прочитать.
  const read = await scopedKvTryGetFor(pid, CHANGED_AT_KEY);
  if (read === null) {
    log.warn('profile_changed_at_unreadable', { pid });
    return 'unreadable';
  }
  let stamp = Number(read.value) || 0;
  if (!stamp) {
    // Первый запуск после обновления: профиль уже заполнен, но отметки нет.
    // Без записи ts был бы «сейчас» и менялся при каждом вызове — тогда любое
    // открытие чата выглядело бы как новая версия и рассылка шла бы по кругу.
    //
    // v4.32.960: потому же читаем и ответ записи. Не легла — «сейчас» осталось
    // бы только в памяти, и следующий вызов собрал бы другую версию из ничего:
    // круг рассылки завёлся бы сам, без единой правки профиля.
    stamp = now;
    if (!(await scopedKvSetCheckedFor(pid, CHANGED_AT_KEY, String(stamp)))) {
      log.warn('profile_changed_at_first_write_failed', { pid });
      return 'unreadable';
    }
  }
  const shareAvatar = avatarAllowed(visibility, audience);
  const cid = avatarName && shareAvatar ? await currentAvatarCid(pid, avatarName, now) : null;
  // Имя снимка прочиталось, а сам снимок — нет. Уйди конверт так, получатель
  // стёр бы фотографию у себя (v4.32.1039).
  if (cid === 'unreadable') return unreadableField('avatar_bytes', pid);
  const avatarCid = cid;
  // v4.32.547: бумага на галочку едет тем же конвертом, что и имя, — иначе ей
  // понадобился бы свой транспорт, а она нужна ровно там же и ровно тогда же.
  // Настройке «кто видит фото» она не подчиняется: галочка не про личное, она
  // существует, чтобы собеседник мог отличить настоящий аккаунт от похожего,
  // и спрятанная она бесполезна.
  const readBadge = await ownBadgeGrantTryFor(pid);
  if (readBadge === null) return unreadableField('badge', pid);
  const badge = readBadge.grant;
  return {
    env: { name, username, bio, status, avatarCid, badge, links, ts: stamp },
    version: versionOf(
      stamp, name, username, bio, pronouns, status,
      shareAvatar ? avatarName : '', avatarCid != null, badge, links
    ),
  };
}

/**
 * Отметить, что профиль изменён. Вызывается редактором профиля перед
 * рассылкой: по этой отметке получатель отличает новую версию от старой.
 */
export async function markProfileChanged(): Promise<void> {
  await scopedKvSet(CHANGED_AT_KEY, String(Date.now()));
}

/**
 * Ключ версии: свёртка содержимого профиля, а не одно время правки.
 *
 * Считается по ИМЕНИ файла фотографии, а не по `nb:`-дескриптору: дескриптор
 * меняется при каждом перезаливе (раз в два часа), и по нему рассылка уходила
 * бы всем контактам заново несколько раз в день, ничего нового им не сообщая.
 * И не по пути к файлу (v4.32.556): путь у того же снимка новый после каждого
 * обновления приложения, то есть рассылка расходилась бы по кругу ещё и там.
 * По одной
 * же отметке правки версия была бы слишком грубой: неудачная загрузка фото
 * считалась бы отправленной версией, и фотография не дошла бы никогда —
 * поэтому в свёртку входит и признак «фото удалось загрузить».
 */
function versionOf(
  ts: number,
  name: string | null,
  username: string | null,
  bio: string | null,
  pronouns: string | null,
  status: string | null,
  avatarName: string,
  avatarOk: boolean,
  badge: string | null,
  links: ProfileLink[] | null
): number {
  // v4.32.547: бумага входит в свёртку. Без неё выданная галочка не уехала бы
  // никому: отметка правки профиля не менялась, версия совпадала с уже
  // отправленной, и рассылка честно пропускала каждый контакт.
  // v4.32.575: привязки входят в свёртку по той же причине, что и бумага на
  // галочку: подтверждённая учётная запись не меняет отметку правки профиля, и
  // без неё в свёртке новая привязка не уехала бы ни одному контакту.
  // v4.32.616: местоимения и статус входят в свёртку по той же причине, что
  // бумага и привязки: отметка правки профиля их не всегда касается, а без
  // них в свёртке новая строка не уехала бы ни одному контакту.
  const src = `${ts}|${name ?? ''}|${username ?? ''}|${bio ?? ''}|${pronouns ?? ''}|${status ?? ''}|${avatarName}|${avatarOk ? '1' : '0'}|${badge ?? ''}|${profileLinksKey(links)}`;
  // FNV-1a: нужен не криптостойкий хэш, а стабильное число для сравнения
  // «то же самое или уже другое» — обе стороны сравнения свои.
  let h = 0x811c9dc5;
  for (let i = 0; i < src.length; i += 1) {
    h ^= src.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Разослать профиль всем контактам, которые ещё не получили эту версию.
 * Вызывается после правки профиля и один раз при запуске.
 */
export async function broadcastMyProfile(): Promise<void> {
  const svc = getMessagingService();
  if (!svc) return;
  // v4.32.479: чей это профиль, решается ОДИН раз — здесь. Дальше рассылка
  // ждёт сеть на каждом собеседнике, и «активный» к её концу может означать
  // уже другой аккаунт.
  const pid = activeProfileId();
  const ownerDid = profileManager.getActiveProfile()?.did;
  const currentOwner = (): boolean => activeProfileId() === pid && profileManager.getActiveProfile()?.did === ownerDid;
  const { refreshOwnServerVerification } = await import('../identity/serverVerification');
  try { await refreshOwnServerVerification(pid); } catch { /* retained profile still broadcasts when authority lookup is unavailable */ }
  if (!currentOwner()) return;
  // v4.32.722: фото «для всех» — ещё и на сервер, иначе его увидят только
  // те, кому доехал конверт. Не ждём: рассылке контактам это не нужно.
  void publishOwnAvatarToDirectory(pid);
  // v4.32.707: рассылка идёт по списку контактов, поэтому аудитория здесь
  // всегда «contacts»; переключатель читается один раз на всю рассылку.
  const built = await buildEnvelope(pid, 'contacts', await avatarVisibilityTryFor(pid));
  // v4.32.960: 'unreadable' — версию не знаем. Рассылать по выдуманной значит
  // отправить карточку заново ВСЕМ контактам; промолчать стоит одного пропуска,
  // а зовут рассылку и на запуске, и после каждой правки профиля.
  if (typeof built === 'string') {
    if (built === 'unreadable') log.warn('profile_broadcast_skipped_unreadable', { pid });
    return;
  }
  if (!currentOwner()) return;
  const text = encodeProfileEnvelope(built.env);
  const { version } = built;

  let contacts: string[] = [];
  const missingProfiles = new Set<string>();
  try {
    const rows = await listContactsFor(pid);
    contacts = rows.map((c) => c.peerPublicKey);
    for (const contact of rows) if (!contact.profileTs) missingProfiles.add(contact.peerPublicKey);
  } catch (e) {
    log.warn('profile_contacts_failed', { err: e instanceof Error ? e.message : String(e) });
    return;
  }

  const sent = (await loadSent(pid)) ?? {};
  const fresh: SentMap = {};
  let refused = 0;
  for (const peer of contacts) {
    // Переключились на другой аккаунт — рассылка чужой карточки под чужой же
    // парой ключей не продолжается. Что успели отправить, записываем ниже.
    if (!currentOwner()) {
      log.info('profile_broadcast_profile_switched', { pid, done: Object.keys(fresh).length });
      break;
    }
    if (missingProfiles.has(peer)) await requestPeerProfile(peer);
    if (!currentOwner()) break;
    if (sent[peer] === version || fresh[peer] === version) continue;
    // v4.32.320: отказ отправки не записываем как доставку — иначе новое имя
    // и аватар не дойдут до этого собеседника уже никогда (до следующего
    // изменения профиля). См. sendGate.
    if (!(await canReachPeer(peer))) continue;
    if (!currentOwner()) break;
    try {
      // v4.32.715: пустой ответ — отказ, а не отправка. canReachPeer выше
      // отсекает лишь два повода из шести: блокировку и выбранный часовой
      // лимит. Остальные четыре — нет общего ключа, негодный peerDid,
      // исчерпанный лимит служебных конвертов и «нет маршрута в сеть» —
      // видны только по возвращённому значению, а служебный конверт не
      // оставляет и строки в переписке. Отметка «эту версию он получил»
      // ставилась всё равно, и дальше рассылка его пропускала: новое имя и
      // фотография не доезжали до собеседника уже никогда. Ровно от этого и
      // заводили проверку перед отправкой в v4.32.320.
      const cid = await svc.sendMessage(peer, text);
      if (!cid) {
        refused += 1;
        continue;
      }
      fresh[peer] = version;
    } catch (e) {
      log.debug('profile_send_failed', {
        to: peer.slice(0, 12),
        err: e instanceof Error ? e.message : String(e),
      });
    }
  }
  if (currentOwner()) await recordSent(pid, fresh);
  log.info('profile_broadcast', {
    contacts: contacts.length,
    version,
    sent: Object.keys(fresh).length,
    refused,
  });
}

/**
 * Чем кончилась отправка профиля собеседнику.
 *
 * v4.32.798. Раньше кончалась она ничем: все три исхода — отправили, не нужно,
 * не смогли — были одним и тем же `void`, и отличить их вызывающему было
 * нечем. Для досылки при открытии переписки это ещё сходило (её зовут снова на
 * каждое открытие), но ответ на просьбу прислать профиль зовут ровно один раз
 * на конверт, и тишина в ответ там означала пустую карточку у собеседника.
 *
 * `skipped` — посылать нечего или незачем: профиль пуст, либо эта версия у
 * собеседника уже есть. Повтор ничего не изменит. `failed` — не смогли сейчас:
 * служба не поднята, дороги нет, отправку отклонили, запись сорвалась. Вот это
 * стоит попробовать ещё раз.
 */
type ProfileSendOutcome = 'sent' | 'skipped' | 'failed';

/**
 * Отправить профиль конкретному собеседнику.
 *
 * `force` — отправить, даже если эта версия ему уже уходила. Так отвечают на
 * просьбу прислать профиль: у просящего карточки нет, а карта отправленного
 * говорит, что есть, — и без `force` ответом на просьбу было бы молчание.
 */
async function sendProfileTo(
  pid: number,
  peerPubB64: string,
  force: boolean
): Promise<ProfileSendOutcome> {
  const svc = getMessagingService();
  if (!svc) return 'failed';
  // v4.32.540: этот путь охватывает и тех, кого нет в контактах, — значит для
  // настройки «фото видят только контакты» он и есть та граница, за которую
  // фотография не уходит. Но собеседник МОЖЕТ быть в контактах: тогда фото ему
  // положено, и «direct» здесь означало бы, что настройка прячет фото и от
  // тех, для кого её включали. Поэтому список читается — но только когда от
  // ответа что-то зависит.
  // v4.32.707: читаем ОДИН раз и это же значение несём в сборку конверта.
  const visibility = await avatarVisibilityTryFor(pid);
  const audience: Audience =
    visibility === 'contacts' && !(await isMyContact(pid, peerPubB64))
      ? 'direct'
      : 'contacts';
  const built = await buildEnvelope(pid, audience, visibility);
  // Профиль пуст — посылать нечего, и это не осечка: заполнит человек, уедет
  // само (см. broadcastMyProfile).
  if (built === 'empty') return 'skipped';
  // v4.32.960: а вот отметку версии не прочитали — это именно осечка, и
  // «skipped» её бы спрятал: просьбу о карточке (handleIncomingProfileRequest)
  // тогда сочли бы отвеченной, и повтору было бы нечем её переспросить.
  if (built === 'unreadable') return 'failed';
  const { version } = built;
  if (!force) {
    const sent = (await loadSent(pid)) ?? {};
    if (sent[peerPubB64] === version) return 'skipped';
  }
  if (!(await canReachPeer(peerPubB64))) return 'failed';
  try {
    // v4.32.715: см. broadcastMyProfile — отказ не записывается как доставка.
    // Здесь цена ошибки та же: карта скажет «эту версию он видел», и досылка
    // при следующем открытии переписки промолчит.
    const cid = await svc.sendMessage(peerPubB64, encodeProfileEnvelope(built.env));
    if (!cid) {
      log.info('profile_sync_refused', { to: peerPubB64.slice(0, 12) });
      return 'failed';
    }
    await recordSent(pid, { [peerPubB64]: version });
    return 'sent';
  } catch (e) {
    log.debug('profile_sync_failed', {
      to: peerPubB64.slice(0, 12),
      err: e instanceof Error ? e.message : String(e),
    });
    return 'failed';
  }
}

/**
 * Отправить профиль конкретному собеседнику, если он этой версии ещё не
 * видел. Вызывается при открытии чата — так профиль доходит и до тех, кого
 * нет в контактах: рассылка их не охватывает.
 */
export async function syncMyProfileTo(peerPubB64: string): Promise<void> {
  if (!peerPubB64) return;
  // Исход здесь не читается намеренно: досылку зовут на каждое открытие
  // переписки, и следующее открытие попробует снова само.
  await sendProfileTo(activeProfileId(), peerPubB64, false);
}

/**
 * Ограничитель частоты для просьб — общий на отправку и на ответ (v4.32.671).
 *
 * Живёт в памяти процесса намеренно: это защита от повторов в пределах одного
 * запуска (карточку открывают по десять раз подряд, а недоброжелатель шлёт
 * просьбы пачкой), а не учёт, который обязан пережить перезапуск. Место в
 * хранилище такой записи не стоит: после перезапуска одна лишняя отправка
 * своей же карточки — не потеря.
 *
 * Map хранит порядок вставки, поэтому вычистка самых старых записей при
 * переполнении — это удаление с начала обхода.
 */
const REQ_COOLDOWN_MS = 5 * 60_000;
const REQ_TRACKED_MAX = 500;
const reqSentAt = new Map<string, number>();
const reqAnsweredAt = new Map<string, number>();

/**
 * Ключ окна: номер профиля и собеседник (v4.32.826).
 *
 * Раньше здесь стоял один собеседник, и окно было общим на все мои профили.
 * Карты живут на уровне модуля и смену профиля переживают, а окно у просьбы о
 * карточке — пять минут: после переключения профиля тот же собеседник попадал
 * в чужое окно. Просьбу от нового профиля не отправляли вовсе, и его карточка
 * оставалась кружком с буквой; ответ на просьбу — не отправляли тоже, и кадр
 * при этом объявлялся разобранным. Просящий своё окно уже занял, так что
 * переспрашивал не раньше чем через те же пять минут.
 *
 * Профили для того и заведены, чтобы не путаться между собой: окно одного из
 * них не вправе молчать за другой.
 */
function throttleKey(pid: number, peerPubB64: string): string {
  return `${pid}|${peerPubB64}`;
}

function passThrottle(map: Map<string, number>, key: string, now: number): boolean {
  const at = map.get(key);
  if (at !== undefined && now - at < REQ_COOLDOWN_MS) return false;
  for (const k of map.keys()) {
    if (map.size < REQ_TRACKED_MAX) break;
    map.delete(k);
  }
  map.set(key, now);
  return true;
}

/**
 * Попросить собеседника прислать свой профиль.
 *
 * Вызывается карточкой собеседника, о котором нам ещё ничего не присылали.
 * Ответ придёт обычным конвертом профиля и обновит адресную книгу сам.
 */
export async function requestPeerProfile(peerPubB64: string): Promise<void> {
  if (!peerPubB64) return;
  const svc = getMessagingService();
  if (!svc) return;
  const ownerPid = activeProfileId();
  const ownerDid = profileManager.getActiveProfile()?.did;
  const reqKey = throttleKey(ownerPid, peerPubB64);
  if (!passThrottle(reqSentAt, reqKey, Date.now())) return;
  if (!(await canReachPeer(peerPubB64)) || activeProfileId() !== ownerPid || profileManager.getActiveProfile()?.did !== ownerDid) {
    // Не отправляли — и отметку не держим: следующее открытие карточки должно
    // попробовать снова, а не ждать пять минут после несостоявшейся отправки.
    reqSentAt.delete(reqKey);
    return;
  }
  try {
    // v4.32.715: просьба, отправить которую отказались, не должна занимать
    // окно на пять минут — это пять минут пустой карточки на ровном месте.
    // Тот же довод, что и у ветки «не дойдёт» выше.
    const cid = await svc.sendMessage(peerPubB64, encodeProfileRequest());
    if (!cid) reqSentAt.delete(reqKey);
  } catch (e) {
    reqSentAt.delete(reqKey);
    log.debug('profile_request_failed', {
      to: peerPubB64.slice(0, 12),
      err: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * Ответить на просьбу прислать профиль.
 *
 * Отправитель проверен подписью на уровне приёма: отвечаем ему, а не тому, кто
 * назван в теле, — тела у просьбы нет именно поэтому.
 *
 * v4.32.798: отвечает словом, а не `true`. Прежний `boolean` значил «конверт
 * наш» и вызывающим не читался, а исход отправки пропадал вовсе: карточку
 * собеседнику не отправили, но кадр объявлен разобранным и окно на пять минут
 * уже занято. Просящий при этом своё окно тоже занял — значит переспросит не
 * раньше чем через те же пять минут, и всё это время у него кружок с буквой
 * вместо карточки. Причина же была мимолётной: дороги не было секунду, служба
 * не успела подняться, отправку отклонили. Теперь такой кадр откладывается и
 * отметка снимается, чтобы повтору было чем ответить.
 *
 * Отказ по частоте отсрочкой не считается: он окончательный по замыслу, мы
 * ответили только что, и повтор кадра его не изменит.
 */
export async function handleIncomingProfileRequest(
  text: string,
  senderPubB64: string | undefined,
  ownerPid: number
): Promise<EnvelopeIntake> {
  if (!isProfileRequest(text)) return 'consumed';
  if (!senderPubB64) return 'consumed';
  const ansKey = throttleKey(ownerPid, senderPubB64);
  if (!passThrottle(reqAnsweredAt, ansKey, Date.now())) return 'consumed';
  try {
    const outcome = await sendProfileTo(ownerPid, senderPubB64, true);
    if (outcome === 'failed') {
      // Окно держать не за что: ответа не было. Тот же довод, что и у
      // requestPeerProfile выше (v4.32.715).
      reqAnsweredAt.delete(ansKey);
      log.warn('profile_request_answer_deferred', { to: senderPubB64.slice(0, 12) });
      return 'deferred';
    }
    log.info('profile_request_answered', { to: senderPubB64.slice(0, 12), outcome });
  } catch (e) {
    reqAnsweredAt.delete(ansKey);
    log.warn('profile_request_answer_failed', { err: e instanceof Error ? e.message : String(e) });
    return 'deferred';
  }
  return 'consumed';
}

/**
 * Применить входящий профиль.
 *
 * v4.32.759: отвечает словом, а не `true`. Прежний `boolean` значил «конверт
 * наш» и вызывающим не читался: ветка в messaging.ts объявляла кадр разобранным
 * даже тогда, когда запись в адресную книгу упала. «Разобрано» двигает метку
 * докуда прочитано, relay отдаёт накопленное только по ней, а профиль второй
 * раз не присылают — тому, кто его отправил, он «уже доставлен». Собеседник
 * оставался кружком с буквой до следующей смены своего имени или фото.
 */
export async function handleIncomingPeerProfile(
  text: string,
  senderPubB64: string | undefined,
  ownerPid: number
): Promise<EnvelopeIntake> {
  if (!text.startsWith(PROFILE_PREFIX)) return 'consumed';
  const env = decodeProfileEnvelope(text, Date.now());
  if (!env || !senderPubB64) return 'consumed';
  // Профиль относится к ПОДПИСАННОМУ отправителю: поля «чей» в конверте нет
  // намеренно, иначе один контакт подменял бы фото другому.
  // v4.32.547: галочка проверяется ЗДЕСЬ, где известен отправитель, и только
  // здесь. Бумага связана с DID и с именем: сверяем её с ключом, которым
  // подписано это сообщение, и с тем именем, которое приехало этим же
  // конвертом. Не сойдётся — контакт запишется без галочки, а не с чужой.
  const claim = await readGrant(env.badge, didFromPubB64(senderPubB64));
  const verified = claim && claim.username === normalizeUsername(env.username) ? claim.badge : null;
  const verifiedUntil = verified ? claim?.expiresAt ?? null : null;
  // v4.32.768: ветка отсрочки ниже ждала исключения, а запись профиля его не
  // бросает — свой `catch` у неё внутри, и наружу шло `false`. То есть ветка
  // не зажигалась никогда, и занятая база съедала профиль ровно так же, как до
  // v4.32.759. Теперь исход назван словом, и откладывается ровно тот из пяти,
  // что пройдёт со второй попытки: «строки контакта нет», «конверт старее
  // сохранённого» и «всё и так совпало» повтором кадра не исправить.
  const applied = await setPeerProfileForChecked(ownerPid, senderPubB64, { ...env, verified, verifiedUntil });
  if (applied === 'failed') {
    // Упавший запрос к базе пройдёт сам — а вот второго конверта не будет.
    log.warn('profile_apply_failed', { from: senderPubB64.slice(0, 12) });
    return 'deferred';
  }
  log.info('profile_applied', { from: senderPubB64.slice(0, 12), verified: verified ?? '' });
  return 'consumed';
}
