/**
 * AirChat cloud-vault service.
 *
 * This service is deliberately blind storage: it verifies an Ed25519 request
 * signature and persists the encrypted envelope, but it never receives the
 * seed phrase or cloud password and cannot decrypt the archive.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { createHash } = require('crypto');
const express = require('express');
const { lookupVerification } = require('./verification-directory');
const cors = require('cors');
const { createBodyParser } = require('./body-parser');
const { assertFileStorageBudget } = require('./storage-budget');
const { ed25519 } = require('@noble/curves/ed25519.js');
const { SyncDatabase, validateMutation } = require('./sync-db');
const {
  normalizeClaimableUsername,
  normalizeLookupUsername,
} = require('./reserved-usernames');
const { didKeyFromPublicKeyB64, grantedUsername, MAX_GRANT_LEN } = require('./official-badge');
const { lookupCountry } = require('./geoip');
const {
  configuredProviders,
  isKnownProvider,
  seedEnvelopeError,
  verifyIdentityToken,
} = require('./seed-binding');

const app = express();
// The client archives binary files as base64 twice (inside JSON and in the
// encrypted envelope), so the HTTP body is larger than the plaintext archive.
const MAX_BODY_BYTES = 120 * 1024 * 1024;
const SYNC_PUSH_BODY_BYTES = 80 * 1024 * 1024;
const MEDIA_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_JSON_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;
const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/;
const PUBLIC_KEY_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SIGNATURE_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const DATA_DIR = process.env.CLOUD_VAULT_DIR || path.join(__dirname, 'data');
const SYNC_DB_FILE = process.env.SYNC_DB_FILE || path.join(DATA_DIR, 'sync.sqlite');
const syncDb = new SyncDatabase(SYNC_DB_FILE);
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT = 30;
const MIN_KDF_ITERS = 180_000;
const MAX_KDF_ITERS = 1_000_000;
const rateBuckets = new Map();
const accountWriteLocks = new Map();
const SYNC_MAX_MUTATIONS = 100;
const SYNC_MAX_LIMIT = 100;
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MEDIA_ID_RE = /^[0-9a-f]{32}$/;
const MEDIA_REFERENCE_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;
const DEVICE_PLATFORM_RE = /^(ios|android|web|macos|windows)$/;
const configuredMaxActiveDevices = Number(process.env.SYNC_MAX_ACTIVE_DEVICES);
const SYNC_MAX_ACTIVE_DEVICES = Number.isSafeInteger(configuredMaxActiveDevices) && configuredMaxActiveDevices > 0
  ? Math.min(configuredMaxActiveDevices, 100)
  : 8;
const configuredDeviceIdleTtl = Number(process.env.SYNC_DEVICE_IDLE_TTL_MS);
const SYNC_DEVICE_IDLE_TTL_MS = Number.isSafeInteger(configuredDeviceIdleTtl) && configuredDeviceIdleTtl > 0
  ? Math.min(configuredDeviceIdleTtl, 365 * 24 * 60 * 60 * 1000)
  : 90 * 24 * 60 * 60 * 1000;
const configuredSyncGcMaxRows = Number(process.env.SYNC_GC_MAX_ROWS);
const SYNC_GC_MAX_ROWS = Number.isSafeInteger(configuredSyncGcMaxRows) && configuredSyncGcMaxRows > 0
  ? Math.min(configuredSyncGcMaxRows, 50_000)
  : 5000;
const SYNC_DEVICE_POLICY = {
  maxActiveDevices: SYNC_MAX_ACTIVE_DEVICES,
  idleTtlMs: SYNC_DEVICE_IDLE_TTL_MS,
};
const configuredSyncQuota = Number(process.env.SYNC_MAX_ACCOUNT_BYTES);
const SYNC_MAX_ACCOUNT_BYTES = Number.isSafeInteger(configuredSyncQuota) && configuredSyncQuota > 0
  ? configuredSyncQuota
  : 128 * 1024 * 1024;
const configuredMediaQuota = Number(process.env.MEDIA_MAX_ACCOUNT_BYTES);
const MEDIA_MAX_ACCOUNT_BYTES = Number.isSafeInteger(configuredMediaQuota) && configuredMediaQuota > 0
  ? configuredMediaQuota
  : 512 * 1024 * 1024;
const MEDIA_MAX_CIPHERTEXT_BYTES = 8_100_000;
const configuredMediaDeleteGrace = Number(process.env.MEDIA_DELETE_GRACE_MS);
const MEDIA_DELETE_GRACE_MS = Number.isSafeInteger(configuredMediaDeleteGrace) && configuredMediaDeleteGrace >= 0
  ? configuredMediaDeleteGrace
  : 24 * 60 * 60 * 1000;
const configuredMediaGcBatch = Number(process.env.MEDIA_GC_BATCH);
const MEDIA_GC_BATCH = Number.isSafeInteger(configuredMediaGcBatch) && configuredMediaGcBatch > 0
  ? Math.min(configuredMediaGcBatch, 1_000)
  : 100;
/**
 * Публичная копия публикации (v4.32.612). Потолок нагрузки — тот же, что у
 * кадра ленты на клиенте (FEED_ENVELOPE_MAX_BYTES), иначе сервер принял бы то,
 * что получатель всё равно отвергнет.
 */
const PUBLIC_POST_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const PUBLIC_POST_BODY_BYTES = 4 * 1024 * 1024;
const POST_ID_RE = /^[A-Za-z0-9_\-.:]{1,128}$/;
const POST_ID_ONLY_DOTS_RE = /^\.+$/;
/**
 * Годен ли id поста (v4.32.615). Набор символов допускает точку, а сегмент
 * пути из одних точек («.», «..») разбирается самим адресом: клиент, собирая
 * `/v1/post/<id>`, получил бы вместо публикации соседнюю точку входа. Правило
 * держим на обеих сторонах одинаковым, чтобы клиент и сервер не расходились.
 */
function isValidPostId(postId) {
  return typeof postId === 'string' && POST_ID_RE.test(postId) && !POST_ID_ONLY_DOTS_RE.test(postId);
}
/** Намерение записи (см. verifyPostIntent) — короткий объект из шести полей. */
const PUBLIC_POST_INTENT_MAX_BYTES = 1024;
const configuredPublicPostQuota = Number(process.env.PUBLIC_POST_MAX_AUTHOR_BYTES);
const PUBLIC_POST_MAX_AUTHOR_BYTES = Number.isSafeInteger(configuredPublicPostQuota) && configuredPublicPostQuota > 0
  ? configuredPublicPostQuota
  : 64 * 1024 * 1024;
const configuredPublicPostCount = Number(process.env.PUBLIC_POST_MAX_AUTHOR_POSTS);
const PUBLIC_POST_MAX_AUTHOR_POSTS = Number.isSafeInteger(configuredPublicPostCount) && configuredPublicPostCount > 0
  ? Math.min(configuredPublicPostCount, 100_000)
  : 1000;
/**
 * Общий потолок и срок хранения публичных копий (v4.32.614).
 *
 * Квоты выше считаются на автора, а автор — это did, то есть свежая пара
 * ключей: тысяча ключей давала тысячу квот. Здесь потолок один на всех.
 */
const configuredPublicPostTotal = Number(process.env.PUBLIC_POST_MAX_TOTAL_BYTES);
const PUBLIC_POST_MAX_TOTAL_BYTES = Number.isSafeInteger(configuredPublicPostTotal) && configuredPublicPostTotal > 0
  ? configuredPublicPostTotal
  : 8 * 1024 * 1024 * 1024;
const configuredPublicPostTtlDays = Number(process.env.PUBLIC_POST_TTL_DAYS);
const PUBLIC_POST_TTL_MS = Number.isSafeInteger(configuredPublicPostTtlDays) && configuredPublicPostTtlDays > 0
  ? configuredPublicPostTtlDays * 24 * 60 * 60 * 1000
  : 365 * 24 * 60 * 60 * 1000;
const ACCOUNT_LOCK_TIMEOUT_MS = 15_000;
const ACCOUNT_LOCK_STALE_MS = 60_000;

function hardenStoragePermissions() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const visit = (target) => {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) throw new Error(`Refusing symlink in cloud storage: ${target}`);
    // A mounted volume carries entries this process does not own and cannot
    // chmod: mkfs puts a root-owned `lost+found` at the root of every ext4
    // volume, and the service runs unprivileged. Those entries are not vault
    // data and never will be — the service only ever writes as itself — so
    // walking past them is right, while dying on them means refusing to start
    // on any real volume at all. The service's OWN files still throw: there
    // the failure means the guarantee is gone, and starting anyway would hide
    // it.
    if (uid !== null && stat.uid !== uid) return;
    fs.chmodSync(target, stat.isDirectory() ? 0o700 : 0o600);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(target)) visit(path.join(target, name));
    }
  };
  visit(DATA_DIR);
  for (const suffix of ['', '-wal', '-shm']) {
    const dbFile = `${SYNC_DB_FILE}${suffix}`;
    if (fs.existsSync(dbFile)) visit(dbFile);
  }
}

hardenStoragePermissions();
const MEDIA_MAX_FILES = Number.isSafeInteger(Number(process.env.MEDIA_MAX_FILES))
  && Number(process.env.MEDIA_MAX_FILES) > 0
  ? Number(process.env.MEDIA_MAX_FILES)
  : 10_000;
const MAX_RATE_BUCKETS = 10_000;
/**
 * Привязка слов к Apple ID / Google живёт вне подписи аккаунта — её зовут
 * с чистого телефона, где ключа ещё нет. Значит и планка обращений своя,
 * куда более узкая, чем общая: каждый запрос стоит проверки RSA, а поводов
 * дёргать его чаще, чем раз в полминуты, у честного клиента нет.
 */
const SEED_BINDING_WINDOW_MS = 5 * 60 * 1000;
const SEED_BINDING_LIMIT = 10;
const seedBindingBuckets = new Map();

// Which header carries the real client address, if any. Empty by default, and
// that default is the safe one: behind Nginx nothing strips an inbound
// `Fly-Client-IP`, so trusting a header unasked would let a client mint a
// fresh rate-limit bucket per request simply by changing it.
//
// It has to be settable because `trust proxy: 'loopback'` below only covers
// the Nginx deployment. On Fly.io the request reaches the machine from the
// fly-proxy over the internal network, so loopback never matches and `req.ip`
// is the same proxy address for every client: one busy device would spend the
// whole per-minute budget and the rest would get 429. Fly sets `Fly-Client-IP`
// itself and overwrites whatever the client sent, so naming it there is both
// safe and necessary.
const CLIENT_IP_HEADER = String(process.env.CLIENT_IP_HEADER || '').trim().toLowerCase();

