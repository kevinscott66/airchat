/**
 * official-badge — проверка бумаги на официальную галочку (v4.32.548).
 *
 * Зеркало клиентского `src/core/identity/verification.ts`, и заведено оно ради
 * одного места: захвата зарезервированного имени. Клиент уже умеет открывать
 * `@founder` тому, у кого есть подписанная бумага, но последнее слово о
 * юзернеймах за сервером — иначе список оставленных приложению имён обходится
 * пересборкой клиента. Значит, ту же бумагу должен уметь читать и сервер.
 *
 * Открытая половина ключа здесь — это всё, что серверу нужно и что ему можно
 * доверить: подписывают бумаги снаружи, закрытый ключ в образ не попадает.
 *
 * The sync request proves the account root; usernameDirectoryBinding separately
 * proves the claimed profile key. The badge must bind that proved profile DID,
 * including secondary profiles. Without a profile proof, legacy clients can
 * authorize only their own root DID. Group subjects cannot borrow account badges.
 * New server-root grants require v2 and expire within seven days; existing legacy
 * issuer v1 grants remain readable.
 */
const { ed25519 } = require('@noble/curves/ed25519.js');

/**
 * Открытые ключи, чьей подписи достаточно для галочки. Список, а не одно
 * значение: смена ключа должна быть возможна без дня, когда старые бумаги уже
 * не читаются, а новые ещё не выданы. Клиентская копия — в
 * `src/core/identity/officialKeys.ts`; расхождение ловит тест.
 */
const SERVER_OFFICIAL_VERIFIER_KEY = 'MBJPyBGmWyCMHL8RkNk/Wmi3UgzDmqz3ZcLLUfwGwXw=';
const OFFICIAL_VERIFIER_KEYS = Object.freeze([
  SERVER_OFFICIAL_VERIFIER_KEY,
  'mhew8W95ET6owjdkGJFFtcDUu9JZNk11gJYpeTOopDM=',
]);

/** Потолок строки бумаги — тот же, что у клиента (`MAX_GRANT_LEN`). */
const MAX_GRANT_LEN = 1024;

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/**
 * base58btc над байтами. Написано руками: у сервера в зависимостях нет
 * `multiformats`, а тянуть её сюда ради тридцати четырёх байт — менять размер
 * образа и поверхность зависимостей на удобство.
 *
 * Ведущие нули кодируются символом '1' поштучно — это часть определения base58
 * и единственное, что в ней легко забыть: без этого did:key ключа, начавшегося
 * с нулевого байта, отличался бы от клиентского.
 */
function base58Encode(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  const digits = [0];
  for (let i = zeros; i < bytes.length; i += 1) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j += 1) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i -= 1) out += BASE58_ALPHABET[digits[i]];
  return out;
}

/**
 * Открытый ключ base64 → did:key. Форма та же, что у клиентского
 * `publicKeyToDidKey`: multicodec 0xed 0x01 перед ключом, всё вместе в
 * base58btc с мультибейз-префиксом 'z'.
 */
function didKeyFromPublicKeyB64(publicKeyB64) {
  if (typeof publicKeyB64 !== 'string') return null;
  const key = Buffer.from(publicKeyB64, 'base64');
  if (key.length !== 32 || key.toString('base64') !== publicKeyB64) return null;
  return `did:key:z${base58Encode(Buffer.concat([Buffer.from([0xed, 0x01]), key]))}`;
}

/**
 * Что подтверждает бумага, предъявленная владельцем `expectedDid`.
 * Возвращает имя в нижнем регистре либо null. Причина отказа не называется:
 * снаружи «бумаги нет» и «бумага чужая» — одно и то же событие.
 *
 * `keys` существует только для тестов: подписать настоящей бумагой они не
 * могут, а обойти проверку подписи ради удобства — значит не проверить её
 * вовсе. В проде параметр не передаётся, и единственный вызов в index.js
 * пользуется списком по умолчанию.
 */
function grantedUsername(raw, expectedDid, keys = OFFICIAL_VERIFIER_KEYS) {
  if (typeof raw !== 'string' || typeof expectedDid !== 'string' || !expectedDid) return null;
  const text = raw.trim();
  if (!text || text.length > MAX_GRANT_LEN) return null;

  let grant;
  try {
    grant = JSON.parse(text);
  } catch {
    return null;
  }
  if (!grant || typeof grant !== 'object') return null;
  if (typeof grant.payload !== 'string' || typeof grant.signature !== 'string') return null;
  const sig = Buffer.from(grant.signature, 'base64');
  if (sig.length !== 64) return null;
  const message = Buffer.from(grant.payload, 'utf8');

  for (const keyB64 of keys) {
    const key = Buffer.from(keyB64, 'base64');
    if (key.length !== 32) continue;
    let ok = false;
    try {
      ok = ed25519.verify(sig, message, key);
    } catch {
      ok = false;
    }
    if (!ok) continue;
    // Подпись настоящая: дальше по списку идти незачем, нагрузка одна и та же
    // и другим ключом другого не скажет.
    return readClaim(grant.payload, expectedDid, keyB64);
  }
  return null;
}

/** Разбор проверенной нагрузки. Неизвестная версия или вид — отказ. */
function readClaim(payloadText, expectedDid, issuerKey) {
  let payload;
  try {
    payload = JSON.parse(payloadText);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  if (!validGrantPolicy(payload, issuerKey) || payload.kind !== 'official') return null;
  if (payload.did !== expectedDid) return null;
  if (typeof payload.username !== 'string') return null;
  const username = payload.username.trim().replace(/^@+/, '').toLowerCase();
  return /^[a-z0-9_]{1,32}$/.test(username) ? username : null;
}

const MAX_GRANT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
function validGrantPolicy(payload, issuerKey, now = Date.now()) {
  if (payload.v === 1) return issuerKey !== SERVER_OFFICIAL_VERIFIER_KEY;
  if (payload.v !== 2) return false;
  const { issuedAt, expiresAt } = payload;
  return Number.isSafeInteger(issuedAt) && issuedAt > 0 && issuedAt <= now + 120000
    && Number.isSafeInteger(expiresAt) && expiresAt > now && expiresAt > issuedAt
    && expiresAt - issuedAt <= MAX_GRANT_LIFETIME_MS;
}

module.exports = {
  SERVER_OFFICIAL_VERIFIER_KEY,
  MAX_GRANT_LIFETIME_MS,
  validGrantPolicy,
  OFFICIAL_VERIFIER_KEYS,
  MAX_GRANT_LEN,
  base58Encode,
  didKeyFromPublicKeyB64,
  grantedUsername,
};
