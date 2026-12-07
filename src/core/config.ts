import { Buffer } from 'buffer';
import * as FileSystem from 'expo-file-system/legacy';
import { bundledOpenFluxDocument, previousBundledOpenFluxDocuments } from './openFluxDocument';
import { defaultBypassFlags } from './transport/bypass/defaults';
import type { BypassFeatureFlags } from './transport/bypass/types';
import { resolveIpfsLoopbackForAndroid } from './transport/ipfs/resolveLoopback';
import { normalizeServerBase } from './net/serverBaseUrl';
import { DEFAULT_RELAY_BASE, DEFAULT_WS_BASE } from './transport/internet/relayConfig';
import { log } from './logger';

export type AppConfig = {
  ipfs: {
    apiUrl: string;
    gatewayUrl: string;
    /** Preferred gateway list (if present, used before fallbackGateways). */
    gatewayUrls?: string[];
    bootstrapPeers: string[];
    fallbackGateways: string[];
    /**
     * Полные URL для HTTP POST (Kubo-совместимый /api/v0/add), если Kubo и Helia недоступны.
     * Пример: "https://ipfs.io/api/v0/add" (может отказать без своего узла — тогда см. очередь офлайн).
     */
    addApiUrls: string[];
    /** Try primary endpoints first, then public fallbacks. */
    usePrimaryFirst?: boolean;
    /** Per-request timeout for IPFS HTTP calls. */
    timeoutMs?: number;
    /** Retries per endpoint before moving to next URL. */
    retries?: number;
    lowPowerMode?: boolean;
    blockCacheMb?: number;
    /** Max libp2p connections when custom Helia libp2p is used */
    maxPeers?: number;
  };
  webrtc: {
    signalingUrl?: string;
    stunServers: { urls: string }[];
    turnServers: { urls: string; username?: string; credential?: string }[];
  };
  /**
   * Локальная сеть (общий Wi‑Fi роутер): mDNS `_airchat._tcp` + TCP-порт для DM без интернета.
   * Требует `npx expo prebuild` после установки `react-native-zeroconf` / `react-native-tcp-socket`.
   */
  lan?: {
    enabled: boolean;
    port?: number;
    discovery?: { enabled?: boolean; type?: string };
  };
  /**
   * Онлайн-транспорт через публичный pub-sub relay (по умолчанию ntfy.sh).
   * Работает в любой сети с интернетом (WiFi/мобильные данные), дополняет LAN
   * когда устройства в разных подсетях. См. src/core/transport/internet/.
   */
  internet?: {
    /** Включён по умолчанию. Можно отключить в airchat-config.json или kvStore. */
    enabled: boolean;
    /** HTTP base для POST, например https://ntfy.sh (можно заменить на self-host). */
    relayBase?: string;
    /** WebSocket base, например wss://ntfy.sh. */
    wsBase?: string;
  };
  /** Optional persistent endpoint for encrypted seed-bound account snapshots. */
  cloudBackup?: {
    enabled: boolean;
    /** HTTPS base URL of the AirChat cloud-vault service. */
    baseUrl?: string;
  };
  legal: {
    allowDisableE2EE: boolean;
  };
  /** Optional Sentry DSN for release crash reporting */
  sentry?: {
    dsn?: string;
  };
  /** Store-and-forward mesh (см. core/mesh) */
  mesh?: {
    enabled: boolean;
    maxHops: number;
    maxPayloadBytes: number;
  };
  /** Альтернативные каналы доставки (заглушки; по умолчанию выключено) */
  bypass: BypassFeatureFlags;
  /** Токены для будущих мостов (не храните секреты в git) */
  publicServices?: {
    vkToken?: string;
    yandexToken?: string;
    telegramBotToken?: string;
    /**
     * v4.32.364: ключ Tenor для подборщика GIF. Свой ключ выдаётся поимённо
     * (Google Cloud → Tenor API), поэтому в сборке его нет и быть не может.
     * Пусто — вкладка GIF не показывается.
     */
    tenorKey?: string;
    note?: string;
  };
  /** Список доменов для будущей конфигурации (сам по себе не активирует обход) */
  bypassDomains?: string[];
  /** Образовательный модуль: зашифрованный транспорт через API из белого списка (по умолчанию выкл.) */
  whitelist?: {
    enabled: boolean;
    description?: string;
    note?: string;
    services: {
      yandex: {
        enabled: boolean;
        token: string;
        description?: string;
        basePath?: string;
        incomingPath?: string;
      };
      vk: {
        enabled: boolean;
        token: string;
        description?: string;
        peerId?: string;
      };
      mailru: {
        enabled: boolean;
        token: string;
        description?: string;
        basePath?: string;
      };
    };
  };
  /**
   * Встроенный Xray (Android): локальный SOCKS + VLESS Reality к вашему VPS.
   * Секреты не коммитьте; переопределение через Documents/airchat-config.json.
   */
  vpn?: {
    enabled: boolean;
    autoStart: boolean;
    /** Локальный SOCKS5 (должен совпадать с inbounds в JSON Xray) */
    localSocksPort: number;
    address: string;
    port: number;
    uuid: string;
    flow: string;
    sni: string;
    publicKey: string;
    shortId: string;
    fingerprint?: string;
    /** Проксировать поддерживаемые HTTP(S)-запросы приложения через SOCKS, если туннель поднят */
    routeHttp?: boolean;
    /**
     * Резервный VLESS+Reality (например зарубежный узел). При полной конфигурации Xray балансирует
     * трафик между primary и backup (random). VLESS — основной рабочий протокол в приложении.
     */
    backup?: {
      address: string;
      port: number;
      uuid: string;
      flow: string;
      sni: string;
      publicKey: string;
      shortId: string;
      fingerprint?: string;
    };
    /**
     * MTProto (Telegram MTProxy) — зарезервировано; полноценная доставка требует нативного клиента MTProto.
     * Пока не используется — оставьте enabled: false.
     */
    mtproto?: {
      enabled: boolean;
      host?: string;
      port?: number;
      /** Секрет прокси (обычно base64) */
      secret?: string;
    };
    /**
     * Допустимые SNI для Reality (должны быть перечислены на сервере в realitySettings.serverNames).
     * Случайный выбор при rotateSniPerStart — только если сервер принимает все имена из списка.
     */
    sniPool?: string[];
    /** При каждом start выбирать случайный SNI из sniPool (или из sni, если пул пуст) */
    rotateSniPerStart?: boolean;
    /** Повторы при неудачном старте (retry в UI) */
    startRetries?: number;
    retryDelayMs?: number;
  };
  /**
   * OpenFlux: туннель через документ Яндекса (v4.32.723).
   *
   * Зачем отдельно от `vpn`. Секция `vpn` — это Xray с VLESS+Reality к своему
   * VPS: канал быстрый, но заметный. Он поднимает соединение на чужой адрес и
   * порт, и там, где оператор пускает только «белый список» (Яндекс, ВК,
   * госуслуги), это соединение просто не открывается — приложению нечем
   * дышать. OpenFlux ходит иначе: он пишет и читает курсорные сообщения в
   * живом документе Яндекса, то есть снаружи выглядит как человек, открывший
   * документ. Адрес назначения — сам Яндекс, и в белый список он уже входит.
   *
   * Поэтому эти две секции не заменяют друг друга и не спорят: Xray — когда
   * сеть обычная, OpenFlux — когда сеть обрезана до белого списка. Обе кладут
   * локальный SOCKS5 на loopback, и наружу через него ходит один и тот же код.
   *
   * `docUrl` здесь пустой нарочно: ссылка на документ даёт право писать в него
   * всякому, у кого она есть, то есть это ключ, а не настройка. В публичный
   * репозиторий она не кладётся — приходит из `EXPO_PUBLIC_OPENFLUX_DOC_URL`
   * тем же способом, что адрес облачной копии и адрес relay.
   */
  openflux?: {
    /** Есть ли туннель в этой сборке вообще. */
    enabled: boolean;
    /** Поднимать при запуске. По умолчанию да — ради сетей с белым списком. */
    autoStart: boolean;
    /** Транспорт ядра OpenFlux. Пока поддержан только документ Яндекса. */
    transport: 'yandex' | 'official';
    /** Device-local node profile or official openflux:// link. Never logged. */
    profileJSON?: string;
    /** Separate device-local reserves; the legacy profile remains intact. */
    additionalProfiles?: Partial<Record<'boards' | 'max', string>>;
    selectedProfile?: 'legacy' | 'boards' | 'max';
    /** Ссылка на документ. Пустая — туннеля в сборке нет (см. выше). */
    docUrl: string;
    /** Локальный SOCKS5. 0 — пусть ядро само займёт свободный порт. */
    localSocksPort: number;
    /** DNS, которым ядро резолвит имена уже внутри туннеля. */
    dns: string;
    /** Повторы при неудачном старте (кнопка «Повторить»). */
    startRetries?: number;
    retryDelayMs?: number;
  };
  /** Образовательные модули (сеть/API — только при явных флагах) */
  educational?: {
    description?: string;
    experimentalModules?: {
      domainFrontingStudy?: { enabled: boolean; description?: string };
      dnsStudy?: { enabled: boolean; description?: string };
      publicAPIs?: { enabled: boolean; description?: string };
    };
  };
};