// Whether `cf-ipcountry` / `cf-ipcity` may be believed. Off by default, and
// that default is the safe one.
//
// v4.32.614: the previous guard read `req.socket.remoteAddress` and trusted
// the headers when the peer was loopback. Behind Nginx the peer is ALWAYS
// loopback, so the guard was true for every request on this deployment and
// any client could name its own country — including a stolen key syncing
// from abroad while «Активные сессии» kept showing the owner's own city.
// Nginx does not strip inbound `cf-*`, so only an explicit opt-in (set on a
// deployment that really sits behind Cloudflare, where the edge overwrites
// them) can make them meaningful.
const TRUST_GEO_HEADERS = String(process.env.TRUST_GEO_HEADERS || '').trim() === '1';

/**
 * Адрес клиента так, как его видит это развёртывание: названный заголовок
 * прокси, иначе `req.ip` (за Nginx Express уже развернул X-Forwarded-For).
 *
 * v4.32.595: раньше это была внутренность rateLimitKey. Определение страны
 * сессии нуждается ровно в том же адресе, а два ответа на вопрос «кто к нам
 * пришёл» разъехались бы при первой же правке.
 */
function clientAddress(req) {
  if (CLIENT_IP_HEADER) {
    const raw = req.headers[CLIENT_IP_HEADER];
    const value = Array.isArray(raw) ? raw[0] : raw;
    // Cut the length: the key goes into a Map that is capped by count, not by
    // size, and a header is attacker-controlled text.
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 64);
  }
  return req.ip || 'unknown';
}

function rateLimitKey(req) {
  return clientAddress(req);
}

app.disable('x-powered-by');
// Nginx is the only public listener. Trusting loopback makes Express resolve
// the real client address from X-Forwarded-For instead of rate-limiting every
// Cloudflare client as 127.0.0.1.
app.set('trust proxy', 'loopback');
app.use(cors({ origin: '*' }));
/**
 * Раздача фото профиля считается отдельно от остального (v4.32.722): лента и
 * список участников группы тянут десятки лиц разом, и общие 30 запросов в
 * минуту съедались бы картинками — вместе с синхронизацией того же адреса.
 */
const AVATAR_IMG_PATH_RE = /^\/v1\/avatar\/[A-Za-z0-9_-]{43}\/img$/;
const AVATAR_IMG_RATE_LIMIT = 600;

app.use((req, res, next) => {
  const now = Date.now();
  const image = req.method === 'GET' && AVATAR_IMG_PATH_RE.test(req.path);
  const key = image ? `img:${rateLimitKey(req)}` : rateLimitKey(req);
  const limit = image ? AVATAR_IMG_RATE_LIMIT : RATE_LIMIT;
  const bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.startedAt >= RATE_WINDOW_MS) {
    if (rateBuckets.size >= MAX_RATE_BUCKETS) {
      const oldest = rateBuckets.keys().next().value;
      if (oldest !== undefined) rateBuckets.delete(oldest);
    }
    rateBuckets.set(key, { startedAt: now, count: 1 });
    return next();
  }
  bucket.count += 1;
  if (bucket.count > limit) return res.status(429).json({ error: 'rate_limited' });
  return next();
});
// Reserve by the route's permitted decoded size, before reading any body.
// Content-Length cannot describe chunked bodies or decompressed JSON size.
app.use(createBodyParser({
  defaultBytes: DEFAULT_JSON_BODY_BYTES,
  vaultBytes: MAX_BODY_BYTES,
  syncPushBytes: SYNC_PUSH_BODY_BYTES,
  mediaBytes: MEDIA_BODY_BYTES,
  publicPostBytes: PUBLIC_POST_BODY_BYTES,
}));
setInterval(() => {
  const cutoff = Date.now() - RATE_WINDOW_MS;
  for (const [key, bucket] of rateBuckets) {
    if (bucket.startedAt < cutoff) rateBuckets.delete(key);
  }
}, RATE_WINDOW_MS).unref();

/**
 * Потолок вложенности канонизации (v4.32.614).
 *
 * `canonicalize` рекурсивна, а `JSON.parse` — нет: тело `{"a":{"a":{"a":…`
 * глубиной в пять тысяч уровней разбирается без единой жалобы, после чего
 * первая же канонизация уходит в RangeError «Maximum call stack size
 * exceeded». Пока это происходило в синхронном обработчике, express ловил
 * бросок сам; но `PUT /v1/cloud-vault/:accountId` и `POST …/media/put`
 * объявлены async, а express 4 промисов не ловит — бросок становился
 * unhandledRejection, и node 22 по умолчанию убивает такой процесс. То есть
 * один запрос без единой подписи гасил сервис целиком: и хранилище, и
 * синхронизацию, и переписку.
 *
 * Шестьдесят четыре уровня — с большим запасом: самая глубокая настоящая
 * нагрузка (пакет мутаций синхронизации) укладывается в шесть.
 */
const CANONICAL_MAX_DEPTH = 64;

function canonicalize(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= CANONICAL_MAX_DEPTH) throw new RangeError('canonical_depth_exceeded');
  if (Array.isArray(value)) return value.map((item) => canonicalize(item, depth + 1));
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, canonicalize(value[key], depth + 1)]),
  );
}

function stableStringify(value) {
  return JSON.stringify(canonicalize(value));
}

/**
 * Каноническая форма или null. Все проверки подписи сверяют присланную строку
 * с канонизацией разобранного объекта, и «канонизировать не удалось» для них —
 * ровно то же самое, что «не совпало»: подпись не подтверждена. Отдельного
 * кода ответа это не заслуживает, а вот падения — тем более.
 */
function safeStableStringify(value) {
  try {
    return stableStringify(value);
  } catch {
    return null;
  }
}

function decodeBase64(value, maxBytes) {
  if (typeof value !== 'string' || !PUBLIC_KEY_RE.test(value)) return null;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length === 0 || bytes.toString('base64') !== value) return null;
  if (bytes.length > maxBytes) return null;
  return bytes;
}

function accountIdFromPublicKeyB64(publicKeyB64) {
  const publicKey = decodeBase64(publicKeyB64, 32);
  if (!publicKey || publicKey.length !== 32) return null;
  return createHash('sha256').update(publicKey).digest('hex').slice(0, 32);
}

function isVerifiableAccountId(accountId, accountPublicKeyB64) {
  return accountId === accountIdFromPublicKeyB64(accountPublicKeyB64);
}

function validOptionalLegacyAccountId(value) {
  return value == null || (typeof value === 'string' && ACCOUNT_ID_RE.test(value));
}

function existingFileOwner(accountId) {
  const file = accountFile(accountId);
  if (!file || !fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).ownerPublicKeyB64 || null;
  } catch {
    return null;
  }
}

function resolveEffectiveAccountId(requestedAccountId, payload) {
  const ownerPublicKeyB64 = payload.accountPublicKeyB64 || payload.publicKeyB64;
  const legacyAccountId = payload.legacyAccountId;
  const requestedExists = syncDb.hasAccount(requestedAccountId) || !!existingFileOwner(requestedAccountId);
  if (isVerifiableAccountId(requestedAccountId, ownerPublicKeyB64) && requestedExists) return requestedAccountId;
  if (!legacyAccountId || legacyAccountId === requestedAccountId) {
    return requestedAccountId;
  }
  if (legacyAccountId && legacyAccountId !== requestedAccountId) {
    if (!ACCOUNT_ID_RE.test(legacyAccountId)) return null;
    const knownOwner = syncDb.accountOwnerPublicKey(legacyAccountId) || existingFileOwner(legacyAccountId);
    if (knownOwner === ownerPublicKeyB64) return legacyAccountId;
  }
  // Keep an unverified requested id long enough for the creation policy to
  // return the migration error instead of conflating it with key mismatch.
  return requestedAccountId;
}

/**
 * Есть ли уже такая учётная запись — в базе синхронизации или старым файлом.
 */
function accountExists(accountId) {
  return syncDb.hasAccount(accountId) || !!existingFileOwner(accountId);
}

function accountCreationAllowed(requestedAccountId, effectiveAccountId, payload) {
  if (isVerifiableAccountId(requestedAccountId, payload.accountPublicKeyB64 || payload.publicKeyB64)) return true;
  // Legacy ids may still be used to access an already-created account during
  // migration, but a new account must use the public-key-bound id.
  return syncDb.hasAccount(effectiveAccountId) || !!existingFileOwner(effectiveAccountId);
}

/**
 * Один и тот же отказ и на «ключ не тот», и на «такого аккаунта ещё нет».
 *
 * v4.32.614: первый случай отвечал 403, второй — 426, и эту разницу видел кто
 * угодно. Запрос подписан ключом самого спрашивающего, а идентификатор
 * аккаунта — это sha256 открытого ключа, то есть он выводится из did:key,
 * которым человек делится с каждым собеседником. Два разных кода превращали
 * сервер в справочную «есть ли у владельца этого did учётная запись здесь».
 * Причина остаётся в журнале сервера, наружу уходит один ответ.
 */
function accountAccessDenied(reason, requestedAccountId) {
  if (reason !== 'account_key_mismatch') {
    console.warn('cloud-vault account access denied', reason, requestedAccountId);
  }
  return { error: 'account_key_mismatch', status: 403 };
}

/**
 * Что именно подписывает ключ профиля, чтобы имя указало на него (v4.32.607).
 *
 * Строка привязывает ключ к конкретному имени, конкретному аккаунту и
 * конкретному профилю. Без имени подпись переносилась бы на любое другое имя
 * того же аккаунта; без аккаунта — чужую подпись можно было бы предъявить как
 * свою; без номера профиля два профиля одного аккаунта менялись бы именами.
 */
function usernameDirectoryBinding(username, accountId, ownerProfileId, subject = null) {
  const base = `airchat-username-directory:v1:${username}:${accountId}:${ownerProfileId}`;
  // v4.32.937: предмет дописывается к строке, а не встраивается в неё, и
  // только когда он есть. Так подпись аккаунта, сделанная клиентом любой
  // прежней версии, сходится побайтово, а подпись под адресом группы не
  // переносится на имя самого человека — и наоборот.
  return subject ? `${base}:${subject.kind}:${subject.id}` : base;
}

/**
 * Публичный идентификатор группы или канала (`publicIdFor` на клиенте): две
 * буквы вида и десять знаков алфавита Крокфорда. Проверяется здесь потому,
 * что уходит он наружу в ответе справочника — по нему открывают канал.
 */
const SUBJECT_ID_RE = /^(GR|CH)-[0-9A-Z]{5}-[0-9A-Z]{5}$/;

/**
 * Предмет заявки: за именем стоит группа или канал, а не профиль.
 *
 * `undefined` — предмета нет (обычное имя аккаунта). `null` — предмет есть, но
 * заявка испорчена: один из двух признаков без второго, чужой вид, не тот
 * алфавит. Разводить их обязательно: молчаливое «считаем, что аккаунт»
 * означало бы, что сломанный клиент занимает имя человека под адрес канала.
 */
