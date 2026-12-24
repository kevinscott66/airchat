/**
 * verification — официальная галочка аккаунта (v4.32.547).
 *
 * Галочка не может быть полем, которое аккаунт ставит себе сам. Профиль едет
 * контакту конвертом, который аккаунт же и составляет (см. profileEnvelope), и
 * `verified: true` внутри него означал бы ровно одно: галочка есть у каждого,
 * кто прочитал исходный код. Это не мелочь вкуса — приложение уже держит
 * список `RESERVED_USERNAMES` именно затем, чтобы посторонний не выглядел
 * служебным адресом; самоназначаемая галочка вернула бы ту же дыру с другой
 * стороны, и притом убедительнее любого имени.
 *
 * Поэтому галочка — это ВЫДАННАЯ бумага, а не свойство: подписанная нагрузка,
 * которую аккаунт возит с собой и предъявляет. Подпись ставится ключом,
 * которого в приложении нет — здесь лежит только открытая половина, — а
 * проверяет её каждый получатель у себя, ни к кому не обращаясь. Значит,
 * галочка работает и в офлайне, и не зависит от того, жив ли сервер.
 *
 * Нагрузка связана с ДВУМЯ вещами сразу:
 *
 *  - `did` — чей это аккаунт. Без него бумагу можно переписать себе: конверты
 *    профиля ходят открытым текстом внутри переписки, и первый же получатель
 *    официального аккаунта мог бы предъявить его галочку как свою.
 *  - `username` — под каким именем она действует. Галочка подтверждает не
 *    «человек хороший», а «вот этот аккаунт и есть тот самый @founder».
 *    Аккаунт, сменивший имя, показывать чужую галочку не должен, и здесь это
 *    не оговорка, а условие проверки.
 *
 * Привязка к `did` — это и есть привязка к идентификатору аккаунта: ссылка
 * `AC-XXXXX-XXXXX` целиком выводится из ключа (см. accountRef), поэтому
 * галочка, выданная на ключ, действует ровно на один аккаунт и ни на какой
 * другой. Обратный порядок был бы слабее: ссылка — это 50 бит хэша, и связать
 * бумагу с ней означало бы принять любой аккаунт, чей хэш подобрали. Поэтому
 * `ref` в нагрузке необязателен и служит только сверкой: он читается глазами
 * в журнале выдачи, а если он есть — обязан совпасть с тем, что даёт ключ.
 *
 * К устройству галочка НЕ привязана намеренно. Аккаунт восстанавливается на
 * новом телефоне из сид-фразы, и бумага, выданная на udid, после переустановки
 * приложения превратилась бы в бумагу на чужое имя — а второй телефон того же
 * человека остался бы без галочки при том же самом ключе.
 *
 * Модуль намеренно чистый: ни базы, ни транспорта, ни экрана. Разбор
 * недоверенной строки проверяется тестами без SQLite.
 */
import { publicIdFor } from './publicId';
import { publicKeyFromB64 } from '../crypto/pubKeyFormat';
import { verifySignedJson } from '../crypto/signature';
import { OFFICIAL_VERIFIER_KEYS, SERVER_OFFICIAL_VERIFIER_KEY } from './officialKeys';
import { normalizeUsername } from './username';
import { decodeGrant, type VerifiedBadge } from './verificationGrant';

export { OFFICIAL_VERIFIER_KEYS } from './officialKeys';
export { decodeGrant, encodeGrant, MAX_GRANT_LEN } from './verificationGrant';
export type { VerificationGrant, VerifiedBadge } from './verificationGrant';

/** Что подписано. Читается только после проверки подписи. */
export type VerificationClaim = { badge: VerifiedBadge; username: string; issuedAt: number; expiresAt?: number };

/**
 * Проверить бумагу и узнать, что именно она подтверждает.
 *
 * `did` — аккаунт, который её предъявил: свой при чтении собственных настроек,
 * отправителя при разборе входящего конверта. Несовпадение — не ошибка формата,
 * а именно попытка предъявить чужое, поэтому ответ здесь тот же, что и на
 * испорченную строку: галочки нет.
 *
 * Имя аккаунта здесь НЕ сверяется. Сверять его должен вызывающий, и по-разному:
 * при показе галочки — с тем именем, которое сейчас в конверте; при разрешении
 * занять зарезервированное имя — с тем, которое человек набирает. Одна функция
 * на оба случая молча выбрала бы одно из двух.
 */
export async function readGrant(
  raw: unknown,
  did: string | null | undefined
): Promise<VerificationClaim | null> {
  if (!did || typeof did !== 'string') return null;
  const grant = decodeGrant(raw);
  if (!grant) return null;

  for (const keyB64 of OFFICIAL_VERIFIER_KEYS) {
    const pk = publicKeyFromB64(keyB64);
    if (!pk) continue;
    const payload = await verifySignedJson(pk, grant);
    if (!payload) continue;
    const claim = readClaim(payload, keyB64);
    // Подпись настоящая, но выдана другому аккаунту — дальше по списку ключей
    // идти незачем: нагрузка одна и та же, и другой ключ её не переименует.
    if (!claim || payload.did !== did) return null;
    // Необязательная сверка ссылки на аккаунт. Записана в бумаге — значит,
    // выдающий имел в виду именно этот аккаунт и назвал его дважды; расхождение
    // означает ошибку выдачи, и молча предпочесть одну половину нельзя.
    if (payload.ref !== undefined && payload.ref !== publicIdFor('account', did)) return null;
    return claim;
  }
  return null;
}