const DEFAULT_CONFIG: AppConfig = {
  ipfs: {
    apiUrl: 'http://127.0.0.1:5001',
    gatewayUrl: 'http://127.0.0.1:8080',
    gatewayUrls: [],
    bootstrapPeers: [],
    fallbackGateways: [],
    addApiUrls: [],
    usePrimaryFirst: true,
    timeoutMs: 5000,
    retries: 2,
    lowPowerMode: true,
    blockCacheMb: 500,
    maxPeers: 20,
  },
  webrtc: {
    signalingUrl: undefined,
    stunServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    turnServers: [],
  },
  lan: {
    /** Android / iOS dev: тот же Wi‑Fi → mDNS `_airchat._tcp` + TCP (см. lanTransport). Отключите в airchat-config.json при необходимости. */
    enabled: true,
    port: 9000,
    discovery: { enabled: true, type: 'bonjour' },
  },
  internet: {
    /** Онлайн-транспорт через ntfy.sh (WebSocket + HTTP POST). Работает в любой
     *  сети с интернетом; дополняет LAN (parallel, MultiTransportRouter выбирает
     *  лучший). Отключите в airchat-config.json, если не нужен relay. */
    enabled: true,
    relayBase: DEFAULT_RELAY_BASE,
    wsBase: DEFAULT_WS_BASE,
  },
  cloudBackup: {
    enabled: false,
    baseUrl: '',
  },
  legal: {
    allowDisableE2EE: false,
  },
  sentry: {},
  mesh: {
    enabled: false,
    maxHops: 7,
    maxPayloadBytes: 64 * 1024,
  },
  bypass: { ...defaultBypassFlags },
  publicServices: {
    vkToken: '',
    yandexToken: '',
    telegramBotToken: '',
    tenorKey: '',
    note: 'Tokens should be obtained officially from respective services',
  },
  bypassDomains: [],
  vpn: {
    enabled: false,
    autoStart: false,
    localSocksPort: 10809,
    address: '',
    port: 8443,
    uuid: '',
    flow: 'xtls-rprx-vision',
    sni: 'microsoft.com',
    publicKey: '',
    shortId: '',
    fingerprint: 'chrome',
    routeHttp: true,
    mtproto: { enabled: false },
    sniPool: ['microsoft.com'],
    rotateSniPerStart: false,
    startRetries: 3,
    retryDelayMs: 2000,
  },
  openflux: {
    // Включён и поднимается сам: сеть с белым списком не спрашивает разрешения,
    // а выключить туннель можно одним переключателем в настройках. Сборка без
    // EXPO_PUBLIC_OPENFLUX_DOC_URL останется с пустым docUrl и просто не
    // стартует — см. openFluxController.
    enabled: true,
    autoStart: true,
    transport: 'yandex',
    docUrl: '',
    // 0, а не фиксированный порт: два туннеля на одном устройстве (Xray уже
    // занимает 10809) не должны драться за номер, а адрес ядро сообщает само.
    localSocksPort: 0,
    dns: '1.1.1.1:53',
    startRetries: 3,
    retryDelayMs: 2000,
  },
  whitelist: {
    enabled: false,
    description: 'Зашифрованный транспорт через сервисы из белого списка (образовательный модуль)',
    note: 'Данные шифруются на устройстве; токены не коммитьте в git.',
    services: {
      yandex: {
        enabled: false,
        token: '',
        description: 'Яндекс.Диск — загрузка зашифрованных файлов',
        basePath: '/airchat',
        incomingPath: '/airchat/incoming',
      },
      vk: {
        enabled: false,
        token: '',
        description: 'ВКонтакте — сообщения с opaque payload',
        peerId: '',
      },
      mailru: {
        enabled: false,
        token: '',
        description: 'Mail.ru Cloud — заготовка API',
        basePath: '/airchat',
      },
    },
  },
  educational: {
    description: 'Educational research modules for studying alternative communication methods',
    experimentalModules: {
      domainFrontingStudy: {
        enabled: false,
        description: 'Study of CDN and HTTP mechanisms (educational only)',
      },
      dnsStudy: {
        enabled: false,
        description: 'Study of DNS protocol and resolution mechanisms',
      },
      publicAPIs: {
        enabled: false,
        description: 'Integration with official public APIs (VK, Telegram, Yandex)',
      },
    },
  },
};