function readClaimSubject(payload) {
  if (payload.subjectKind == null && payload.subjectId == null) return undefined;
  if (payload.subjectKind !== 'group' && payload.subjectKind !== 'channel') return null;
  if (typeof payload.subjectId !== 'string' || !SUBJECT_ID_RE.test(payload.subjectId)) return null;
  // Вид и приставка обязаны сойтись: иначе канал CH… заявлялся бы группой, и
  // ответ справочника отправил бы вызывающего не на тот экран.
  const prefix = payload.subjectKind === 'channel' ? 'CH' : 'GR';
  if (!payload.subjectId.startsWith(`${prefix}-`)) return null;
  return { kind: payload.subjectKind, id: payload.subjectId };
}

/** Предел имени в справочнике — тот же, что у имени в приложении. */
const DIRECTORY_DISPLAY_NAME_MAX = 40;

/**
 * Имя владельца для справочника (v4.32.722): без управляющих символов и меток
 * направления письма (U+202E разворачивал бы имя на чужом экране), не длиннее
 * предела. Пустое и невидимое — `null`: «имени нет», а не пустая строка.
 */
function cleanDirectoryDisplayName(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    // eslint-disable-next-line no-control-regex -- вырезание control-символов из недоверенного ввода и есть цель
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u115F\u1160\u2800\u3164\uFFA0]/g, '')
    .trim();
  const cut = Array.from(cleaned).slice(0, DIRECTORY_DISPLAY_NAME_MAX).join('').trim();
  return cut || null;
}

function verifySignedPayload(rawPayload, signature) {
  if (typeof rawPayload !== 'string' || rawPayload.length > MAX_BODY_BYTES) return null;
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) return null;
  let payload;
  try {
    payload = JSON.parse(rawPayload);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const canonicalPayload = safeStableStringify(payload);
  if (canonicalPayload === null || canonicalPayload !== rawPayload) return null;
  const publicKey = decodeBase64(payload.publicKeyB64, 32);
  const sig = decodeBase64(signature, 64);
  if (!publicKey || publicKey.length !== 32 || !sig || sig.length !== 64) return null;
  if (!ed25519.verify(sig, Buffer.from(rawPayload), publicKey)) return null;
  if (payload.v !== 1 || typeof payload.timestamp !== 'number' || !Number.isSafeInteger(payload.timestamp)) return null;
  if (Math.abs(Date.now() - payload.timestamp) > MAX_CLOCK_SKEW_MS) return null;
  if (typeof payload.accountId !== 'string' || !ACCOUNT_ID_RE.test(payload.accountId)) return null;
  if (typeof payload.nonce !== 'string' || !NONCE_RE.test(payload.nonce)) return null;
  return payload;
}

function accountFile(accountId) {
  if (!ACCOUNT_ID_RE.test(accountId)) return null;
  return path.join(DATA_DIR, `${accountId}.json`);
}

function noStore(res) {
  res.set('cache-control', 'no-store');
}

function withAccountWriteLock(accountId, operation) {
  const previous = accountWriteLocks.get(accountId) || Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    const lockPath = path.join(DATA_DIR, `.account-${accountId}.lock`);
    const deadline = Date.now() + ACCOUNT_LOCK_TIMEOUT_MS;
    let fd = null;
    const lockToken = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
    let heartbeat = null;
    while (fd === null) {
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeFileSync(fd, lockToken);
      } catch (error) {
        if (error?.code !== 'EEXIST' || Date.now() >= deadline) throw error;
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > ACCOUNT_LOCK_STALE_MS) fs.unlinkSync(lockPath);
        } catch { /* another writer removed or replaced the lock */ }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    heartbeat = setInterval(() => {
      try { fs.utimesSync(lockPath, new Date(), new Date()); } catch { /* owner is releasing */ }
    }, Math.max(1000, Math.floor(ACCOUNT_LOCK_STALE_MS / 3)));
    heartbeat.unref?.();
    try {
      return await operation();
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      try { fs.closeSync(fd); } catch { /* already closed */ }
      try {
        if (fs.readFileSync(lockPath, 'utf8') === lockToken) fs.unlinkSync(lockPath);
      } catch { /* stale cleanup handles leftovers */ }
    }
  });
  accountWriteLocks.set(accountId, current);
  return current.finally(() => {
    if (accountWriteLocks.get(accountId) === current) accountWriteLocks.delete(accountId);
  });
}

function validateSyncRequest(payload, accountId, op) {
  if (!payload || payload.op !== op || payload.accountId !== accountId) return null;
  if (!validOptionalLegacyAccountId(payload.legacyAccountId)) return null;
  if (typeof payload.deviceId !== 'string' || !DEVICE_ID_RE.test(payload.deviceId)) return null;
  if (
    typeof payload.devicePublicKeyB64 !== 'string' ||
    decodeBase64(payload.devicePublicKeyB64, 32)?.length !== 32 ||
    payload.devicePublicKeyB64 !== payload.publicKeyB64
  ) return null;
  if (payload.accountPublicKeyB64 != null && (
    typeof payload.accountPublicKeyB64 !== 'string' ||
    decodeBase64(payload.accountPublicKeyB64, 32)?.length !== 32
  )) return null;
  if (payload.deviceLabel != null && (typeof payload.deviceLabel !== 'string' || payload.deviceLabel.length > 128)) return null;
  let deviceInfo = null;
  if (payload.deviceInfo != null) {
    const info = payload.deviceInfo;
    if (
      !info || typeof info !== 'object' || Array.isArray(info) ||
      typeof info.platform !== 'string' || !DEVICE_PLATFORM_RE.test(info.platform) ||
      typeof info.model !== 'string' || info.model.length < 1 || info.model.length > 96 ||
      typeof info.osVersion !== 'string' || info.osVersion.length > 32 ||
      typeof info.appVersion !== 'string' || info.appVersion.length < 1 || info.appVersion.length > 32
    ) return null;
    deviceInfo = {
      platform: info.platform,
      model: info.model,
      osVersion: info.osVersion,
      appVersion: info.appVersion,
    };
  }
  if (op === 'pull') {
    if (payload.cursor !== null && (
      typeof payload.cursor !== 'string' || !/^\d+$/.test(payload.cursor) ||
      !Number.isSafeInteger(Number(payload.cursor))
    )) return null;
    if (!Number.isSafeInteger(payload.limit) || payload.limit < 1 || payload.limit > SYNC_MAX_LIMIT) return null;
    if (payload.ownerProfileId != null && (
      !Number.isSafeInteger(payload.ownerProfileId) || payload.ownerProfileId < 1 || payload.ownerProfileId > 1_000_000
    )) return null;
  }
  if (op === 'push') {
    if (!Array.isArray(payload.mutations) || payload.mutations.length > SYNC_MAX_MUTATIONS) return null;
    const mutations = payload.mutations.map(validateMutation);
    if (mutations.some((mutation) => mutation === null)) return null;
    return { ...payload, accountPublicKeyB64: payload.accountPublicKeyB64 || payload.publicKeyB64, mutations, deviceInfo };
  }
  if (op === 'claim_username' || op === 'release_username') {
    // Профиль 0 — основной, дальше идут дополнительные (их максимум четыре на
    // seed-фразу). Верхняя граница взята той же, что у курсоров pull.
    if (
      !Number.isSafeInteger(payload.ownerProfileId) ||
      payload.ownerProfileId < 0 || payload.ownerProfileId > 1_000_000
    ) return null;
    // v4.32.937: за именем может стоять группа или канал.
    const subject = readClaimSubject(payload);
    if (subject === null) return null;
    if (op === 'claim_username') {
      // v4.32.548: имя из списка оставленных приложению открывает только
      // подписанная бумага на галочку. Она едет в том же payload, а значит
      // накрыта подписью запроса: подменить её по дороге нельзя. Проверяется
      // она здесь, а не берётся на слово: клиент можно пересобрать, и если бы
      // сервер верил присланному «мне разрешено», список не значил бы ничего.
      if (payload.badge != null && (typeof payload.badge !== 'string' || payload.badge.length > MAX_GRANT_LEN)) return null;
      // Parse the canonical name before checking its profile-key binding.
      const username = normalizeLookupUsername(payload.username);
      if (!username) return null;
      // v4.32.607: ключ профиля для справочника. Необязателен — старый клиент
      // его не шлёт, и имя тогда просто остаётся без владельца, — но если он
      // есть, к нему обязана прилагаться подпись ЭТИМ ключом. Запрос подписан
      // ключом аккаунта, а ключ переписки у дополнительных профилей другой:
      // без своей подписи владелец имени направил бы `@name` на чужой ключ.
      let profilePublicKeyB64 = null;
      if (payload.profilePublicKeyB64 != null || payload.profileProof != null) {
        const profileKey = typeof payload.profilePublicKeyB64 === 'string'
          ? decodeBase64(payload.profilePublicKeyB64, 32)
          : null;
        const proof = typeof payload.profileProof === 'string' && SIGNATURE_RE.test(payload.profileProof)
          ? decodeBase64(payload.profileProof, 64)
          : null;
        if (!profileKey || profileKey.length !== 32 || !proof || proof.length !== 64) return null;
        const bound = usernameDirectoryBinding(username, accountId, payload.ownerProfileId, subject || null);
        let ok = false;
        try {
          ok = ed25519.verify(proof, Buffer.from(bound, 'utf8'), profileKey);
        } catch { ok = false; }
        if (!ok) return null;
        profilePublicKeyB64 = payload.profilePublicKeyB64;
      }
      // A badge authorizes its verified profile, not a sibling profile or a group.
      const unlocked = !subject && payload.badge
        ? grantedUsername(payload.badge, didKeyFromPublicKeyB64(profilePublicKeyB64 || payload.accountPublicKeyB64 || payload.publicKeyB64))
        : null;
      if (!normalizeClaimableUsername(username, unlocked)) return null;
      // v4.32.722: имя, которым владелец назвался, — для карточки, открытой
      // по @имени незнакомцем. Накрыто подписью запроса, как и всё в payload.
      // Необязательно; не-строка — отказ, а не молчаливый пропуск: так
      // сломанный клиент виден сразу. Чистится здесь же, потому что уходит
      // оно любому, кто спросит имя.
      if (payload.displayName != null && (typeof payload.displayName !== 'string' || payload.displayName.length > 400)) return null;
      const displayName = cleanDirectoryDisplayName(payload.displayName);
      return {
        ...payload,
        username,
        profilePublicKeyB64,
        displayName,
        subject: subject || null,
        accountPublicKeyB64: payload.accountPublicKeyB64 || payload.publicKeyB64,
        deviceInfo,
      };
    }
    return {
      ...payload,
      subject: subject || null,
      accountPublicKeyB64: payload.accountPublicKeyB64 || payload.publicKeyB64,
      deviceInfo,
    };
  }
  if (op === 'media_put' || op === 'media_get' || op === 'media_delete' || op === 'media_reference') {
    if (typeof payload.mediaId !== 'string' || !MEDIA_ID_RE.test(payload.mediaId)) return null;
    if (op === 'media_put') {
      if (
        typeof payload.ciphertextB64 !== 'string' ||
        !decodeBase64(payload.ciphertextB64, MEDIA_MAX_CIPHERTEXT_BYTES) ||
        payload.ciphertextB64.length > MEDIA_MAX_CIPHERTEXT_BYTES * 2
      ) return null;
      if (payload.mime != null && (typeof payload.mime !== 'string' || payload.mime.length > 100)) return null;
    }
    if (op === 'media_reference' && (
      typeof payload.referenceId !== 'string' || !MEDIA_REFERENCE_ID_RE.test(payload.referenceId) ||
      typeof payload.present !== 'boolean'
    )) return null;
    return { ...payload, accountPublicKeyB64: payload.accountPublicKeyB64 || payload.publicKeyB64, deviceInfo };
  }
  return { ...payload, accountPublicKeyB64: payload.accountPublicKeyB64 || payload.publicKeyB64, deviceInfo };
}