/** Разбор проверенной нагрузки. Форма строгая: неизвестная версия — отказ. */
function readClaim(payload: Record<string, unknown>, issuerKey: string): VerificationClaim | null {
  const now = Date.now();
  if (payload.v === 1) {
    if (issuerKey === SERVER_OFFICIAL_VERIFIER_KEY) return null;
  } else if (payload.v === 2) {
    const issued = payload.issuedAt;
    const expires = payload.expiresAt;
    if (typeof issued !== 'number' || !Number.isSafeInteger(issued) || issued <= 0 || issued > now + 120_000
      || typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= now || expires <= issued
      || expires - issued > 7 * 24 * 60 * 60 * 1000) return null;
  } else return null;
  if (payload.kind !== 'official') return null;
  const username = normalizeUsername(payload.username);
  if (!username) return null;
  const issuedAt = typeof payload.issuedAt === 'number' && Number.isFinite(payload.issuedAt)
    ? payload.issuedAt
    : 0;
  return { badge: 'official', username, issuedAt, ...(payload.v === 2 ? { expiresAt: payload.expiresAt as number } : {}) };
}

/**
 * Показывать ли галочку рядом с этим именем.
 *
 * Отдельной функцией, потому что условие тут двойное и забыть половину легко:
 * бумага должна быть выдана этому аккаунту И на то имя, под которым он сейчас
 * представляется. Аккаунт, переименовавшийся после выдачи, показывает себя без
 * галочки — до перевыпуска.
 */
export async function badgeFor(
  raw: unknown,
  did: string | null | undefined,
  username: string | null | undefined
): Promise<VerifiedBadge | null> {
  const name = normalizeUsername(username);
  if (!name) return null;
  const claim = await readGrant(raw, did);
  return claim && claim.username === name ? claim.badge : null;
}


/** Server-only authority, checked independently of any unsigned source label. */
async function readServerEnvelope(raw: unknown, did: string): Promise<Record<string, unknown> | null> {
  const envelope = decodeGrant(raw);
  const key = publicKeyFromB64(SERVER_OFFICIAL_VERIFIER_KEY);
  if (!envelope || !key) return null;
  const value = await verifySignedJson(key, envelope);
  if (!value || value.v !== 2 || value.did !== did) return null;
  // Reuse the exact bounded lifetime policy, without accepting another kind as a badge.
  const window = readClaim({ ...value, kind: 'official' }, SERVER_OFFICIAL_VERIFIER_KEY);
  return window ? value : null;
}

export async function readServerIssuedGrant(raw: unknown, did: string): Promise<VerificationClaim | null> {
  const value = await readServerEnvelope(raw, did);
  return value?.kind === 'official' ? readClaim(value, SERVER_OFFICIAL_VERIFIER_KEY) : null;
}

export async function readServerRevocation(raw: unknown, did: string): Promise<{ username: string; revokedAt: number } | null> {
  const value = await readServerEnvelope(raw, did);
  if (value?.kind !== 'official_revocation' || !Number.isSafeInteger(value.revokedAt)
    || Number(value.revokedAt) <= 0 || Number(value.revokedAt) > Number(value.issuedAt)) return null;
  const username = normalizeUsername(value.username);
  return username ? { username, revokedAt: Number(value.revokedAt) } : null;
}

export async function readServerSocialAttestation(
  raw: unknown, did: string, username: string | null | undefined,
  platform: import('./linkPlatform').LinkPlatform, handle: string,
): Promise<{ issuedAt: number; expiresAt: number } | null> {
  const value = await readServerEnvelope(raw, did);
  if (value?.kind !== 'social_link' || normalizeUsername(value.username) !== normalizeUsername(username)
    || !normalizeUsername(username) || value.platform !== platform) return null;
  const { normalizeHandle, sameHandle } = await import('./linkPlatform');
  const expected = normalizeHandle(platform, handle);
  const signedHandle = normalizeHandle(platform, value.handle);
  if (!expected || !signedHandle || !sameHandle(expected, signedHandle)) return null;
  return { issuedAt: Number(value.issuedAt), expiresAt: Number(value.expiresAt) };
}


export async function readServerSocialRevocation(
  raw: unknown, did: string, username: string, platform: import('./linkPlatform').LinkPlatform,
): Promise<{ handle: string; revokedAt: number } | null> {
  const value = await readServerEnvelope(raw, did);
  if (value?.kind !== 'social_link_revocation' || value.platform !== platform || normalizeUsername(value.username) !== normalizeUsername(username)
    || !Number.isSafeInteger(value.revokedAt) || Number(value.revokedAt) <= 0 || Number(value.revokedAt) > Number(value.issuedAt)) return null;
  const { normalizeHandle } = await import('./linkPlatform');
  const handle = normalizeHandle(platform, value.handle);
  return handle ? { handle, revokedAt: Number(value.revokedAt) } : null;
}