let cached: AppConfig | null = null;

/**
 * Файл своих настроек есть, но прочитать его при запуске не удалось
 * (v4.32.1080).
 *
 * Для самой загрузки это по-прежнему то же, что «файла нет»: один запуск на
 * умолчаниях обратим, а падать на старте из-за занятой песочницы нельзя (см.
 * readConfigOverride). Но умолчания — это публичный ntfy.sh, и выдавать их за
 * настроенное молча нельзя тоже: настройки экрана доставки спрашивают отсюда.
 */
let overrideUnread = false;

/** Прочитались ли свои настройки при последней загрузке конфига. */
export function configOverrideUnread(): boolean {
  return overrideUnread;
}

function deepMerge<T extends Record<string, unknown>>(base: T, patch: Partial<T>): T {
  const out = { ...base } as Record<string, unknown>;
  for (const k of Object.keys(patch)) {
    const pv = patch[k as keyof T];
    const bv = base[k as keyof T];
    if (
      pv &&
      typeof pv === 'object' &&
      !Array.isArray(pv) &&
      bv &&
      typeof bv === 'object' &&
      !Array.isArray(bv)
    ) {
      out[k] = deepMerge(bv as Record<string, unknown>, pv as Record<string, unknown>);
    } else if (pv !== undefined) {
      out[k] = pv as unknown;
    }
  }
  return out as T;
}