function sessionGeo(req) {
  // Заголовки cf-* читаем, только если развёртывание прямо об этом сказало:
  // иначе «страна сессии» — поле, которое клиент заполняет сам, а список
  // активных сессий перестаёт замечать вход из другой страны.
  const country = TRUST_GEO_HEADERS ? String(req.get('cf-ipcountry') || '').trim().toUpperCase() : '';
  const rawCity = TRUST_GEO_HEADERS ? String(req.get('cf-ipcity') || '').trim() : '';
  const city = rawCity
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 64) || null;
  // v4.32.595: Cloudflare стоит не перед каждым развёртыванием — перед нашим
  // его нет вовсе, и заголовка не было ни в одном запросе: в «Активных
  // сессиях» каждое устройство показывалось как «Регион не определён». Своя
  // таблица RIR отвечает на том же сервере, адрес никому наружу не уходит.
  // Заголовок остаётся главнее: он знает ещё и город.
  const countryCode = /^[A-Z]{2}$/.test(country)
    ? country
    : lookupCountry(clientAddress(req), DATA_DIR);
  return { countryCode, city };
}

function authenticateLegacyVaultRequest(req, accountId, op) {
  const payload = verifySignedPayload(req.body?.payload, req.body?.signature);
  if (!payload || payload.op !== op || payload.accountId !== accountId) {
    return { error: 'invalid_signature' };
  }
  if (typeof payload.deviceId !== 'string' || !DEVICE_ID_RE.test(payload.deviceId)
    || typeof payload.devicePublicKeyB64 !== 'string'
    || payload.devicePublicKeyB64 !== payload.publicKeyB64
    || typeof payload.accountPublicKeyB64 !== 'string'
    || decodeBase64(payload.accountPublicKeyB64, 32)?.length !== 32) {
    return { error: 'invalid_sync_request' };
  }
  const effectiveAccountId = resolveEffectiveAccountId(accountId, payload);
  if (!effectiveAccountId) return accountAccessDenied('account_key_mismatch', accountId);
  if (!accountCreationAllowed(accountId, effectiveAccountId, payload)) {
    return accountAccessDenied('legacy_account_id_requires_migration', accountId);
  }
  if (!accountExists(effectiveAccountId)) return accountAccessDenied('account_not_enrolled', accountId);
  const account = syncDb.ensureAccount(effectiveAccountId, payload.accountPublicKeyB64);
  if (!account.ok) return { error: account.reason, status: 403 };
  const device = syncDb.ensureDevice(
    effectiveAccountId,
    payload.deviceId,
    payload.devicePublicKeyB64,
    null,
    null,
    sessionGeo(req),
    false,
    SYNC_DEVICE_POLICY,
  );
  if (!device.ok) return { error: device.reason, status: 403 };
  if (!syncDb.consumeNonce(effectiveAccountId, payload.nonce)) return { error: 'replayed_request' };
  return { payload, accountId: effectiveAccountId };
}

function authenticateSyncRequest(req, accountId, op) {
  const payload = verifySignedPayload(req.body?.payload, req.body?.signature);
  const checked = validateSyncRequest(payload, accountId, op);
  if (!checked) return { error: 'invalid_sync_request' };
  const effectiveAccountId = resolveEffectiveAccountId(accountId, checked);
  if (!effectiveAccountId) return accountAccessDenied('account_key_mismatch', accountId);
  if (!accountCreationAllowed(accountId, effectiveAccountId, checked)) {
    return accountAccessDenied('legacy_account_id_requires_migration', accountId);
  }
  // v4.32.614: ключ аккаунта и ключ подписи — разные поля, и первый может
  // назвать кто угодно: он лежит внутри did:key, которым человек делится с
  // каждым собеседником. Прежде такой запрос заводил учётную запись на чужой
  // ключ — заочно, ещё до того, как владелец вообще открыл приложение. Здесь
  // учётная запись только находится; появляется она при привязке устройства,
  // где подпись ставит её собственный ключ.
  if (!accountExists(effectiveAccountId)) return accountAccessDenied('account_not_enrolled', accountId);
  const account = syncDb.ensureAccount(effectiveAccountId, checked.accountPublicKeyB64);
  if (!account.ok) return { error: account.reason, status: 403 };
  const device = syncDb.ensureDevice(
    effectiveAccountId,
    checked.deviceId,
    checked.devicePublicKeyB64 || null,
    checked.deviceLabel || null,
    checked.deviceInfo,
    sessionGeo(req),
    false,
    SYNC_DEVICE_POLICY,
  );
  if (!device.ok) return { error: device.reason, status: 403 };
  if (!syncDb.consumeNonce(effectiveAccountId, checked.nonce)) return { error: 'replayed_request' };
  return { payload: checked, accountId: effectiveAccountId };
}

function authenticateDeviceEnrollment(req, accountId) {
  const payload = verifySignedPayload(req.body?.payload, req.body?.signature);
  if (!payload || payload.op !== 'enroll' || payload.accountId !== accountId
    || payload.accountPublicKeyB64 !== payload.publicKeyB64
    || typeof payload.devicePublicKeyB64 !== 'string'
    || !validOptionalLegacyAccountId(payload.legacyAccountId)) {
    return { error: 'invalid_enrollment' };
  }
  // Reuse the strict device metadata validator while keeping the seed key as
  // the signer for this one-time enrollment request.
  const checked = validateSyncRequest(
    { ...payload, op: 'list_devices', publicKeyB64: payload.devicePublicKeyB64 },
    accountId,
    'list_devices',
  );
  if (!checked) return { error: 'invalid_enrollment' };
  const effectiveAccountId = resolveEffectiveAccountId(accountId, payload);
  if (!effectiveAccountId) return accountAccessDenied('account_key_mismatch', accountId);
  if (!accountCreationAllowed(accountId, effectiveAccountId, payload)) {
    return accountAccessDenied('legacy_account_id_requires_migration', accountId);
  }
  const account = syncDb.ensureAccount(effectiveAccountId, payload.accountPublicKeyB64);
  if (!account.ok) return { error: account.reason, status: 403 };
  const device = syncDb.ensureDevice(
    effectiveAccountId,
    checked.deviceId,
    checked.devicePublicKeyB64,
    checked.deviceLabel || null,
    checked.deviceInfo,
    sessionGeo(req),
    true,
    { ...SYNC_DEVICE_POLICY, maxActiveDevices: SYNC_MAX_ACTIVE_DEVICES },
  );
  if (!device.ok) return { error: device.reason, status: 403 };
  if (!syncDb.consumeNonce(effectiveAccountId, payload.nonce)) return { error: 'replayed_request' };
  return { payload: checked, accountId: effectiveAccountId };
}

// Что именно выложено (v4.32.721): деплой кладёт рядом release.json с версией
// и commit SHA. Без файла — null, а не выдуманная версия.
const RELEASE_INFO = (() => {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'release.json'), 'utf8'));
    const pick = (value) => (typeof value === 'string' && value.length > 0 && value.length <= 64 ? value : null);
    return { version: pick(raw.version), commit: pick(raw.commit), builtAt: pick(raw.builtAt) };
  } catch {
    return null;
  }
})();

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'airchat-cloud-vault-example', release: RELEASE_INFO });
});

app.get('/v1/cloud-vault/:accountId', (_req, res) => {
  noStore(res);
  return res.status(410).json({ error: 'legacy_get_disabled' });
});

app.post('/v1/cloud-vault/:accountId/get', (req, res) => {
  noStore(res);
  const auth = authenticateLegacyVaultRequest(req, req.params.accountId, 'get');
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  const file = accountFile(auth.accountId);
  if (!file) return res.status(400).json({ error: 'invalid_account_id' });
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'not_found' });
  try {
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!stored.ownerPublicKeyB64 || stored.ownerPublicKeyB64 !== auth.payload.accountPublicKeyB64) {
      return res.status(403).json({ error: 'account_key_mismatch' });
    }
    return res.json(stored.envelope);
  } catch {
    return res.status(500).json({ error: 'vault_unreadable' });
  }
});

app.put('/v1/cloud-vault/:accountId', async (req, res) => {
  noStore(res);
  const auth = authenticateLegacyVaultRequest(req, req.params.accountId, 'put');
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  const effectiveAccountId = auth.accountId;
  const file = accountFile(effectiveAccountId);
  if (!file) return res.status(400).json({ error: 'invalid_account_id' });
  const payload = auth.payload;
  const envelope = payload.envelope;
  if (
    !envelope ||
    envelope.v !== 1 ||
    envelope.accountId !== req.params.accountId ||
    typeof envelope.savedAt !== 'number' ||
    !Number.isSafeInteger(envelope.savedAt) ||
    envelope.savedAt < 0 ||
    envelope.savedAt > Date.now() + MAX_CLOCK_SKEW_MS ||
    typeof envelope.saltB64 !== 'string' ||
    decodeBase64(envelope.saltB64, 16)?.length !== 16 ||
    !Number.isSafeInteger(envelope.iters) ||
    envelope.iters < MIN_KDF_ITERS ||
    envelope.iters > MAX_KDF_ITERS ||
    typeof envelope.blobB64 !== 'string' ||
    !decodeBase64(envelope.blobB64, MAX_BODY_BYTES) ||
    envelope.blobB64.length > MAX_BODY_BYTES * 2
  ) return res.status(400).json({ error: 'invalid_envelope' });

  try {
    return await withAccountWriteLock(effectiveAccountId, async () => {
      fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
      if (fs.existsSync(file)) {
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!stored.ownerPublicKeyB64 || stored.ownerPublicKeyB64 !== payload.accountPublicKeyB64) {
          return res.status(403).json({ error: 'account_key_mismatch' });
        }
        if (stored.envelope && Number.isSafeInteger(stored.envelope.savedAt)
          && envelope.savedAt < stored.envelope.savedAt) {
          return res.status(409).json({ error: 'stale_snapshot' });
        }
      }
      let temporary = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
      try {
        const storedJson = JSON.stringify({
          v: 1,
          ownerPublicKeyB64: payload.accountPublicKeyB64,
          envelope,
        });
        assertFileStorageBudget(DATA_DIR, Buffer.byteLength(storedJson));
        fs.writeFileSync(temporary, storedJson, { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, file);
        temporary = null;
        return res.json({ ok: true, savedAt: envelope.savedAt });
      } finally {
        if (temporary) {
          try { fs.unlinkSync(temporary); } catch { /* best-effort cleanup */ }
        }
      }
    });
  } catch (error) {
    return res.status(error?.status === 507 ? 507 : 500).json({ error: error?.status === 507 ? error.message : 'vault_write_failed' });
  }
});

function mediaFile(accountId, mediaId) {
  if (!ACCOUNT_ID_RE.test(accountId) || !MEDIA_ID_RE.test(mediaId)) return null;
  return path.join(DATA_DIR, 'media', accountId, `${mediaId}.bin`);
}

function mediaAccountUsage(accountId) {
  const directory = path.join(DATA_DIR, 'media', accountId);
  if (!fs.existsSync(directory)) return { bytes: 0, files: 0 };
  return fs.readdirSync(directory).reduce((usage, name) => {
    if (!MEDIA_ID_RE.test(name.replace(/\.bin$/, '')) || !name.endsWith('.bin')) return usage;
    try {
      usage.bytes += fs.statSync(path.join(directory, name)).size;
      usage.files += 1;
    } catch { /* file disappeared during inspection */ }
    return usage;
  }, { bytes: 0, files: 0 });
}

async function runMediaGc(accountId = null, now = Date.now(), graceMs = MEDIA_DELETE_GRACE_MS) {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(graceMs) || graceMs < 0) {
    throw new Error('invalid_media_gc_window');
  }
  const candidates = syncDb.mediaGcCandidates(accountId, now - graceMs, MEDIA_GC_BATCH);
  let deleted = 0;
  for (const candidate of candidates) {
    await withAccountWriteLock(candidate.accountId, async () => {
      const current = syncDb.getMedia(candidate.accountId, candidate.mediaId);
      if (!current || current.deletedAt != null || current.deleteRequestedAt == null
        || current.deleteRequestedAt > now
        || syncDb.activeMediaReferenceCount(candidate.accountId, candidate.mediaId) > 0) return;
      const file = mediaFile(candidate.accountId, candidate.mediaId);
      if (file && fs.existsSync(file)) fs.unlinkSync(file);
      if (syncDb.markMediaDeleted(candidate.accountId, candidate.mediaId, now)) deleted += 1;
    });
  }
  return { deleted };
}

const mediaGcTimer = setInterval(() => {
  void runMediaGc().catch(() => { /* the next pass retries failed accounts */ });
}, Math.max(MEDIA_DELETE_GRACE_MS, 15 * 60 * 1000));
mediaGcTimer.unref?.();

/** Уборка публичных копий: просроченные по сроку и самые давние сверх потолка. */
function runPublicPostGc(now = Date.now()) {
  const result = syncDb.gcPublicPosts({
    now,
    ttlMs: PUBLIC_POST_TTL_MS,
    maxTotalBytes: PUBLIC_POST_MAX_TOTAL_BYTES,
  });
  if (result.expired || result.evicted) {
    console.log('cloud-vault public post gc', result.expired, 'expired,', result.evicted, 'evicted');
  }
  return result;
}

const publicPostGcTimer = setInterval(() => {
  try {
    runPublicPostGc();
  } catch (error) {
    console.error('cloud-vault public post gc failed', error?.message || error);
  }
}, 60 * 60 * 1000);
publicPostGcTimer.unref?.();

/** Store opaque E2E ciphertext for a blob id; the VPS never sees the key. */
app.post('/v1/sync/:accountId/media/put', async (req, res) => {
  noStore(res);
  const accountId = req.params.accountId;
  const auth = authenticateSyncRequest(req, accountId, 'media_put');
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  const effectiveAccountId = auth.accountId;
  const payload = auth.payload;
  const file = mediaFile(effectiveAccountId, payload.mediaId);
  const bytes = Buffer.from(payload.ciphertextB64, 'base64');
  try {
    return await withAccountWriteLock(effectiveAccountId, async () => {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const previous = fs.existsSync(file) ? fs.readFileSync(file) : null;
      const previousBytes = previous?.length || 0;
      const usage = mediaAccountUsage(effectiveAccountId);
      if (!fs.existsSync(file) && usage.files >= MEDIA_MAX_FILES) {
        return res.status(413).json({ error: 'media_file_quota' });
      }
      if (usage.bytes - previousBytes + bytes.length > MEDIA_MAX_ACCOUNT_BYTES) {
        return res.status(413).json({ error: 'media_account_quota' });
      }
      assertFileStorageBudget(DATA_DIR, bytes.length);
      let temporary = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
      try {
        fs.writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, file);
        temporary = null;
        syncDb.registerMedia(effectiveAccountId, payload.mediaId, bytes.length);
        return res.json({ ok: true, mediaId: payload.mediaId, bytes: bytes.length });
      } catch (error) {
        try {
          if (previous) fs.writeFileSync(file, previous, { mode: 0o600 });
          else if (fs.existsSync(file)) fs.unlinkSync(file);
        } catch { /* preserve the original failure; the next upload can repair the record */ }
        throw error;
      } finally {
        if (temporary) {
          try { fs.unlinkSync(temporary); } catch { /* best-effort cleanup */ }
        }
      }
    });
  } catch (error) {
    return res.status(error?.status === 507 ? 507 : 500).json({ error: error?.status === 507 ? error.message : 'media_write_failed' });
  }
});

/** Record an authenticated client reference without inspecting its ciphertext. */
app.post('/v1/sync/:accountId/media/reference', (req, res) => {
  noStore(res);
  const accountId = req.params.accountId;
  const auth = authenticateSyncRequest(req, accountId, 'media_reference');
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  const effectiveAccountId = auth.accountId;
  const payload = auth.payload;
  return withAccountWriteLock(effectiveAccountId, async () => {
    const result = syncDb.setMediaReference(
      effectiveAccountId,
      payload.mediaId,
      payload.referenceId,
      payload.present,
    );
    if (!result.ok) return res.status(404).json({ error: result.reason });
    return res.json({ ok: true, mediaId: payload.mediaId, referenceId: payload.referenceId, present: payload.present });
  }).catch(() => res.status(500).json({ error: 'media_reference_failed' }));
});

/** Request deletion; physical removal is deferred until references are released. */
app.post('/v1/sync/:accountId/media/delete', (req, res) => {
  noStore(res);
  const accountId = req.params.accountId;
  const auth = authenticateSyncRequest(req, accountId, 'media_delete');
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  return withAccountWriteLock(auth.accountId, async () => {
    const result = syncDb.requestMediaDelete(auth.accountId, auth.payload.mediaId);
    if (!result.ok) return res.status(404).json({ error: result.reason });
    return res.json({
      ok: true,
      mediaId: auth.payload.mediaId,
      pending: true,
      activeReferences: result.activeReferences,
    });
  }).catch(() => res.status(500).json({ error: 'media_delete_failed' }));
});

/** Run safe account-scoped GC; only explicitly requested, unreferenced media qualify. */
app.post('/v1/sync/:accountId/media/gc', async (req, res) => {
  noStore(res);
  const accountId = req.params.accountId;
  const auth = authenticateSyncRequest(req, accountId, 'media_gc');
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  try {
    return res.json({ ok: true, ...(await runMediaGc(auth.accountId)) });
  } catch {
    return res.status(500).json({ error: 'media_gc_failed' });
  }
});

/** Return opaque E2E ciphertext for a signed account device. */
app.post('/v1/sync/:accountId/media/get', (req, res) => {
  noStore(res);
  const accountId = req.params.accountId;
  const auth = authenticateSyncRequest(req, accountId, 'media_get');
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  const media = syncDb.getMedia(auth.accountId, auth.payload.mediaId);
  if (!media || media.deletedAt != null) return res.status(404).json({ error: 'media_not_found' });
  const file = mediaFile(auth.accountId, auth.payload.mediaId);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'media_not_found' });
  try {
    const bytes = fs.readFileSync(file);
    return res.json({ mediaId: auth.payload.mediaId, ciphertextB64: bytes.toString('base64') });
  } catch {
    return res.status(500).json({ error: 'media_read_failed' });
  }
});

/**
 * Cursor-based encrypted sync. The server stores opaque ciphertext and
 * metadata needed for ordering/conflict resolution; it never decrypts rows.
 */
app.post('/v1/sync/:accountId/pull', (req, res) => {
  noStore(res);
  const accountId = req.params.accountId;
  const auth = authenticateSyncRequest(req, accountId, 'pull');
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  try {
    return res.json(syncDb.pull(
      auth.accountId,
      auth.payload.deviceId,
      auth.payload.cursor,
      auth.payload.limit,
      auth.payload.ownerProfileId ?? null,
      { idleTtlMs: SYNC_DEVICE_IDLE_TTL_MS, gcMaxRows: SYNC_GC_MAX_ROWS },
    ));
  } catch {
    return res.status(500).json({ error: 'sync_pull_failed' });
  }
});

app.post('/v1/sync/:accountId/push', (req, res) => {
  noStore(res);
  const accountId = req.params.accountId;
  const auth = authenticateSyncRequest(req, accountId, 'push');
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  try {
    const result = syncDb.push(
      auth.accountId,
      auth.payload.deviceId,
      auth.payload.mutations,
      SYNC_MAX_ACCOUNT_BYTES,
      { idleTtlMs: SYNC_DEVICE_IDLE_TTL_MS, gcMaxRows: SYNC_GC_MAX_ROWS },
    );
    return res.json(result);
  } catch (error) {
    if (error?.code === 'sync_account_quota') {
      return res.status(413).json({ error: 'sync_account_quota' });
    }
    if (error?.code === 'sync_mutation_conflict') {
      return res.status(409).json({ error: 'sync_mutation_conflict' });
    }
    return res.status(500).json({ error: 'sync_push_failed' });
  }
});