/**
 * Пользователь обычно меняет только один из двух адресов relay. Эта пара
 * является одной настройкой: HTTP и WebSocket обязаны указывать на один
 * сервер, иначе отправка и приём расходятся. Подставляем недостающую половину
 * до merge, пока ещё известно, какое поле пришло именно из override, а какое
 * было у production-конфига.
 */
function completeOverrideRelayPair(patch: Partial<AppConfig>): Partial<AppConfig> {
  const internet = patch.internet;
  if (!internet || typeof internet !== 'object') return patch;
  const hasRelay = Object.prototype.hasOwnProperty.call(internet, 'relayBase');
  const hasWs = Object.prototype.hasOwnProperty.call(internet, 'wsBase');
  if (hasRelay === hasWs) return patch;
  return {
    ...patch,
    internet: {
      ...internet,
      ...(hasRelay ? { wsBase: internet.relayBase } : { relayBase: internet.wsBase }),
    },
  };
}

function patchIpfsUrlsForAndroid(cfg: AppConfig): AppConfig {
  const addUrls = (cfg.ipfs.addApiUrls ?? []).map((u) => resolveIpfsLoopbackForAndroid(u));
  const gatewayUrls = (cfg.ipfs.gatewayUrls ?? []).map((u) => resolveIpfsLoopbackForAndroid(u));
  const fallbackGateways = (cfg.ipfs.fallbackGateways ?? []).map((u) => resolveIpfsLoopbackForAndroid(u));
  return {
    ...cfg,
    ipfs: {
      ...cfg.ipfs,
      apiUrl: resolveIpfsLoopbackForAndroid(cfg.ipfs.apiUrl),
      gatewayUrl: resolveIpfsLoopbackForAndroid(cfg.ipfs.gatewayUrl),
      gatewayUrls,
      fallbackGateways,
      addApiUrls: addUrls,
    },
  };
}

/**
 * Адреса серверов — через то же правило, что и адрес, введённый руками в
 * настройках (v4.32.381).
 *
 * Правило разбора (core/net/serverBaseUrl) применялось ровно на экране «свой
 * сервер». Всё, что попадало в конфиг мимо экрана — assets/config.json,
 * правка Documents/airchat-config.json, запись старой версии приложения, —
 * уезжало в запрос как есть:
 *
 *   relayBase: ''                → `opts.relayBase ?? DEFAULT` не срабатывает
 *                                  (пустая строка не nullish), и транспорт
 *                                  собирает относительный адрес '/<тема>';
 *   relayBase: 'https://x.com/'  → `${relayBase}/${topic}` даёт двойной слэш;
 *   signalingUrl: 'wss://…'      → socket.io такой адрес принимает, а fetch на
 *                                  `${base}/register-token` — нет: звонки
 *                                  работают, регистрация пуш-токена молча нет.
 *
 * Чинить это у потребителей нельзя: их четверо, они нормализуют по-разному, и
 * два из них (internetTransport, internetCoordinator) трогать запрещено.
 * Значит, чинить надо на границе — здесь, где конфиг собирается, и на КАЖДОМ
 * пути сборки. Для этого ниже есть finalizeConfig: другого способа получить
 * готовый конфиг в этом модуле нет.
 */