app.post('/v1/sync/:accountId/devices', (req, res) => {
  noStore(res);
  const accountId = req.params.accountId;
  const auth = authenticateSyncRequest(req, accountId, 'list_devices');
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  // Журнал едет вместе со списком: подключение, после которого устройство
  // отозвали или удалили, из списка исчезает, а из журнала — нет. Именно такая
  // пара строк и означает, что сид-фразой воспользовался не владелец.
  return res.json({
    devices: syncDb.listDevices(auth.accountId, { idleTtlMs: SYNC_DEVICE_IDLE_TTL_MS }),
    enrollments: syncDb.listEnrollments(auth.accountId),
  });
});

app.post('/v1/sync/:accountId/devices/enroll', (req, res) => {
  noStore(res);
  const accountId = req.params.accountId;
  const auth = authenticateDeviceEnrollment(req, accountId);
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  return res.json({ ok: true, deviceId: auth.payload.deviceId });
});

app.post('/v1/sync/:accountId/devices/revoke', (req, res) => {
  noStore(res);
  const accountId = req.params.accountId;
  const auth = authenticateSyncRequest(req, accountId, 'revoke_device');
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  const target = auth.payload.targetDeviceId;
  if (typeof target !== 'string' || !DEVICE_ID_RE.test(target) || target === auth.payload.deviceId) {
    return res.status(400).json({ error: 'invalid_target_device' });
  }
  return res.json({ ok: syncDb.revokeDevice(auth.accountId, target) });
});

/**
 * Реестр юзернеймов (v4.32.543).
 *
 * До него уникальность имени проверялась только среди профилей одного
 * телефона, то есть не проверялась вовсе: два незнакомых человека занимали
 * одно имя, и получатель конверта не мог сказать, от кого он. Запись идёт по
 * той же подписи, что pull/push, — занять имя может только владелец аккаунта.
 */
app.post('/v1/sync/:accountId/username/claim', (req, res) => {
  noStore(res);
  const accountId = req.params.accountId;
  const auth = authenticateSyncRequest(req, accountId, 'claim_username');
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  try {
    const result = syncDb.claimUsername(
      auth.accountId,
      auth.payload.ownerProfileId,
      auth.payload.username,
      auth.payload.profilePublicKeyB64 || null,
      auth.payload.displayName || null,
      auth.payload.subject || null,
    );
    if (!result.ok) return res.status(409).json({ error: result.reason });
    return res.json({ ok: true, username: result.username });
  } catch {
    return res.status(500).json({ error: 'username_claim_failed' });
  }
});

app.post('/v1/sync/:accountId/username/release', (req, res) => {
  noStore(res);
  const accountId = req.params.accountId;
  const auth = authenticateSyncRequest(req, accountId, 'release_username');
  if (auth.error) return res.status(auth.status || 401).json({ error: auth.error });
  try {
    return res.json({
      ok: syncDb.releaseUsername(
        auth.accountId,
        auth.payload.ownerProfileId,
        auth.payload.subject ? auth.payload.subject.id : null,
      ),
    });
  } catch {
    return res.status(500).json({ error: 'username_release_failed' });
  }
});

/**
 * Публикация, на которую разослана ссылка (v4.32.612).
 *
 * До этой версии ссылка `/l/post/<id>` искала публикацию ТОЛЬКО в базе того
 * телефона, на котором её открыли. У автора она открывалась, у всех прочих —
 * «этого поста нет». Лента ходит от человека к человеку, и у того, кто перешёл
 * по ссылке, поста может не быть никогда: он не в контактах, или был не в сети,
 * когда пост расходился.
 *
 * Что здесь лежит и чего здесь нет. Конверт ленты подписан ключом автора, но
 * не зашифрован — зашифровать его не для кого — поэтому сервер, в отличие от
 * всего остального в этой базе, видит текст и вложения. Ровно поэтому копия
 * появляется не при публикации, а при копировании ссылки: сколько ссылок
 * человек разослал, столько постов сюда и попало.
 *
 * Что проверяется. Подпись — обязательно, и не как формальность: без неё
 * подменить содержимое чужой разосланной ссылки мог бы кто угодно с доступом
 * к этому адресу. Открытая половина ключа приезжает в запросе, и did внутри
 * подписанной нагрузки обязан из неё выводиться, иначе подпись подтверждала бы
 * только саму себя. Идентификатор поста закрепляется за автором навсегда.
 */
function verifyPostEnvelope(body, expectedPostId, expectedTypes) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { payload, signature, authorPublicKeyB64 } = body;
  if (typeof payload !== 'string' || payload.length === 0) return null;
  if (Buffer.byteLength(payload, 'utf8') > PUBLIC_POST_MAX_PAYLOAD_BYTES) return null;
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) return null;
  const publicKey = decodeBase64(authorPublicKeyB64, 32);
  const sig = decodeBase64(signature, 64);
  if (!publicKey || publicKey.length !== 32 || !sig || sig.length !== 64) return null;
  if (!ed25519.verify(sig, Buffer.from(payload, 'utf8'), publicKey)) return null;
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  // Тот же канонический вид, который подписывает клиент (signature.ts#signJson).
  // Без этой сверки одна и та же подпись подошла бы к нескольким записям JSON.
  const canonicalPost = safeStableStringify(parsed);
  if (canonicalPost === null || canonicalPost !== payload) return null;
  if (!expectedTypes.includes(parsed.type)) return null;
  if (typeof parsed.postId !== 'string' || parsed.postId !== expectedPostId) return null;
  if (typeof parsed.authorDid !== 'string' || parsed.authorDid !== didKeyFromPublicKeyB64(authorPublicKeyB64)) return null;
  if (typeof parsed.ts !== 'number' || !Number.isSafeInteger(parsed.ts)) return null;
  return { parsed, payload, signature, authorPublicKeyB64 };
}

/**
 * Право записать эту копию — здесь и сейчас (v4.32.614).
 *
 * Конверт ленты подписан автором, но он же в неизменном виде лежит у каждого,
 * кому пост дошёл по сети, и отдаётся отсюда всякому, кто открыл ссылку. Одной
 * подписи конверта поэтому мало: она подтверждает авторство содержимого, а не
 * желание автора именно сейчас положить его сюда или снять отсюда. Из этого
 * росли три разных беды, и все три закрываются одним:
 *
 *   — чужую копию мог выложить кто угодно, кому конверт дошёл по ленте: он
 *     публиковал за автора то, что автор ссылкой делиться не собирался;
 *   — сохранённый ответ GET можно было отправить обратно в POST и воскресить
 *     копию, которую автор уже удалил;
 *   — старую редакцию можно было положить поверх новой, откатив правку.
 *
 * Намерение — отдельная короткая подпись тем же ключом: что делаем, с каким
 * постом, когда и с каким разовым числом. Окно времени то же, что у остальных
 * подписанных запросов, разовое число гасится тем же `consumeNonce`, что и в
 * синхронизации (пространство имён своё: у публикаций аккаунта здесь нет).
 * Ключ намерения обязан совпасть с ключом, которым подписан сам конверт.
 */
function verifyPostIntent(body, expectedPostId, expectedAct, authorPublicKeyB64) {
  const intent = body && typeof body === 'object' ? body.intent : null;
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) return null;
  const { payload, signature } = intent;
  if (typeof payload !== 'string' || payload.length === 0) return null;
  if (Buffer.byteLength(payload, 'utf8') > PUBLIC_POST_INTENT_MAX_BYTES) return null;
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) return null;
  const publicKey = decodeBase64(authorPublicKeyB64, 32);
  const sig = decodeBase64(signature, 64);
  if (!publicKey || publicKey.length !== 32 || !sig || sig.length !== 64) return null;
  if (!ed25519.verify(sig, Buffer.from(payload, 'utf8'), publicKey)) return null;
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const canonical = safeStableStringify(parsed);
  if (canonical === null || canonical !== payload) return null;
  if (![1, 2].includes(parsed.v) || !(Array.isArray(expectedAct) ? expectedAct : [expectedAct]).includes(parsed.act)) return null;
  if (parsed.v === 2 && parsed.act !== 'state' && (!Number.isSafeInteger(parsed.expectedRevision) || parsed.expectedRevision < 0 || parsed.expectedRevision >= Number.MAX_SAFE_INTEGER)) return null;
  if (typeof parsed.postId !== 'string' || parsed.postId !== expectedPostId) return null;
  if (typeof parsed.publicKeyB64 !== 'string' || parsed.publicKeyB64 !== authorPublicKeyB64) return null;
  if (typeof parsed.ts !== 'number' || !Number.isSafeInteger(parsed.ts)) return null;
  if (Math.abs(Date.now() - parsed.ts) > MAX_CLOCK_SKEW_MS) return null;
  if (typeof parsed.nonce !== 'string' || !NONCE_RE.test(parsed.nonce)) return null;
  return parsed;
}

/** Разовые числа публикаций живут отдельно от аккаунтных: аккаунта здесь нет. */
function postNonceScope(authorDid) {
  return `post:${authorDid}`;
}

app.post('/v1/post/:postId', (req, res) => {
  noStore(res);
  const postId = req.params.postId;
  if (!isValidPostId(postId)) return res.status(400).json({ error: 'invalid_post_id' });
  // Репост — такая же запись ленты со своим id, и ссылку на него копируют так же.
  const envelope = verifyPostEnvelope(req.body, postId, ['feed_post', 'feed_repost']);
  if (!envelope) return res.status(400).json({ error: 'invalid_post_envelope' });
  const intent = verifyPostIntent(req.body, postId, ['put', 'publish', 'refresh'], envelope.authorPublicKeyB64);
  if (!intent) return res.status(400).json({ error: 'invalid_post_intent' });
  if (intent.v !== 2 || !['publish', 'refresh'].includes(intent.act)) return res.status(426).json({ error: 'public_post_upgrade_required' });
  try {
    if (!syncDb.consumeNonce(postNonceScope(envelope.parsed.authorDid), intent.nonce)) {
      return res.status(409).json({ error: 'replayed_post_intent' });
    }
    const result = syncDb.putPublicPost(
      postId,
      envelope.parsed.authorDid,
      envelope.authorPublicKeyB64,
      envelope.payload,
      envelope.signature,
      {
        action: intent.act,
        expectedRevision: intent.expectedRevision,
        maxBytes: PUBLIC_POST_MAX_AUTHOR_BYTES,
        maxPosts: PUBLIC_POST_MAX_AUTHOR_POSTS,
      },
    );
    if (!result.ok) {
      return res.status(result.reason === 'public_post_owned' ? 403 : result.reason === 'public_post_revision_conflict' || result.reason === 'public_post_inactive' ? 409 : 413).json({ error: result.reason });
    }
    return res.json({ ok: true, postId, bytes: result.bytes, revision: result.revision, active: true });
  } catch {
    return res.status(500).json({ error: 'public_post_write_failed' });
  }
});