function normalizeEndpoints(cfg: AppConfig): AppConfig {
  const out: AppConfig = { ...cfg };

  if (cfg.internet) {
    const relay = normalizeServerBase(cfg.internet.relayBase);
    const ws = normalizeServerBase(cfg.internet.wsBase);
    // Один сервер — одна пара адресов. Если годно только одно из двух полей,
    // второе достраивается из него, а не берётся из ntfy.sh: отправлять на
    // свой сервер и слушать чужой — значит не видеть собственных сообщений.
    let pairRelay = relay ?? ws;
    let pairWs = ws ?? relay;
    if (relay && ws && relay.httpBase !== ws.httpBase) {
      // Оба адреса годные, но указывают на разные серверы. Почти всегда это
      // значит, что переопределили половину пары (в airchat-config.json
      // достаточно написать один relayBase), а вторая осталась заводской.
      // Заводская половина уступает — иначе отправка и подписка разъезжаются
      // молча, и выглядит это как «сообщения уходят, но не приходят».
      if (relay.httpBase === DEFAULT_RELAY_BASE) pairRelay = ws;
      else if (ws.wsBase === DEFAULT_WS_BASE) pairWs = relay;
    }
    const relayBase = pairRelay?.httpBase ?? DEFAULT_RELAY_BASE;
    const wsBase = pairWs?.wsBase ?? DEFAULT_WS_BASE;
    if (relayBase !== cfg.internet.relayBase || wsBase !== cfg.internet.wsBase) {
      log.warn('config_relay_normalized', {
        from: `${cfg.internet.relayBase ?? ''}|${cfg.internet.wsBase ?? ''}`,
        to: `${relayBase}|${wsBase}`,
      });
    }
    out.internet = { ...cfg.internet, relayBase, wsBase };
  }

  if (cfg.cloudBackup) {
    const rawCloudBase = cfg.cloudBackup.baseUrl;
    const parsedCloudBase = rawCloudBase ? normalizeServerBase(rawCloudBase) : null;
    const cloudBase = parsedCloudBase && !parsedCloudBase.insecure ? parsedCloudBase.httpBase : undefined;
    if (rawCloudBase && !cloudBase) log.warn('config_cloud_backup_rejected');
    out.cloudBackup = {
      ...cfg.cloudBackup,
      enabled: !!cfg.cloudBackup.enabled && !!cloudBase,
      baseUrl: cloudBase ?? '',
    };
  }

  // Значение читают и socket.io, и fetch — поэтому годится только http-форма.
  // Негодное значение выключает функцию (undefined), а не остаётся как есть:
  // остаться как есть — это и есть запрос на 'file://…/register-token'.
  const rawSignaling = cfg.webrtc?.signalingUrl;
  if (rawSignaling != null && rawSignaling !== '') {
    // v4.32.581. `http://` отвергается так же, как у cloudBackup выше. По
    // этому каналу идут SDP и ICE, а имя собеседника берётся из поля, которое
    // ставит сервер: открытый http делает сигнальным сервером любого
    // посредника в сети — чужой Wi-Fi подменяет обе стороны и слушает звонок,
    // не тронув настоящий сервер.
    const parsedSignaling = normalizeServerBase(rawSignaling);
    const signalingUrl = parsedSignaling && !parsedSignaling.insecure ? parsedSignaling.httpBase : undefined;
    if (!signalingUrl) log.warn('config_signaling_rejected', { raw: String(rawSignaling).slice(0, 120) });
    out.webrtc = { ...cfg.webrtc, signalingUrl };
  } else if (rawSignaling === '') {
    out.webrtc = { ...cfg.webrtc, signalingUrl: undefined };
  }

  return out;
}

/**
 * Единственный способ получить готовый конфиг: и адреса IPFS под Android, и
 * адреса серверов приводятся здесь. Пути сборки кэша расходятся (бандл есть /
 * бандла нет / синхронный / после сохранения переопределения), и раньше на
 * каждом из них шаг подстановки писался заново — то есть забыть его было
 * можно. Теперь забыть нельзя: собирать конфиг больше нечем.
 */
/** Exact factory-default migration only; no URL normalization or custom-document inference.
 * Loads remain read-only. Every restart applies the same rule, and the next
 * explicit save persists it through the existing recoverable file replacement.
 */
function migrateFactoryOpenFluxDocument<T extends Partial<AppConfig>>(cfg: T): T {
  const current = bundledOpenFluxDocument();
  const previous = cfg.openflux?.docUrl;
  if (!current || !previous || previous === current || !previousBundledOpenFluxDocuments().includes(previous)) return cfg;
  return { ...cfg, openflux: { ...cfg.openflux, docUrl: current } };
}

function finalizeConfig(cfg: AppConfig): AppConfig {
  return patchIpfsUrlsForAndroid(normalizeEndpoints(migrateFactoryOpenFluxDocument(cfg)));
}

/**
 * Имена, которые по RFC 2606 и RFC 6761 зарезервированы под примеры и никогда
 * не будут ничьим настоящим сервером.
 *
 * Нужны ровно для одного: узнать заглушку из git в bundledConfig ниже.
 * К адресу, который вписал человек, правило не применяется — его выбор его
 * дело, и example.com в своём файле он пишет осознанно.
 */
const RESERVED_HOSTS = new Set(['example.com', 'example.org', 'example.net']);
const RESERVED_SUFFIXES = ['.example.com', '.example.org', '.example.net', '.example', '.invalid', '.test'];