app.post('/v1/post/:postId/state', (req, res) => {
  noStore(res);
  const postId = req.params.postId;
  if (!isValidPostId(postId)) return res.status(400).json({ error: 'invalid_post_id' });
  const key = req.body?.authorPublicKeyB64;
  const intent = verifyPostIntent(req.body, postId, 'state', key);
  if (!intent || intent.v !== 2) return res.status(400).json({ error: 'invalid_post_intent' });
  if (!syncDb.consumeNonce(postNonceScope(`key:${key}`), intent.nonce)) return res.status(409).json({ error: 'replayed_post_intent' });
  const state = syncDb.publicPostState(postId, key);
  if (!state.ok) return res.status(403).json({ error: state.reason });
  return res.json(state);
});

app.get('/v1/post/:postId', (req, res) => {
  noStore(res);
  const postId = req.params.postId;
  if (!isValidPostId(postId)) return res.status(400).json({ error: 'invalid_post_id' });
  try {
    const row = syncDb.getPublicPost(postId);
    if (!row) return res.status(404).json({ error: 'public_post_not_found' });
    return res.json({
      postId: row.postId,
      payload: row.payload,
      signature: row.signature,
      authorPublicKeyB64: row.authorPublicKeyB64,
      updatedAt: row.updatedAt,
      revision: syncDb.publicPostState(postId, row.authorPublicKeyB64).revision,
    });
  } catch {
    return res.status(500).json({ error: 'public_post_read_failed' });
  }
});

/**
 * Снять копию. Удаление поста у автора обязано убирать и его — иначе ссылка
 * продолжала бы открывать то, что человек уже стёр.
 */
/**
 * Снять копию по ссылке (v4.32.941).
 *
 * До этой версии запрос требовал подписанный конверт `feed_delete` — ровно
 * тот, которым запись стирают у всех. Человек, всего лишь отзывающий ссылку,
 * отдавал серверу бессрочное разрешение убить свою же публикацию у каждого
 * контакта: конверт действителен всегда, рассылке его хватит, а надгробие
 * необратимо. Отзыв ссылки и удаление записи — разные действия, и разрешение
 * у них теперь тоже разное.
 *
 * Хватает намерения: оно подписано автором, названо этим постом, действием
 * `del` и разовым числом, которое гасится здесь же. Конвертом ленты намерение
 * не является, и в рассылке оно бесполезно.
 *
 * Конверт по-прежнему принимается: с ним ходят сборки до v4.32.941.
 */
app.post('/v1/post/:postId/delete', (req, res) => {
  noStore(res);
  const postId = req.params.postId;
  if (!isValidPostId(postId)) return res.status(400).json({ error: 'invalid_post_id' });
  const hasEnvelope = req.body && typeof req.body === 'object' && req.body.payload !== undefined;
  const envelope = hasEnvelope ? verifyPostEnvelope(req.body, postId, ['feed_delete']) : null;
  if (hasEnvelope && !envelope) return res.status(400).json({ error: 'invalid_post_envelope' });
  // Ключ, названный в запросе, ничего сам по себе не разрешает: намерение
  // проверяется им же, и подписать его можно только своим ключом.
  const claimed = req.body && typeof req.body === 'object' && typeof req.body.authorPublicKeyB64 === 'string'
    ? req.body.authorPublicKeyB64
    : null;
  const authorKey = envelope ? envelope.authorPublicKeyB64 : claimed;
  if (!authorKey) return res.status(400).json({ error: 'invalid_post_author' });
  const intent = verifyPostIntent(req.body, postId, 'del', authorKey);
  if (!intent) return res.status(400).json({ error: 'invalid_post_intent' });
  try {
    // Области разовых чисел у двух путей разные, и это то, что нужно: повтор
    // ловится в той же области, в какой запрос пришёл.
    const scope = envelope ? postNonceScope(envelope.parsed.authorDid) : postNonceScope(`key:${authorKey}`);
    if (!syncDb.consumeNonce(scope, intent.nonce)) {
      return res.status(409).json({ error: 'replayed_post_intent' });
    }
    if (intent.v === 2) {
      const result = syncDb.revokePublicPost(postId, authorKey, intent.expectedRevision);
      if (!result.ok) return res.status(result.reason === 'public_post_owned' ? 403 : result.reason === 'public_post_owner_quota' ? 413 : 409).json({ error: result.reason });
      return res.json(result);
    }
    const removed = syncDb.deletePublicPostByKey(postId, authorKey);
    return res.json({ ok: true, removed });
  } catch {
    return res.status(500).json({ error: 'public_post_delete_failed' });
  }
});

// Read-only signed authority projection; issuance is root CLI only.
app.get('/v1/verification/:publicKey', (req, res) => {
  noStore(res);
  const result = lookupVerification(process.env.AIRCHAT_VERIFICATION_PUBLIC_FILE, req.params.publicKey, (username) => syncDb.lookupUsername(username));
  return res.status(result.status).json(result.body);
});

/**
 * Справка по имени — единственный запрос реестра без подписи: спросить
 * «свободно ли имя» нужно до того, как аккаунт вообще заведён.
 *
 * `accountId` наружу не уходит по-прежнему. А вот `pub` — ключ профиля —
 * уходит: имя затем и существует, чтобы по нему можно было прийти к человеку,
 * которого нет в адресной книге. Что это значит и чем оплачено — в
 * комментарии у таблицы sync_usernames.
 *
 * Три разных ответа, и вызывающий обязан их различать:
 *   taken:false            — имени нет ни за кем;
 *   taken:true,  pub:null  — имя занято, владелец не назван (запись сделана
 *                            до v4.32.607 либо старым клиентом);
 *   taken:true,  pub:'…'   — вот его ключ.
 * Перебор ограничен общим потолком запросов с адреса (см. rateBuckets).
 */
app.get('/v1/username/:username', (req, res) => {
  noStore(res);
  const username = normalizeLookupUsername(req.params.username);
  if (!username) return res.status(400).json({ error: 'invalid_username' });
  try {
    const row = syncDb.lookupUsername(username);
    // v4.32.937: за именем может стоять группа или канал. Вид и публичный
    // идентификатор отдаются только парой: одно без другого никуда не ведёт.
    const subject = row && row.subjectKind && row.subjectId
      ? { kind: row.subjectKind, id: row.subjectId }
      : null;
    return res.json({
      username,
      taken: row !== null,
      pub: row?.profilePublicKeyB64 || null,
      // Имя без ключа не отдаётся: карточка открывается по ключу, и имя,
      // которому не к кому прилагаться, только путало бы вызывающего.
      name: row?.profilePublicKeyB64 ? row.displayName || null : null,
      kind: subject ? subject.kind : (row ? 'account' : null),
      id: subject ? subject.id : null,
    });
  } catch {
    return res.status(500).json({ error: 'username_lookup_failed' });
  }
});

/**
 * Фото профиля «для всех» (v4.32.722).
 *
 * До этой версии фотография ездила только конвертом профиля — тем, с кем
 * идёт переписка. Незнакомец по @имени, автор в ленте, участник группы, с
 * которым не переписывались, оставались буквой в кружке, даже если владелец
 * разрешил показывать фото всем. Вложение ntfy на эту роль не годится: оно
 * живёт около трёх часов.
 *
 * Запись — только подписью ключом профиля, под которым фото и ищут: сервер
 * не знает, чей это ключ, но знает, что пишет его владелец. Подписанное
 * «что делаем, когда, разовое число» закрывает повтор старого запроса: снятое
 * фото нельзя воскресить, прежнее — положить поверх нового.
 *
 * Тип картинки берётся по первым байтам, а не со слов клиента: отдаётся она
 * с нашего адреса, и под видом JPEG не должно уехать ничего другого.
 */
const AVATAR_MAX_BYTES = 400 * 1024;
const AVATAR_MAX_TOTAL_BYTES = (() => {
  const configured = Number(process.env.PUBLIC_AVATAR_MAX_TOTAL_BYTES);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : 1024 * 1024 * 1024;
})();
const AVATAR_LOOKUP_MAX_KEYS = 64;
const AVATAR_KEY_URL_RE = /^[A-Za-z0-9_-]{43}$/;

function avatarMimeOf(bytes) {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length > 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/** Ключ профиля из адреса (base64url, 43 знака) → обычный base64. */
function avatarKeyFromUrl(raw) {
  if (typeof raw !== 'string' || !AVATAR_KEY_URL_RE.test(raw)) return null;
  const bytes = Buffer.from(raw, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== raw) return null;
  return bytes.toString('base64');
}

function verifyAvatarRequest(body) {
  const payload = body && typeof body === 'object' ? body.payload : null;
  const signature = body && typeof body === 'object' ? body.signature : null;
  if (typeof payload !== 'string' || payload.length === 0 || payload.length > AVATAR_MAX_BYTES * 2) return null;
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) return null;
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (safeStableStringify(parsed) !== payload) return null;
  if (parsed.v !== 1 || (parsed.act !== 'put' && parsed.act !== 'del')) return null;
  const publicKey = decodeBase64(parsed.publicKeyB64, 32);
  const sig = decodeBase64(signature, 64);
  if (!publicKey || publicKey.length !== 32 || !sig || sig.length !== 64) return null;
  let ok = false;
  try {
    ok = ed25519.verify(sig, Buffer.from(payload, 'utf8'), publicKey);
  } catch { ok = false; }
  if (!ok) return null;
  if (typeof parsed.ts !== 'number' || !Number.isSafeInteger(parsed.ts)) return null;
  if (Math.abs(Date.now() - parsed.ts) > MAX_CLOCK_SKEW_MS) return null;
  if (typeof parsed.nonce !== 'string' || !NONCE_RE.test(parsed.nonce)) return null;
  let image = null;
  let mime = null;
  if (parsed.act === 'put') {
    image = decodeBase64(parsed.imageB64, AVATAR_MAX_BYTES);
    mime = image ? avatarMimeOf(image) : null;
    if (!image || !mime) return null;
  }
  return { act: parsed.act, publicKeyB64: parsed.publicKeyB64, ts: parsed.ts, nonce: parsed.nonce, image, mime, signature };
}

app.post('/v1/avatar', (req, res) => {
  noStore(res);
  const request = verifyAvatarRequest(req.body);
  if (!request) return res.status(400).json({ error: 'invalid_avatar_request' });
  try {
    if (!syncDb.consumeNonce(`avatar:${request.publicKeyB64}`, request.nonce)) {
      return res.status(409).json({ error: 'replayed_avatar_request' });
    }
    if (request.act === 'del') {
      return res.json({ ok: true, removed: syncDb.deletePublicAvatar(request.publicKeyB64, request.ts) });
    }
    const result = syncDb.putPublicAvatar(request.publicKeyB64, request.mime, request.image, request.ts, {
      maxTotalBytes: AVATAR_MAX_TOTAL_BYTES,
      // v4.32.940: подпись и одноразовое число кладутся вместе с фото — из них
      // собирается обратно ровно та строка, которую подписал владелец.
      sig: request.signature,
      nonce: request.nonce,
    });
    if (!result.ok) return res.status(result.reason === 'full' ? 507 : 409).json({ error: result.reason });
    return res.json({ ok: true, v: result.hash });
  } catch {
    return res.status(500).json({ error: 'avatar_write_failed' });
  }
});

/**
 * Какие из этих людей выставили фото: { ключ: версия }. Пачкой — чтобы экран
 * с десятком лиц стоил одного запроса, а не десяти.
 */
app.post('/v1/avatars/lookup', (req, res) => {
  noStore(res);
  const keys = req.body && Array.isArray(req.body.keys) ? req.body.keys : null;
  if (!keys || keys.length === 0 || keys.length > AVATAR_LOOKUP_MAX_KEYS) {
    return res.status(400).json({ error: 'invalid_avatar_lookup' });
  }
  const valid = [];
  for (const raw of keys) {
    const key = avatarKeyFromUrl(raw);
    if (!key) return res.status(400).json({ error: 'invalid_avatar_lookup' });
    valid.push(key);
  }
  try {
    const found = syncDb.lookupPublicAvatars(valid);
    const out = {};
    for (const [key, hash] of Object.entries(found)) out[Buffer.from(key, 'base64').toString('base64url')] = hash;
    return res.json({ found: out });
  } catch {
    return res.status(500).json({ error: 'avatar_lookup_failed' });
  }
});

app.get('/v1/avatar/:key/img', (req, res) => {
  const key = avatarKeyFromUrl(req.params.key);
  if (!key) return res.status(400).json({ error: 'invalid_avatar_key' });
  try {
    const row = syncDb.getPublicAvatar(key);
    if (!row) {
      noStore(res);
      return res.status(404).json({ error: 'avatar_not_found' });
    }
    res.set('content-type', row.mime);
    res.set('x-content-type-options', 'nosniff');
    res.set('content-security-policy', "default-src 'none'; sandbox");
    res.set('cross-origin-resource-policy', 'cross-origin');
    res.set('etag', `"${row.hash}"`);
    // Адрес на клиенте несёт версию (?v=), поэтому кешу можно верить долго;
    // без версии — коротко, чтобы снятое фото не висело сутки.
    res.set('cache-control', req.query.v === row.hash ? 'public, max-age=86400' : 'public, max-age=300');
    if (req.get('if-none-match') === `"${row.hash}"`) return res.status(304).end();
    return res.send(Buffer.from(row.bytes));
  } catch {
    noStore(res);
    return res.status(500).json({ error: 'avatar_read_failed' });
  }
});

/**
 * Фото вместе с подписью владельца (v4.32.940).
 *
 * `/img` отдаёт байты, и поверить в них можно только серверу: метку версии
 * считает он сам, подписи под ней нет. Для лица человека этого мало — это
 * ровно то, по чему собеседника узнают в ленте, в группе и в карточке.
 *
 * Здесь отдаётся подписанная строка целиком, ровно в том виде, в каком её
 * подписывал владелец, — собранная обратно из байтов, nonce и ts. Ключ, на
 * котором её проверяют, показывающая сторона берёт не отсюда: адрес запроса
 * и есть этот ключ.
 *
 * Перед выдачей сервер проверяет подпись сам. Не ради безопасности (клиент
 * проверит ещё раз и только его проверка чего-то стоит), а чтобы расхождение
 * в сборке строки обнаружилось здесь и сразу, а не выглядело у человека как
 * «фото пропало».
 */
app.get('/v1/avatar/:key/signed', (req, res) => {
  noStore(res);
  const key = avatarKeyFromUrl(req.params.key);
  if (!key) return res.status(400).json({ error: 'invalid_avatar_key' });
  try {
    const row = syncDb.getPublicAvatar(key);
    if (!row) return res.status(404).json({ error: 'avatar_not_found' });
    // Записи до v4.32.940 подписи не хранят. Взять её неоткуда: она была в
    // запросе, а запрос давно отработан.
    if (!row.sig || !row.nonce) return res.status(409).json({ error: 'avatar_proof_missing' });
    const payload = safeStableStringify({
      v: 1,
      ts: row.updatedAt,
      nonce: row.nonce,
      publicKeyB64: key,
      act: 'put',
      imageB64: Buffer.from(row.bytes).toString('base64'),
    });
    if (!payload) return res.status(500).json({ error: 'avatar_proof_failed' });
    const publicKey = decodeBase64(key, 32);
    let ok = false;
    try {
      ok = publicKey ? ed25519.verify(Buffer.from(row.sig, 'base64'), Buffer.from(payload, 'utf8'), publicKey) : false;
    } catch { ok = false; }
    if (!ok) return res.status(409).json({ error: 'avatar_proof_broken' });
    return res.json({ payload, signature: row.sig });
  } catch {
    return res.status(500).json({ error: 'avatar_read_failed' });
  }
});

/**
 * Привязка секретных слов к Apple ID / Google (v4.32.595).
 *
 * Сервер хранит шифртекст и проверяет только, кто пришёл: подпись id_token
 * по JWKS провайдера. Ключ конверта выводится на телефоне из пароля
 * приложения, поэтому одного лишь входа через Apple мало — пароль обязателен.
 */
function seedBindingRateLimited(req, res) {
  const now = Date.now();
  const key = clientAddress(req);
  const bucket = seedBindingBuckets.get(key);
  if (!bucket || now - bucket.startedAt >= SEED_BINDING_WINDOW_MS) {
    if (seedBindingBuckets.size >= MAX_RATE_BUCKETS) {
      const oldest = seedBindingBuckets.keys().next().value;
      if (oldest !== undefined) seedBindingBuckets.delete(oldest);
    }
    seedBindingBuckets.set(key, { startedAt: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  if (bucket.count > SEED_BINDING_LIMIT) {
    res.status(429).json({ error: 'rate_limited' });
    return true;
  }
  return false;
}

setInterval(() => {
  const cutoff = Date.now() - SEED_BINDING_WINDOW_MS;
  for (const [key, bucket] of seedBindingBuckets) {
    if (bucket.startedAt < cutoff) seedBindingBuckets.delete(key);
  }
}, SEED_BINDING_WINDOW_MS).unref();

async function authenticateSeedBinding(req, res) {
  const provider = req.body?.provider;
  if (!isKnownProvider(provider)) {
    res.status(400).json({ error: 'invalid_provider' });
    return null;
  }
  const verdict = await verifyIdentityToken(provider, req.body?.idToken);
  if (verdict.ok) return verdict;
  if (verdict.reason === 'provider_not_configured') {
    res.status(503).json({ error: 'provider_not_configured' });
    return null;
  }
  if (verdict.reason === 'jwks_unavailable') {
    res.status(503).json({ error: 'identity_unavailable' });
    return null;
  }
  // Причину отказа наружу не отдаём: она подсказывала бы, чем именно
  // подделанный токен не подошёл.
  res.status(401).json({ error: 'identity_rejected' });
  return null;
}

/** Какие входы включены на этом сервере — чтобы клиент не рисовал мёртвых кнопок. */
app.get('/v1/seed-binding/providers', (_req, res) => {
  noStore(res);
  return res.json({ providers: configuredProviders() });
});

app.post('/v1/seed-binding/put', async (req, res) => {
  noStore(res);
  if (seedBindingRateLimited(req, res)) return undefined;
  const auth = await authenticateSeedBinding(req, res);
  if (!auth) return undefined;
  const envelopeError = seedEnvelopeError(req.body?.envelope);
  if (envelopeError) return res.status(400).json({ error: envelopeError });
  try {
    syncDb.putSeedBinding(auth.provider, auth.sub, JSON.stringify(req.body.envelope));
    return res.json({ ok: true });
  } catch {
    return res.status(500).json({ error: 'seed_binding_put_failed' });
  }
});

app.post('/v1/seed-binding/get', async (req, res) => {
  noStore(res);
  if (seedBindingRateLimited(req, res)) return undefined;
  const auth = await authenticateSeedBinding(req, res);
  if (!auth) return undefined;
  try {
    const stored = syncDb.getSeedBinding(auth.provider, auth.sub);
    if (!stored) return res.status(404).json({ error: 'not_found' });
    return res.json({ envelope: stored.envelope, updatedAt: stored.updatedAt });
  } catch {
    return res.status(500).json({ error: 'seed_binding_get_failed' });
  }
});

app.post('/v1/seed-binding/delete', async (req, res) => {
  noStore(res);
  if (seedBindingRateLimited(req, res)) return undefined;
  const auth = await authenticateSeedBinding(req, res);
  if (!auth) return undefined;
  try {
    return res.json({ ok: syncDb.deleteSeedBinding(auth.provider, auth.sub) });
  } catch {
    return res.status(500).json({ error: 'seed_binding_delete_failed' });
  }
});

/**
 * Последний рубеж: ни один запрос не имеет права уронить службу (v4.32.614).
 *
 * Здесь три разных дыры сходятся в одну. Обработчик, объявленный async,
 * express 4 не оборачивает: его отказ становится unhandledRejection, а node 22
 * по умолчанию на этом завершает процесс. Обработчик синхронный express
 * поймает, но ответит HTML-страницей с трассировкой стека — из блиндированного
 * хранилища наружу этого выдавать нечего. И то же самое касается разбора тела:
 * express.json бросает при переполнении потолка и при испорченном JSON.
 *
 * Expected request/parser errors produce bounded JSON responses here.
 * Unexpected uncaught failures exit nonzero; systemd restarts with SQLite recovery.
 * Imported app instances do not install process-global exception handlers.
 */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
    ? err.status
    : 500;
  const error = status === 413
    ? 'payload_too_large'
    : (status >= 400 && status < 500 ? 'bad_request' : 'server_error');
  // eslint-disable-next-line no-console
  console.error('cloud-vault request failed', req?.method, req?.path, status, err?.message);
  if (res.headersSent) return res.end();
  noStore(res);
  return res.status(status).json({ error });
});


const port = Number(process.env.PORT) || 3010;
const host = process.env.HOST || '0.0.0.0';
let server = null;
if (require.main === module) {
  const fatal = (error) => {
    console.error('cloud-vault fatal', error instanceof Error ? error.message : String(error));
    process.exit(1);
  };
  process.on('unhandledRejection', fatal);
  process.on('uncaughtException', fatal);
  server = http.createServer(app);
  server.listen(port, host, () => {
    // eslint-disable-next-line no-console
    console.log(`AirChat cloud-vault listening on ${host}:${port}`);
  });
}

module.exports = { app, server, syncDb, runMediaGc, runPublicPostGc, verifySignedPayload, validateSyncRequest, resolveEffectiveAccountId, accountCreationAllowed };