function isPlaceholderHost(raw: string): boolean {
  let host: string;
  try {
    host = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (RESERVED_HOSTS.has(host)) return true;
  return RESERVED_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * Заводской конфиг сборки: `assets/config.json` плюс адрес облачной копии из
 * переменной сборки (v4.32.541).
 *
 * В git на месте адреса лежит заглушка `agents.example.com`. Настоящий адрес
 * в публичный репозиторий класть незачем, поэтому он приходит из
 * `EXPO_PUBLIC_CLOUD_VAULT_URL` — тем же способом, что и DSN в
 * core/errorHandler.
 *
 * v4.32.596. Сборка без переменной оставалась с заглушкой, и это молчало не
 * так, как ожидалось: заглушка разбирается, она https, общее правило её
 * пропускало — `enabled` оставался true, `isCloudVaultConfigured()` отвечал
 * «настроено», а запросы уходили на хост, которого не существует. Больнее
 * всего это било по восстановлению секретными словами в веб-сборке:
 * приложение обещало облако и отдавало пустой аккаунт с правильным DID.
 * Поэтому заглушка приравнивается к «адреса нет»: честное «облака в этой
 * сборке нет» лучше, чем ожидание ответа от несуществующего сервера.
 *
 * Переменная отвечает на вопрос «куда», а не «включать ли»: флаг `enabled`
 * остаётся из файла, и сборка с выключённой облачной копией не включится от
 * одной переменной. Негодное значение переменной здесь не отсеивается —
 * его отсеет общее правило в normalizeEndpoints и запишет в журнал.
 *
 * `require` оставлен внутри: три пути сборки конфига полагаются на то, что он
 * бросает, когда файла в сборке нет.
 */
function bundledConfig(): AppConfig {
  const raw = require('../../assets/config.json') as AppConfig;
  // v4.32.611. Адрес relay приходит тем же способом и по той же причине, что и
  // адрес облачной копии: своего сервера в публичном репозитории быть не
  // должно. Сборка без переменной остаётся на публичном ntfy.sh — она рабочая,
  // просто накопленное там живёт 12 часов вместо тридцати суток.
  //
  // Одно и то же значение кладётся в обе половины пары нарочно: писать адрес
  // дважды — способ однажды разойтись, а разбор (serverBaseUrl) сам переводит
  // https в wss и сохраняет путь, которым сервер живёт за прокси.
  const relayFromEnv =
    typeof process !== 'undefined' && process.env?.EXPO_PUBLIC_RELAY_URL
      ? process.env.EXPO_PUBLIC_RELAY_URL
      : '';
  const withRelay: AppConfig = relayFromEnv
    ? {
        ...raw,
        internet: {
          ...raw.internet,
          enabled: raw.internet?.enabled ?? true,
          relayBase: relayFromEnv,
          wsBase: relayFromEnv,
        },
      }
    : raw;
  // Адрес документа нужен нативному OpenFlux. Веб-реализация этого импорта
  // возвращает пустую строку, чтобы Expo не встраивал адрес в публичный JS.
  //
  // Переменная отвечает на вопрос «через какой документ», а не «включать ли».
  // Флаг `enabled` остаётся из конфига: сборка с выключенным туннелем не
  // включится от одной переменной. Обратное тоже верно и важнее — сборка без
  // переменной оставляет docUrl пустым, и контроллер честно скажет «туннеля в
  // этой сборке нет» вместо бесконечных попыток открыть пустую ссылку.
  const docFromEnv = bundledOpenFluxDocument();
  const bundled: AppConfig = docFromEnv
    ? {
        ...withRelay,
        openflux: {
          ...(withRelay.openflux ?? DEFAULT_CONFIG.openflux!),
          docUrl: docFromEnv,
        },
      }
    : withRelay;
  const fromEnv =
    typeof process !== 'undefined' && process.env?.EXPO_PUBLIC_CLOUD_VAULT_URL
      ? process.env.EXPO_PUBLIC_CLOUD_VAULT_URL
      : '';
  if (fromEnv) {
    return { ...bundled, cloudBackup: { ...bundled.cloudBackup, enabled: !!bundled.cloudBackup?.enabled, baseUrl: fromEnv } };
  }
  if (bundled.cloudBackup?.baseUrl && isPlaceholderHost(bundled.cloudBackup.baseUrl)) {
    log.warn('config_cloud_backup_placeholder');
    return { ...bundled, cloudBackup: { ...bundled.cloudBackup, enabled: false, baseUrl: '' } };
  }
  return bundled;
}

export async function loadConfig(): Promise<AppConfig> {
  if (cached) return cached;
  // v4.32.226: read the user override FIRST and apply it on EVERY path. The
  // bundled-asset require below throws when assets/config.json is absent from
  // the build, and the old catch branch returned bare defaults — silently
  // discarding Documents/airchat-config.json, which made runtime relay
  // switching (saveConfigOverride / manual file push) a no-op on such builds.
  // v4.32.1080: читатель у файла один — тот, что различает «нет файла» и «не
  // прочитали». Прежний второй читатель сводил отказ к `{}`, и запуск уходил
  // на общий ntfy.sh, ничего об этом не сказав.
  const read = await readConfigOverride();
  overrideUnread = read === null;
  const patch = read ?? {};
  try {
    const bundled = bundledConfig();
    // Сначала накладываем заводской конфиг на defaults, затем пользовательский
    // override — по одному слою за раз. Object spread здесь ломает вложенные
    // секции: `{ ...bundled, ...patch }` при patch вида
    // `{ internet: { enabled: false } }` выбрасывает из bundled весь internet,
    // включая адрес собственного relay из переменной сборки. В итоге простое
    // выключение транспорта возвращало устройство на публичный ntfy.sh после
    // следующего запуска.
    cached = finalizeConfig(deepMerge(deepMerge(DEFAULT_CONFIG, bundled), completeOverrideRelayPair(patch)));
    return cached;
  } catch (e) {
    log.warn('config_load_failed', {
      err: e instanceof Error ? e.message : String(e),
    });
    cached = finalizeConfig(deepMerge(DEFAULT_CONFIG, patch as AppConfig));
    return cached;
  }
}

export function getConfigSync(): AppConfig {
  if (cached) return cached;
  try {
    const bundled = bundledConfig();
    cached = finalizeConfig(deepMerge(DEFAULT_CONFIG, bundled));
    return cached;
  } catch {
    cached = finalizeConfig(DEFAULT_CONFIG);
    return cached;
  }
}

function documentConfigOverrideUri(): string {
  return `${FileSystem.documentDirectory ?? ''}airchat-config.json`;
}

/**
 * Куда сохранение отодвигает прежний файл на время замены (v4.32.967).
 *
 * Имя постоянное, а не с меткой времени: найти эту копию должен тот, кто
 * запустится следующим, ничего не зная о прерванном сохранении.
 */
function documentConfigOverridePreviousUri(): string {
  return `${documentConfigOverrideUri()}.prev`;
}

/**
 * Вернуть на место файл, отодвинутый прерванным сохранением (v4.32.967).
 *
 * Между «отодвинули прежний» и «поставили новый» есть миг, когда настройки
 * лежат под именем `.prev`. Обычно этот миг закрывает `catch` самого
 * сохранения, но питание и убитый процесс никакого `catch` не ждут. Тогда
 * файла нет, а настройки целы — и поднять их некому, кроме следующего чтения.
 *
 * @returns `true` — на месте лежит нужный файл или возвращать было нечего;
 *          `false` — отодвинутая копия есть, а вернуть её не вышло. Второе для
 *          пишущего значит «не прочитали»: настройки существуют, просто сейчас
 *          недоступны, и слить с ними патч нечем.
 */
async function restoreStrandedOverride(): Promise<boolean> {
  try {
    const uri = documentConfigOverrideUri();
    if ((await FileSystem.getInfoAsync(uri)).exists) return true;
    const previous = documentConfigOverridePreviousUri();
    if (!(await FileSystem.getInfoAsync(previous)).exists) return true;
    await FileSystem.moveAsync({ from: previous, to: uri });
    log.warn('config_override_restored_from_previous');
    return true;
  } catch (e) {
    log.warn('config_override_restore_failed', { err: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

/**
 * @returns `{}` — файла нет, переопределять нечего; объект — то, что в нём
 * лежит; `null` — файл есть, но прочитать его не удалось.
 *
 * v4.32.729: третий ответ появился ради того, кто пишет. Прежде любая беда
 * чтения сводилась к `{}`, а `saveConfigOverride` сливает патч именно с этим
 * ответом и результат кладёт на место файла. То есть сбой чтения — база занята,
 * обрывок после прерванной записи, подложенный файл сверх потолка — превращал
 * сохранение ОДНОЙ настройки в стирание ВСЕХ остальных: адрес своего
 * ретранслятора, настройки VPN и туннеля исчезали молча, а устройство
 * возвращалось на общий ntfy.sh (ровно та беда, от которой в loadConfig завели
 * послойное слияние). Для самой загрузки разница по-прежнему не меняет хода:
 * у неё `null` сводится к `{}` — один запуск на умолчаниях обратим, а стёртый
 * файл нет. v4.32.1080: но исход загрузка теперь запоминает (overrideUnread),
 * потому что умолчания — это публичный ntfy.sh, и выдавать их за настроенное
 * молча нельзя.
 */
async function readConfigOverride(): Promise<Partial<AppConfig> | null> {
  try {
    // v4.32.967: отодвинутая копия — это настройки, а не мусор. Пока она не
    // вернулась на место, «файла нет» сказать нельзя: сливать патч не с чем.
    if (!(await restoreStrandedOverride())) return null;
    const uri = documentConfigOverrideUri();
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists) return {};
    // v4.32.581. Потолок: подложенный многомегабайтный override вешал
    // JS-поток на старте. Это не «пусто», а «не прочитали»: под потолком
    // может лежать чужая настройка.
    if ((info.size ?? 0) > 256 * 1024) {
      log.warn('config_override_too_big', { bytes: info.size ?? 0 });
      return null;
    }
    const raw = await FileSystem.readAsStringAsync(uri);
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Partial<AppConfig>;
    }
    log.warn('config_override_not_object');
    return null;
  } catch (e) {
    log.warn('config_override_read_failed', { err: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/**
 * Сохранить частичное переопределение конфига в `Documents/airchat-config.json`
 * (тот же файл, что читает loadConfig), аккуратно слив с уже существующими
 * переопределениями, и обновить in-memory кэш — чтобы запущенное приложение
 * сразу увидело новые значения без перезапуска.
 *
 * Возвращает пересобранный эффективный конфиг. Секреты пользователя (uuid,
 * publicKey и т.п.) живут только в песочнице приложения и не попадают в git.
 */
export async function saveConfigOverride(patch: Partial<AppConfig>): Promise<AppConfig> {
  const existingOverride = await readConfigOverride();
  // Не прочитали — не пишем. Слить патч не с чем, а положить на место файла
  // один патч значит стереть всё остальное, что человек там настроил.
  // Отказаться хуже для одной настройки и лучше для всех: прежние целы, и
  // попытку можно повторить.
  if (existingOverride === null) {
    throw new Error(
      'Не удалось прочитать текущие настройки. Изменение не сохранено, прежние настройки целы',
    );
  }
  const mergedOverride = migrateFactoryOpenFluxDocument(deepMerge(
    existingOverride as Record<string, unknown>,
    patch as Record<string, unknown>,
  ) as Partial<AppConfig>);

  const serializedOverride = JSON.stringify(mergedOverride, null, 2);
  if (Buffer.byteLength(serializedOverride, 'utf8') > 256 * 1024) {
    throw new Error('Настройки слишком большие. Сократите профиль OpenFlux; прежние настройки сохранены');
  }

  // v4.32.729: запись через временный файл. Прямая перезапись открывала файл
  // на усечение до того, как новое содержимое оказывалось на диске, и обрыв
  // оставлял обрывок JSON — то есть следующий запуск уходил на умолчания, а
  // следующее сохранение (см. выше) прежде затирало бы остальное начисто.
  const uri = documentConfigOverrideUri();
  const temporary = `${uri}.tmp-${Date.now()}`;
  const previous = documentConfigOverridePreviousUri();
  let movedAside = false;
  try {
    await FileSystem.writeAsStringAsync(temporary, serializedOverride);
    // v4.32.967: прежний файл отодвигаем, а не удаляем. Прежде здесь стояло
    // `deleteAsync(uri)` перед переносом — и между двумя строками на диске не
    // оставалось ни одной копии настроек. Отказ переноса (место кончилось,
    // песочница ответила отказом) попадал в `catch`, а `catch` удалял ещё и
    // временный файл, то есть последнюю копию слитого. Настройки своего
    // ретранслятора, VPN и туннеля исчезали совсем, следующий запуск уходил на
    // публичный ntfy.sh — ровно то, чего эта функция обещает не делать
    // («прежние целы»), и ровно то, от чего в v4.32.729 заводили временный файл.
    await FileSystem.deleteAsync(previous, { idempotent: true });
    if ((await FileSystem.getInfoAsync(uri)).exists) {
      await FileSystem.moveAsync({ from: uri, to: previous });
      movedAside = true;
    }
    await FileSystem.moveAsync({ from: temporary, to: uri });
    await FileSystem.deleteAsync(previous, { idempotent: true });
  } catch (e) {
    // Порядок важен: сначала вернуть прежнее, потом убирать за собой. Если и
    // возврат не вышел, копия остаётся под `.prev` — её поднимет ближайшее
    // чтение.
    if (movedAside) {
      await FileSystem.moveAsync({ from: previous, to: uri }).catch(() => {});
    }
    await FileSystem.deleteAsync(temporary, { idempotent: true }).catch(() => {});
    log.warn('config_override_write_failed', { err: e instanceof Error ? e.message : String(e) });
    throw e;
  }

  let bundled: Partial<AppConfig> = {};
  try {
    bundled = bundledConfig();
  } catch {
    /* no bundled config — defaults + override only */
  }
  // Сохранение дошло до конца — значит прежние настройки прочитались
  // (readConfigOverride выше отказался бы), и незнанию взяться неоткуда.
  overrideUnread = false;
  cached = finalizeConfig(
    deepMerge(deepMerge(DEFAULT_CONFIG, bundled), completeOverrideRelayPair(mergedOverride)),
  );
  return cached;
}
