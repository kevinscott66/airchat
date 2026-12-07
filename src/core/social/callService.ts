/**
 * callService — голосовые и видеозвонки через WebRTC.
 *
 * Сигнализация через Socket.IO signaling server (тот же, что и для P2P-сообщений).
 * Room ID = sorted join обоих pubB64.
 * ICE через STUN (stun.l.google.com по умолчанию).
 */

import { Platform, PermissionsAndroid } from 'react-native';
import { log } from '../logger';
import {
  shouldNotifyPeer,
  ringingTimeoutMs,
  INCOMING_RINGING_TIMEOUT_MS,
  OUTGOING_RINGING_TIMEOUT_MS,
  type TeardownOrigin,
} from './callTeardown';
import { WebRTCSignaling, getIceServers } from '../transport/webrtc/signaling';
import { loadConfig } from '../config';
import { rateLimiter } from '../security/rateLimiter';
import { READ_RETRY_ATTEMPTS, readRetryDelayMs } from '../storage/readRetry';
import type { AtRestCell } from '../storage/atRestCell';
import { canonPubKeyB64, isEd25519PublicKey, isPubKeyB64, publicKeyToB64 } from '../crypto/pubKeyFormat';
import { sealCallEnvelope, openCallEnvelope, MISSED_RECEIPT_MAX_AGE_MS } from './callEnvelope';
import { didFromPubB64 } from '../identity/did';
import { dismissCallBanner } from '../../notifications/callBanner';
import { newCallId } from '../../notifications/callPush';
import { randomBytes } from '@noble/hashes/utils.js';
import type { KeyPairBytes } from '../crypto/keyManager';
import { associateLocalCallSdp } from './callMediaSdp';
import { callVideoInputs, nextCallCamera, cameraSwitchConstraints, nativeCameraDirections, type CallVideoInput } from './callCameras';

/**
 * v4.32.124 (AUDIT P0 #4): explicit Android RECORD_AUDIO / CAMERA check before
 * react-native-webrtc's getUserMedia. On Android, getUserMedia throws a native
 * SecurityException on denial that surfaces as an async reject; we want a
 * clean boolean answer BEFORE committing state changes + UI side-effects.
 */
async function ensureCallPermissions(media: CallMediaPreferences): Promise<boolean> {
  if (!media.audio && !media.video) return true;
  if (Platform.OS !== 'android') return true;
  try {
    const perms: Array<(typeof PermissionsAndroid.PERMISSIONS)[keyof typeof PermissionsAndroid.PERMISSIONS]> = [];
    if (media.audio) perms.push(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
    if (media.video) perms.push(PermissionsAndroid.PERMISSIONS.CAMERA);
    const res = await PermissionsAndroid.requestMultiple(perms);
    return perms.every((p) => res[p] === PermissionsAndroid.RESULTS.GRANTED);
  } catch (e) {
    log.warn('call_permission_request_failed', { err: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

// ─── Types ────────────────────────────────────────────────────────────────────

export type CallState = 'idle' | 'outgoing' | 'incoming' | 'connected' | 'ended';

export type CallInfo = {
  state: CallState;
  peerPubB64: string;
  peerName: string;
  isVideo: boolean;
  connectedAt: number | null;
  /** Local ended-screen reason; never sent in the signaling envelope. */
  endReason?: 'media_setup_timeout';
  /**
   * Кто кому позвонил (v4.32.441). Проставляется в момент появления звонка и
   * дальше только переносится: `state` к концу разговора равен 'connected' у
   * обеих сторон, и восстановить направление по нему нельзя. Раньше журнал
   * именно это и делал — поэтому КАЖДЫЙ принятый входящий звонок попадал в
   * список как исходящий, со стрелкой «вы позвонили».
   */
  direction: 'outgoing' | 'incoming';
  /**
   * Когда звонок начался — не когда соединился (v4.32.441). В журнал шло
   * время соединения, а у несостоявшегося звонка — время его окончания.
   */
  startedAt: number;
};

/**
 * Media is intentionally exposed as a small UI-facing layer. The signaling
 * and handshake remain private to this service; consumers only observe the
 * streams and toggle local tracks.
 */
export type CallMediaPreferences = { audio: boolean; video: boolean; videoDeviceId?: string; videoFacingMode?: 'user' | 'environment' };
const MEDIA_OFF: CallMediaPreferences = { audio: false, video: false };
export type CallMediaTrack = {
  id?: string;
  kind?: string;
  enabled: boolean;
  readyState?: string;
  stop(): void;
  release?: () => void;
  facing?: string;
  _switchCamera?: () => void;
  applyConstraints?: (constraints: MediaTrackConstraints) => Promise<void>;
  getSettings?: () => MediaTrackSettings;
};
export type CallMediaStream = {
  id?: string;
  toURL?: () => string;
  getTracks?: () => CallMediaTrack[];
  getAudioTracks?: () => CallMediaTrack[];
  getVideoTracks?: () => CallMediaTrack[];
  addTrack?: (track: CallMediaTrack) => void;
  removeTrack?: (track: CallMediaTrack) => void;
  release?: (releaseTracks?: boolean) => void;
};

export type CallMediaState = {
  localStream: CallMediaStream | null;
  remoteStream: CallMediaStream | null;
  localAudioEnabled: boolean;
  localVideoEnabled: boolean;
  canSwitchCamera: boolean;
};

/**
 * Почему звонок кончился, если разговор так и не начался (v4.32.441).
 *
 * Известно на месте, где звонок завершают, и только там: отказ собеседника
 * приходит отдельным сигналом, отказ свой — нажатием кнопки на входящем.
 * Раньше это не передавалось вовсе, а восстанавливалось из направления —
 * и выходило, что исходящий, который никто не взял, значился «отклонён»
 * (будто собеседник сбросил), а входящий, который человек сам отклонил, —
 * «пропущен».
 */
export type CallEndCause = 'declined' | 'unanswered';

type CallListener = (info: CallInfo | null) => void;
type CallMediaListener = (media: CallMediaState) => void;

type CallSignaling = {
  sendHangup?: (targetPeerId: string) => void;
  onHangup?: (handler: (msg: { fromPeerId?: string }) => void) => void;
  // The current transport predates the typed hangup methods. Keep this small
  // optional adapter until all transport implementations expose them.
  socket?: {
    emit(event: string, payload: unknown): void;
    on(event: string, handler: (msg: { fromPeerId?: string }) => void): void;
    off?(event: string): void;
  };
};

type WrtcModule = {
  MediaStream?: new (tracks?: CallMediaTrack[]) => CallMediaStream;
  removeStream?: (url: string) => void;
  RTCPeerConnection: new (cfg: RTCConfiguration) => RTCPeerConnection;
  RTCSessionDescription: new (init: RTCSessionDescriptionInit) => RTCSessionDescription;
  RTCIceCandidate: new (init: RTCIceCandidateInit) => RTCIceCandidate;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mediaDevices: { getUserMedia(constraints: any): Promise<any>; enumerateDevices?: () => Promise<Array<{kind: string; deviceId: string; label?: string; facing?: string}>> };
};

function loadWebRtc(): WrtcModule | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('react-native-webrtc') as WrtcModule;
  } catch {
    return null;
  }
}

// ─── Call log ─────────────────────────────────────────────────────────────────

export type CallLogEntry = {
  id: string;
  peerPubB64: string;
  peerName: string;
  isVideo: boolean;
  direction: 'outgoing' | 'incoming';
  /**
   * 'answered' — говорили; 'missed' — не взяли трубку; 'declined' — отказали;
   * 'failed' — трубку сняли, но соединиться так и не смогли (v4.32.745).
   *
   * Последний исход раньше выглядел как 'answered' с длительностью: разговор
   * считался начатым по обмену SDP, а он удаётся всегда — это сигнальный
   * сервер, а не звук.
   */
  outcome: 'answered' | 'missed' | 'declined' | 'failed';
  startedAt: number;
  durationMs: number | null;
};

/**
 * Сколько звонков помним. v4.32.277: число было записано трижды — 100 в
 * памяти, 50 при сохранении и ещё раз 50 при разборе прочитанного. То есть
 * половина видимой истории исчезала при перезапуске без всякой причины.
 */
const MAX_LOG = 100;

/** Ключ журнала звонков. Глобальный `call_log` — legacy до v4.32.177. */
const LEGACY_CALL_LOG_KEY = 'call_log';
const callLogKey = (pid: number): string => `p${pid}:${LEGACY_CALL_LOG_KEY}`;

let callLog: CallLogEntry[] = [];
/**
 * Профиль, чей журнал не открылся (v4.32.979).
 *
 * Пока стоит эта отметка, поверх столбца не пишут: в памяти журнала нет не
 * потому, что звонков не было, а потому, что прочитать их не вышло. То же
 * правило, что в `atRestCell` (v4.32.544): не открыв запись, разрешать её
 * перезапись нельзя. Снимается удачным чтением и удачной очисткой.
 */
let callLogUnreadableFor: number | null = null;
let callProfileId: number | null = null;
const callLogListeners = new Set<(log: CallLogEntry[]) => void>();
const callLogPersistenceQueues = new Map<number, Promise<unknown>>();

function emitCallLog(): void {
  for (const cb of callLogListeners) {
    try { cb([...callLog]); } catch { /* ignore */ }
  }
}

export function getCallLog(): CallLogEntry[] {
  return [...callLog];
}

/**
 * Не прочитался ли журнал активного профиля (v4.32.1069).
 *
 * Отметку завели в v4.32.979 ради записи: не открыв столбец, писать поверх него
 * нельзя. Спросить её было некому, и экран истории звонков строил вид по пустой
 * памяти — значок трубки и «Нет звонков». Здесь то же самое состояние отдаётся
 * тому, кто показывает журнал человеку.
 */
export function callLogUnreadable(): boolean {
  return callProfileId !== null && callLogUnreadableFor === callProfileId;
}

/**
 * Перечитать журнал активного профиля (v4.32.1069).
 *
 * Зовётся с экрана по «Повторить» и только тогда, когда в памяти пусто. Удачное
 * чтение кладёт в память содержимое столбца целиком, а записи этого запуска, не
 * легшие на диск (при стоящей отметке `persistCallLog` отвечает `false`), оно
 * бы стёрло. Пока показывать нечего — терять тоже нечего.
 *
 * @returns `true`, если журнал после этого прочитан.
 */
export async function reloadCallLog(): Promise<boolean> {
  const pid = callProfileId;
  if (pid === null) return false;
  await loadCallLog(pid);
  return !callLogUnreadable();
}

export function subscribeCallLog(cb: (log: CallLogEntry[]) => void): () => void {
  callLogListeners.add(cb);
  return () => { callLogListeners.delete(cb); };
}

function recordCallEnd(info: CallInfo, endedAt: number, cause: CallEndCause): void {
  const connectedAt = info.connectedAt;
  // v4.32.745: «трубку сняли, но не соединились» — отдельный исход.
  // Состояние 'connected' без времени соединения бывает ровно в этом случае:
  // предложение и ответ доехали через сигнальный сервер, а ICE проходимого
  // пути между устройствами не нашёл (в настройках по умолчанию TURN нет, и
  // за симметричным NAT одного STUN не хватает). Записывать это «пропущенным»
  // нельзя — трубку взяли; «состоявшимся» тем более — слышно не было.
  const outcome: CallLogEntry['outcome'] = connectedAt
    ? 'answered'
    : info.state === 'connected'
      ? 'failed'
      : (cause === 'declined' ? 'declined' : 'missed');
  const entry: CallLogEntry = {
    // v4.32.188 (Round-18 #9): endedAt_peerSuffix collides when two calls
    // end in the same ms with the same peer (and a clock rewind via NTP
    // breaks ordering). Use a random id to guarantee dedup in kvSet.
    id: `${endedAt}_${Math.random().toString(36).slice(2, 10)}`,
    peerPubB64: info.peerPubB64,
    peerName: info.peerName,
    isVideo: info.isVideo,
    direction: info.direction,
    outcome,
    startedAt: info.startedAt,
    durationMs: connectedAt ? endedAt - connectedAt : null,
  };
  callLog = [entry, ...callLog].slice(0, MAX_LOG);
  emitCallLog();
  // v4.32.177: scoped по профилю — раньше call_log был глобальным ключом,
  // после смены профиля / wipe следующий пользователь видел звонки предыдущего.
  const profileId = callProfileId;
  if (profileId !== null) void persistCallLog(profileId, callLog);
}

/**
 * Звонки, которых человек не видел, потому что телефона не было в сети
 * (v4.32.558).
 *
 * Повтор предложения (OFFER_RETRY_INTERVAL_MS) выручает только того, кто успел
 * появиться за 45 секунд звонка. Кто не успел — не узнавал о звонке ничего:
 * сокета нет, push на iOS нет тоже. Теперь сервер придерживает несостоявшийся
 * звонок и отдаёт его первым событием после регистрации, а здесь он ложится
 * в журнал звонков — ровно там же, где лежат все остальные пропущенные.
 *
 * Имени в записи нет: с сервера приезжает только открытый ключ, и подписью
 * ему служит тот же обрезок ключа, что и у входящего звонка, — имя подставит
 * экран истории из контактов.
 *
 * v4.32.615: запись принимается только с распиской звонившего. Список сочинял
 * сервер, а мы верили ему на слово: он мог вписать звонки, которых не было, и
 * этими выдумками вытеснить настоящие — журнал держит сто последних. Расписка
 * подписана ключом звонившего и адресована лично нам, поэтому ни сочинить её,
 * ни переслать чужую сервер не может. Время записи берём из расписки, а не с
 * сервера: у него это последняя попытка дозвона, у расписки — сам звонок, и
 * соврать о нём сервер уже не в силах.
 *
 * Записи без расписки отбрасываются молча. Цена — звонки со старых клиентов не
 * попадут в журнал, пока те не обновятся; так же поступили с неподписанным
 * предложением в v4.32.585.
 *
 * v4.32.744: ответ говорит не только «сколько», но и «легло ли». Это не
 * дотошность: сервер держит придержанный звонок в единственном экземпляре и
 * убирает свою копию по расписке о доставке. Запись же в журнал уходила
 * брошенным `void persistCallLog(...)` — функция возвращала число и не ждала
 * диска вовсе. Значит расписка означала «дошло до приложения», хотя убирать
 * копию можно только за «лежит на диске»: сорванная запись (шифровальный ключ
 * ещё не поднят — а список приезжает первым же событием после регистрации,
 * ровно в эту минуту; полный диск; занятое хранилище) оставляла звонок жить
 * только в памяти. У человека он был виден до перезапуска, у сервера — уже
 * нигде, и «вам звонили» пропадало навсегда.
 */
export type MissedCallsIntake = {
  /** Сколько звонков легло в журнал: по ним поднимается уведомление. */
  added: number;
  /**
   * Лежит ли журнал с ними на диске. `false` — серверу расписываться нельзя,
   * пусть отдаст тот же список при следующем входе.
   */
  stored: boolean;
};

export async function recordMissedCalls(
  calls: Array<{ fromPeerId: string; at: number; attempts: number; e?: string }>,
  myPub: string
): Promise<MissedCallsIntake> {
  let added = 0;
  for (const call of calls) {
    // v4.32.830: не «похоже на ключ», а «тот самый ключ». Сервер отдаёт
    // строку в том виде, в каком звонивший ею представился, и без приведения
    // к канону запрет ниже промахивался мимо собственного списка: `…I1c` и
    // `…I1c=` — один человек и две разные строки.
    const fromPeerId = canonPubKeyB64(call.fromPeerId);
    if (!fromPeerId) continue;
    // v4.32.615: блокировка действует и здесь. Сервер про блок-лист не знает
    // и знать не должен — он придерживает несостоявшийся звонок для всякого,
    // кто не ответил. Без этой проверки заблокированный человек, позвонив в
    // закрытое приложение, всё равно оставлял «вам звонили» в журнале и
    // поднимал уведомление о пропущенных: третий канал мимо решения
    // v4.32.318, после живого сокета (onOffer) и фонового баннера.
    if (rateLimiter.isBlocked(fromPeerId)) continue;
    // Расписку сервер держит до суток — обычное окно свежести конверта её бы
    // не пропустило.
    const receipt = await openCallEnvelope(call.e, {
      kind: 'missed',
      from: fromPeerId,
      to: myPub,
      maxAgeMs: MISSED_RECEIPT_MAX_AGE_MS,
    });
    if (!receipt) {
      log.warn('call_missed_unverified', { from: fromPeerId.slice(0, 8) });
      continue;
    }
    const at = Math.min(receipt.ts, Date.now());
    // Разговор с этим человеком идёт прямо сейчас — «вам звонили» о нём было
    // бы неправдой.
    if (currentCall && currentCall.peerPubB64 === fromPeerId
      && currentCall.state !== 'idle' && currentCall.state !== 'ended') continue;
    // Сервер стирает запись при доставке, но повторная доставка не должна
    // раздваивать звонок в истории.
    if (callLog.some((e) => e.peerPubB64 === fromPeerId && e.startedAt === at)) continue;
    const entry: CallLogEntry = {
      id: `${at}_${Math.random().toString(36).slice(2, 10)}`,
      peerPubB64: fromPeerId,
      peerName: fromPeerId.slice(0, 12),
      isVideo: false,
      direction: 'incoming',
      outcome: 'missed',
      startedAt: at,
      durationMs: null,
    };
    callLog = [entry, ...callLog].sort((a, b) => b.startedAt - a.startedAt).slice(0, MAX_LOG);
    added += 1;
  }
  if (added > 0) emitCallLog();
  const profileId = callProfileId;
  // Служба без владельца журнала не ведёт — класть записи некуда, и
  // расписываться за них тем более нельзя.
  if (profileId === null) return { added, stored: false };
  // Пишем даже когда нового ничего не прибавилось. Ноль здесь чаще всего
  // значит «эти звонки у нас уже есть» — а повторную доставку сервер шлёт
  // ровно тем, за кого мы в прошлый раз не расписались, и лежат ли они на
  // диске, из одного лишь `added === 0` не следует. Цена — одна запись на
  // доставку, и только пока серверу есть что отдавать.
  const stored = await persistCallLog(profileId, callLog);
  return { added, stored };
}

/**
 * v4.32.277: журнал звонков лежал в kv открытым текстом — кому звонил, когда и
 * чем кончилось. Это метаданные переписки, и защищены они должны быть так же,
 * как её текст: тот же общий DEK через kvSetSecret.
 */
function enqueueCallLogPersistence<T>(profileId: number, operation: () => Promise<T>): Promise<T> {
  const previous = callLogPersistenceQueues.get(profileId) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  callLogPersistenceQueues.set(profileId, current);
  return current.finally(() => {
    if (callLogPersistenceQueues.get(profileId) === current) callLogPersistenceQueues.delete(profileId);
  });
}

function persistCallLog(profileId: number, entries = callLog): Promise<boolean> {
  const snapshot = entries.slice(0, MAX_LOG);
  return enqueueCallLogPersistence(profileId, async () => {
    // v4.32.979: журнал этого профиля не открылся — в памяти его нет, и
    // запись стёрла бы то, что ещё может прочитаться. Отказ уходит наверх
    // тем же путём, что и сорванная запись: за придержанные сервером звонки
    // не расписываемся, он отдаст их снова.
    if (callLogUnreadableFor === profileId) {
      log.warn('call_log_persist_blocked_unreadable', { pid: profileId });
      return false;
    }
    try {
      const { kvSetSecret } = await import('../storage/local');
      // v4.32.661: kvSetSecret отвечает, легла ли запись на диск, а здесь ответ
      // терялся вместе с пустым catch — сорванная запись журнала не оставляла
      // ни следа. Показывать человеку нечего (журнал ведётся сам собой), но
      // диагностика обязана быть: иначе записи просто исчезали к перезапуску.
      //
      // v4.32.744: и ответ уходит наверх, а не только в журнал приложения.
      // Одному вызывающему он жизненно нужен: придержанные сервером звонки
      // существуют ровно в одном экземпляре, и расписываться за них можно
      // только после того, как они действительно легли.
      const body = JSON.stringify(snapshot);
      if (await kvSetSecret(callLogKey(profileId), body)) return true;
      // v4.32.749: и повтор, прежде чем признать запись потерянной. Отказ
      // приходит чаще всего в первую секунду после запуска: экран открывается
      // одновременно с восстановлением сессии и разбором очереди доставки, а
      // придержанные сервером звонки приезжают первым же событием после
      // регистрации — то есть ровно тогда, когда база занята, а ключ шифрования
      // ещё поднимается. Цена одиночного «не смог» здесь высокая и
      // несимметричная: `recordCallEnd` бросает ответ (сказать ему некому), и
      // звонок остаётся жить только в памяти — до перезапуска; за придержанный
      // сервером мы не расписываемся, и он приедет снова, но лишним заходом.
      // Паузы те же, что у повтора чтения: причина у обоих одна — занятая база,
      // а не направление обращения.
      for (let attempt = 1; attempt <= READ_RETRY_ATTEMPTS; attempt += 1) {
        await new Promise<void>((resolve) => { setTimeout(resolve, readRetryDelayMs(attempt)); });
        if (await kvSetSecret(callLogKey(profileId), body)) return true;
      }
      log.warn('call_log_persist_failed', { pid: profileId });
      return false;
    } catch (e) {
      log.warn('call_log_persist_error', { err: e instanceof Error ? e.message : String(e) });
      return false;
    }
  });
}

/**
 * Очистить журнал звонков.
 *
 * v4.32.277: кнопка «Очистить» в истории звонков писала `[]` в глобальный
 * legacy-ключ — не в тот, откуда журнал читается, и не в память сервиса.
 * Список на экране пустел, а после перезапуска приложения возвращался целиком.
 *
 * v4.32.800: ровно та же ложь возвращалась через провалившееся удаление.
 * `kvDelete` гасит ошибку по замыслу (уборка мусора не должна валить
 * вызывающего), сверху стоял ещё и пустой `catch`, а наружу шёл `void` — то
 * есть занятая база означала «список пуст на экране, журнал цел на диске», и
 * узнавал об этом человек только при следующем запуске. Для метаданных
 * переписки — кому звонил, когда и чем кончилось — цена такого молчания
 * несоразмерна: человек уверен, что стёр их, и на этом строит остальное.
 *
 * Теперь удаление отвечает за себя: проверяемый `kvDeleteChecked`, тот же
 * повтор, что у записи (причина отказа одна — занятая база), а на окончательный
 * провал журнал возвращается в память и на экран. Показывать уцелевшее
 * неприятно, но честно; ответ уходит наверх, чтобы экран сказал словами.
 *
 * @returns `true`, если журнал действительно стёрт.
 */
export async function clearCallLog(): Promise<boolean> {
  const previous = callLog;
  callLog = [];
  emitCallLog();
  // v4.32.658: удаляем журнал того профиля, которому он принадлежит, а не того,
  // что активен в момент нажатия. Тот же перекос, что и в loadCallLog: записи
  // делаются под `callProfileId`, а очистка выводила владельца заново через
  // profileManager. После смены аккаунта «Очистить» стирала журнал чужого
  // профиля, а свой оставляла нетронутым. Если служба звонков не поднята,
  // владелец неизвестен — журнала в памяти всё равно нет, и трогать хранилище
  // нельзя.
  const pid = callProfileId;
  // Служба не поднята — журнал не читался, в памяти его нет, и стирать с экрана
  // нечего: человеку не показали ничего, что пережило бы это нажатие.
  if (pid === null) return true;
  const ok = await enqueueCallLogPersistence(pid, async () => {
    const { kvDeleteChecked } = await import('../storage/local');
    // И legacy-ключ: иначе следующий loadCallLog поднимет старый журнал как
    // «миграцию» и очистка отменится сама собой.
    const wipe = async (): Promise<void> => {
      await kvDeleteChecked(callLogKey(pid));
      await kvDeleteChecked(LEGACY_CALL_LOG_KEY);
    };
    let last: unknown = null;
    for (let attempt = 0; attempt <= READ_RETRY_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await new Promise<void>((resolve) => { setTimeout(resolve, readRetryDelayMs(attempt)); });
      }
      try {
        await wipe();
        // Столбца больше нет — писать поверх нечего (v4.32.979).
        if (callLogUnreadableFor === pid) callLogUnreadableFor = null;
        return true;
      } catch (e) {
        last = e;
      }
    }
    log.warn('call_log_clear_failed', {
      pid,
      err: last instanceof Error ? last.message : String(last),
    });
    return false;
  });
  if (!ok) {
    // Вернуть журнал на экран. За время попыток мог лечь новый звонок — он
    // остаётся, порядок тот же, что у записи: свежие сверху.
    callLog = [...callLog, ...previous].sort((a, b) => b.startedAt - a.startedAt).slice(0, MAX_LOG);
    emitCallLog();
  }
  return ok;
}

/**
 * Прочитать столбец журнала, пережив занятую секунду (v4.32.1012).
 *
 * `kvGetSecretCell` различает «столбца нет» и «не открылся», но третий исход —
 * когда чтения не было вовсе: занятая база отвечает отказом, и обращение
 * срывается. Прежде такой срыв улетал в общий `catch { }` в самом низу
 * `loadCallLog`, и наружу это выглядело как «журнал пуст». Здесь он повторяет
 * обращение теми же паузами, что и запись (v4.32.749), и только потом
 * отвечает `'failed'` — отдельным значением, а не пустым столбцом.
 */
async function readCallLogCell(key: string): Promise<AtRestCell | 'failed'> {
  const { kvGetSecretCell } = await import('../storage/local');
  let last: unknown = null;
  for (let attempt = 0; attempt <= READ_RETRY_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise<void>((resolve) => { setTimeout(resolve, readRetryDelayMs(attempt)); });
    }
    try {
      return await kvGetSecretCell(key);
    } catch (e) {
      last = e;
    }
  }
  log.warn('call_log_read_threw', { key, err: last instanceof Error ? last.message : String(last) });
  return 'failed';
}

/**
 * v4.32.658: владелец журнала приходит параметром, а не выводится заново.
 *
 * Раньше здесь стояло `profileManager.getActiveProfile()?.id ?? 1`, тогда как
 * все записи журнала идут в `callProfileId` — тот, что передали в
 * `initCallService`. Между этими двумя моментами есть окно: служба звонков
 * поднимается после первого кадра, за несколькими await, и если за это время
 * человек переключил аккаунт, чтение брало журнал нового профиля, а
 * последующая запись (и перешифровка, и миграция legacy-ключа) клала его в
 * хранилище старого. Метаданные звонков одного аккаунта оказывались в другом.
 *
 * v4.32.1012: сорванное чтение больше не выглядит как пустой журнал. Весь
 * разбор стоял в `try { … } catch { }`, и любой отказ базы оставлял `callLog`
 * пустым, а отметку «не открылось» — неснятой: первый же звонок после этого
 * записывал одну строку поверх сотни. Проверка v4.32.979 тут не помогала — она
 * смотрит состояние прочитанной ячейки, а ячейки не было вовсе.
 */
export async function loadCallLog(pid: number): Promise<void> {
  // Содержимое столбца установлено: либо прочиталось, либо читать было нечего.
  // Пока нет — любой срыв ниже значит «не прочитали», и писать поверх нельзя.
  let known = false;
  try {
    const { kvSetSecret, kvDelete } = await import('../storage/local');
    // v4.32.979: своим столбцом — тремя состояниями. `kvGetSecret` сводит
    // «журнала нет» и «журнал не открылся» к одному null, а дальше по коду
    // разница между ними решающая: пустая память — это не пустой журнал.
    // Первая же запись после неудачного чтения (`recordCallEnd` кладёт новую
    // строку и зовёт `persistCallLog`, придержанные сервером звонки — тем
    // более) уходила в тот же столбец поверх шифртекста, который, возможно,
    // ещё открылся бы правильным ключом. Сто последних звонков — кому, когда
    // и чем кончилось — исчезали от одного входящего.
    const own = await readCallLogCell(callLogKey(pid));
    if (own === 'failed' || own.state === 'unreadable') {
      callLogUnreadableFor = pid;
      log.warn('call_log_unreadable', { pid });
      return;
    }
    if (callLogUnreadableFor === pid) callLogUnreadableFor = null;
    let raw = own.state === 'plain' ? own.text : null;
    // Глобальный ключ перенесён в свой столбец, но убран ли он оттуда —
    // решается ниже, по факту записи, а не по удаче первой попытки.
    let legacyPending = false;
    // Миграция с legacy (глобального) ключа — разово копируем в scoped. Старая
    // незашифрованная строка проходит насквозь, поэтому тот же путь заодно
    // перешифровывает журнал, записанный до v4.32.277.
    if (!raw) {
      // v4.32.983: и здесь тремя состояниями. `kvGetSecret` сводил «ключа нет»
      // и «не прочиталось» к одному null, а занятая база в первую секунду
      // после запуска — дело обычное (ровно та секунда, ради которой сделан
      // повтор записи в v4.32.749). Приняв отказ за «переносить нечего», мы
      // пускали первую же новую запись в свой столбец — и сюда больше не
      // заходили никогда: `raw` с этого мгновения непустой, и ветка миграции
      // закрыта навсегда. Журнал звонков до v4.32.277 оставался лежать на
      // диске непрочитанным. Выход из этого состояния есть: «Очистить» в
      // истории звонков стирает оба ключа и снимает запрет.
      const legacyCell = await readCallLogCell(LEGACY_CALL_LOG_KEY);
      if (legacyCell === 'failed' || legacyCell.state === 'unreadable') {
        callLogUnreadableFor = pid;
        log.warn('call_log_legacy_unreadable', { pid });
        return;
      }
      const legacy = legacyCell.state === 'plain' ? legacyCell.text : null;
      if (legacy) {
        raw = legacy;
        legacyPending = true;
        // v4.32.661: копия не легла — глобальный ключ не трогаем. Прежде
        // DELETE шёл безусловно, и одна сорванная запись уничтожала журнал
        // звонков целиком: в scoped-ключ он не попал, а legacy уже стёрт.
        // Тот же порядок, что в rateLimiter с блок-листом (v4.32.293).
        if (await kvSetSecret(callLogKey(pid), legacy)) {
          // v4.32.278: и убрать глобальный ключ. Без этого «разовая» миграция
          // повторялась бы у каждого профиля — второй аккаунт на том же
          // устройстве поднимал бы журнал звонков первого как свой.
          await kvDelete(LEGACY_CALL_LOG_KEY);
          legacyPending = false;
        } else {
          log.warn('call_log_migrate_failed', { pid });
        }
      }
    }
    if (!raw) known = true;
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      // Разобралось — дальше срываться может только запись, а она поверх уже
      // прочитанного, и запрещать её незачем.
      known = true;
      if (Array.isArray(parsed)) {
        // v4.32.197 (Round-27 #7): validate each row. Corrupt or imported kv
        // values flow straight into UI render / export — per-row filter keeps
        // only plausible entries and caps the log to MAX_LOG.
        const clean: CallLogEntry[] = [];
        for (const e of parsed as unknown[]) {
          if (clean.length >= MAX_LOG) break;
          if (!e || typeof e !== 'object') continue;
          const r = e as Record<string, unknown>;
          // v4.32.666: форма ключа — общее правило isPubKeyB64, а не длина.
          if (!isPubKeyB64(r.peerPubB64)) continue;
          if (typeof r.startedAt !== 'number' || !Number.isFinite(r.startedAt)) continue;
          if (r.direction !== 'outgoing' && r.direction !== 'incoming') continue;
          // v4.32.745: 'failed' — четвёртый исход. Список закрытый нарочно:
          // журнал приходит с диска, а исход уезжает в надпись на экране.
          if (r.outcome !== 'answered' && r.outcome !== 'missed'
            && r.outcome !== 'declined' && r.outcome !== 'failed') continue;
          const entry = e as CallLogEntry;
          entry.peerName = typeof entry.peerName === 'string' ? entry.peerName.slice(0, 128) : '';
          clean.push(entry);
        }
        callLog = clean;
        emitCallLog();
        // Журнал, записанный до v4.32.277, лежит открытым текстом. Прочитали —
        // сразу перезаписываем шифртекстом: иначе он оставался бы открытым до
        // следующего звонка, а у того, кто больше не звонит, — навсегда.
        if (clean.length > 0) {
          const stored = await persistCallLog(pid, clean);
          // v4.32.983: копия выше идёт одним заходом, а эта запись — с
          // повторами (v4.32.749). Занятая секунда роняла первую и отпускала
          // вторую: журнал ложился в свой столбец, а глобальный ключ
          // оставался. Следующий профиль на том же устройстве поднимал его как
          // свой — кому звонили, когда и чем кончилось. Ровно та утечка,
          // которую закрыли в v4.32.278; сюда она вернулась через заднюю
          // дверь. Глобальный ключ убираем тогда, когда данные заведомо легли.
          if (stored && legacyPending) await kvDelete(LEGACY_CALL_LOG_KEY);
        }
      }
    }
  } catch (e) {
    if (!known) {
      callLogUnreadableFor = pid;
      log.warn('call_log_load_failed', { pid, err: e instanceof Error ? e.message : String(e) });
    }
  }
}

// ─── Internal state ──────────────────────────────────────────────────────────

const listeners = new Set<CallListener>();
let currentCall: CallInfo | null = null;
let callGeneration = 0;
let myPubB64Global: string | null = null;
let mySigningPair: KeyPairBytes | null = null;

// WebRTC state
let pc: RTCPeerConnection | null = null;
/**
 * Когда между устройствами впервые нашёлся проходимый путь (v4.32.745).
 *
 * Не то же самое, что «обменялись SDP»: обмен предложением и ответом идёт
 * через сигнальный сервер и удаётся всегда, а звук течёт только после того,
 * как ICE подобрал пару адресов, по которой пакеты доходят. Между этими двумя
 * событиями — от долей секунды до никогда: за NAT, который не пробивается
 * одним STUN, пара не находится вовсе (в настройках по умолчанию TURN нет).
 *
 * Отдельная переменная, а не поле звонка, потому что порядок двух событий не
 * задан: у принимающего ICE успевает соединиться ещё до того, как `acceptCall`
 * доберётся до строки с «разговор идёт». Кто пришёл вторым, тот и сводит их
 * вместе.
 */
let iceConnectedAt: number | null = null;
let localStream: CallMediaStream | null = null;
/** Sender association survives render wrapper replacement and device OFF/ON. */
let mediaAssociationStream: CallMediaStream | null = null;
let remoteStream: CallMediaStream | null = null;
let ownsRemoteStream = false;
type MediaKind = 'audio' | 'video';
type MediaSender = { track: CallMediaTrack | null; replaceTrack(track: CallMediaTrack | null): Promise<void> };
type MediaTransceiver = { sender: MediaSender; receiver: {track?: CallMediaTrack | null}; direction: string; stopped?: boolean };
const mediaSenders: Partial<Record<MediaKind, MediaSender>> = {};
const mediaRequests: Record<MediaKind, number> = { audio: 0, video: 0 };
const mediaOperations: Record<MediaKind, Promise<unknown>> = { audio: Promise.resolve(), video: Promise.resolve() };
let cameraDevices: CallVideoInput[] = [];
let canSwitchCamera = false;
let selectedVideoDeviceId: string | undefined;
let selectedVideoFacingMode: 'user' | 'environment' | undefined;
let signaling: WebRTCSignaling | null = null;
let signalingRegistered = false;
let serviceEpoch = 0;

const mediaListeners = new Set<CallMediaListener>();

// Pending incoming offer (stored until user accepts)
let pendingOffer: { fromPubB64: string; fromName: string; sdp: string; isVideo: boolean; callId: string } | null = null;
let acceptingCallId: string | null = null;

// v4.32.142 (AUDIT P1 T2): handle to the 2500ms 'ended'→null reset timer armed
// by _hangup. A new incoming OFFER that arrives during this post-hangup window
// lands in state 'ended' (which onOffer treats as "not busy"), but the already-
// armed reset timer then fires and silently nulls the fresh `currentCall`,
// erasing the new incoming call from UI. Store the handle at module scope so
// onOffer / initiateCall / acceptCall can cancel it before mutating state.
let endedResetTimer: ReturnType<typeof setTimeout> | null = null;
let outgoingTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
let mediaSetupTimer: ReturnType<typeof setTimeout> | null = null;
const MEDIA_SETUP_TIMEOUT_MS = 60_000;

function clearMediaSetupDeadline(): void {
  if (mediaSetupTimer !== null) clearTimeout(mediaSetupTimer);
  mediaSetupTimer = null;
}

/** SDP acceptance does not guarantee that ICE will ever leave checking. */
function armMediaSetupDeadline(targetPc: RTCPeerConnection, generation: number, callId: string): void {
  const stillSettingUp = (): boolean => callGeneration === generation && pc === targetPc &&
    activeCallId === callId && currentCall?.state === 'connected' &&
    currentCall.connectedAt === null && iceConnectedAt === null;
  if (!stillSettingUp()) return;
  clearMediaSetupDeadline();
  const timer = setTimeout(() => {
    if (mediaSetupTimer !== timer) return;
    mediaSetupTimer = null;
    if (stillSettingUp()) void _hangup('unanswered', 'media_setup_timeout');
  }, MEDIA_SETUP_TIMEOUT_MS);
  mediaSetupTimer = timer;
}
/**
 * Идёт ли сейчас звонок, который нельзя перебивать (v4.32.740).
 *
 * Условие одно и то же у входящего и у исходящего, но записано было дважды —
 * а с v4.32.740 спрашивается трижды: исходящий проверяет занятость ещё раз
 * перед самой записью состояния. Правило, размноженное по местам вызова,
 * расходится молча, поэтому оно здесь одно.
 *
 * `idle` и `ended` заняты не считаются: первое — отсутствие звонка, второе —
 * короткое окно после отбоя, из которого следующий звонок начинается штатно.
 */
function callInProgress(): boolean {
  return !!currentCall && currentCall.state !== 'idle' && currentCall.state !== 'ended';
}
/**
 * Повтор предложения звонка, пока телефон не появится в сети (v4.32.573).
 *
 * Раньше сервер отвечал звонящему `peer_unavailable`, и звонок обрывался на
 * первой же секунде словом «Недоступен» — дозвониться можно было только до
 * человека, который и так смотрит в телефон. Теперь push будит устройство, а
 * предложение повторяется по сокету, пока не доедет или пока не выйдет срок
 * звонка (45 с). На сервере при этом не оседает ничего: sdp несёт адреса
 * устройства, и оставлять его там на хранение нельзя (см. notifications/callPush).
 */
let outgoingRetryTimer: ReturnType<typeof setInterval> | null = null;
/**
 * Номер текущего разговора. Им подписанный ответ привязывается к своему
 * предложению: ответ от прошлого звонка на текущий уже не годится.
 */
let activeCallId: string | null = null;
let outgoingOffer: { myPub: string; peerPubB64: string; body: string } | null = null;
/**
 * Номер звонка, о котором расписка уже выдана (v4.32.615). `peer_unavailable`
 * приходит на каждый повтор предложения, то есть каждые три секунды; расписка
 * же нужна одна на звонок.
 */
let missedReceiptSentFor: string | null = null;
/**
 * Номера предложений, которые уже разбирали (v4.32.615).
 *
 * Конверт предложения годен десять минут — ровно столько же его может слать
 * заново тот, через кого он шёл. Подпись при этом сойдётся: она ручается за
 * автора и за того, кому звонили, но не за то, что звонок ещё идёт. Значит
 * сигнальный сервер, ничего не подделывая, мог звонить телефону снова и снова
 * от имени настоящего собеседника — и после того, как разговор кончился, и
 * пока трубку вовсе не брали.
 *
 * Номер звонка случайный (16 байт) и на каждый звонок свой, поэтому помнить
 * разобранные — достаточно, чтобы отличить повтор от нового звонка. Список
 * ограничен по длине: столько звонков за десять минут не бывает. Повтор самого
 * звонящего (`peer_unavailable`, каждые три секунды) отсекается тем же
 * списком — номер у повтора тот же.
 */
const SEEN_OFFER_MAX = 128;
const seenOfferCallIds = new Set<string>();

/** Запомнить номер звонка. `false` — такой уже был, это повтор. */
function rememberOffer(callId: string): boolean {
  if (seenOfferCallIds.has(callId)) return false;
  seenOfferCallIds.add(callId);
  // Set хранит порядок вставки: выбрасываем тот, что видели раньше всех.
  while (seenOfferCallIds.size > SEEN_OFFER_MAX) {
    const oldest = seenOfferCallIds.values().next().value;
    if (oldest === undefined) break;
    seenOfferCallIds.delete(oldest);
  }
  return true;
}

/**
 * Вернуть номер звонка в оборот (v4.32.623).
 *
 * Нужен там, где номер уже сгорел в списке выше, а обработать предложение не
 * вышло. Без возврата все повторы звонящего (каждые три секунды, до сорока
 * пяти) молча считались бы повторами — и телефон не зазвонил бы ни разу.
 */
function forgetOffer(callId: string): void {
  seenOfferCallIds.delete(callId);
}
/**
 * Свернуть свой исходящий звонок, уступая встречному (v4.32.615).
 *
 * Не `_hangup`: тому положено записать звонок в журнал и предупредить
 * собеседника. Здесь не нужно ни того, ни другого — звонок не оборвался, а
 * слился со встречным, и собеседник узнает об этом по своему же предложению,
 * на которое сейчас и ответим. Запись в журнал появится одна, от общего
 * разговора, а не две — «не дозвонился» и «поговорили».
 */
function yieldOutgoingToGlare(): void {
  if (outgoingTimeoutTimer) { clearTimeout(outgoingTimeoutTimer); outgoingTimeoutTimer = null; }
  stopOfferRetry();
  pendingRemoteIce.length = 0;
  // Поколение обрывает то, что ещё доделывает `initiateCall`: свой микрофон,
  // своё соединение и своё предложение ему теперь ставить некуда.
  callGeneration += 1;
  activeCallId = null;
  missedReceiptSentFor = null;
  cleanupCallResources();
  currentCall = null;
}
/** Как часто повторять предложение звонка тому, кого не было в сети. */
const OFFER_RETRY_INTERVAL_MS = 3000;

function stopOfferRetry(): void {
  if (outgoingRetryTimer) { clearInterval(outgoingRetryTimer); outgoingRetryTimer = null; }
  outgoingOffer = null;
}
/**
 * Срок входящего звонка, которого не берут (v4.32.549).
 *
 * Раньше его не было вовсе: если звонивший исчез, не успев положить трубку,
 * входящий оставался на экране навсегда.
 */
let incomingTimeoutTimer: ReturnType<typeof setTimeout> | null = null;

// v4.32.139 (AUDIT P0 T1): buffer remote ICE candidates that arrive before the
// peer connection exists or before setRemoteDescription resolves. Previously
// candidates were silently dropped (when pc===null) or rejected with
// InvalidStateError and swallowed by .catch(()=>{}) — either path lost ICE
// data, causing outgoing calls to hang up to the 45s timeout.
const pendingRemoteIce: RTCIceCandidateInit[] = [];

async function flushPendingIce(pcRef: RTCPeerConnection): Promise<void> {
  const wrtc = loadWebRtc();
  if (!wrtc) return;
  while (pendingRemoteIce.length > 0) {
    const cand = pendingRemoteIce.shift()!;
    try {
      await pcRef.addIceCandidate(new wrtc.RTCIceCandidate(cand));
    } catch (e) {
      log.warn('ice_flush_failed', { err: e instanceof Error ? e.message : String(e) });
    }
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function emit(): void {
  for (const cb of listeners) {
    try { cb(currentCall); } catch { /* ignore */ }
  }
}

function mediaEnabled(stream: CallMediaStream | null, kind: 'audio' | 'video'): boolean {
  const tracks = kind === 'audio' ? stream?.getAudioTracks?.() : stream?.getVideoTracks?.();
  return tracks?.some((track) => track.enabled && track.readyState !== 'ended') ?? false;
}

function getMediaSnapshot(): CallMediaState {
  return {
    localStream,
    remoteStream,
    localAudioEnabled: mediaEnabled(localStream, 'audio'),
    localVideoEnabled: mediaEnabled(localStream, 'video'),
    canSwitchCamera,
  };
}

function emitMedia(): void {
  const snapshot = getMediaSnapshot();
  for (const cb of mediaListeners) {
    try { cb(snapshot); } catch { /* ignore */ }
  }
}

function stopStream(stream: CallMediaStream | null): void {
  if (!stream?.getTracks) return;
  try {
    for (const track of stream.getTracks()) {
      stopTrack(track);
    }
  } catch { /* ignore malformed native stream objects */ }
}

function stopTrack(track: CallMediaTrack): void {
  try { track.stop(); } catch { /* ignore individual native track failures */ }
}

function releaseTrack(track: CallMediaTrack): void {
  try { track.release?.(); } catch { /* native local source disposal is best effort */ }
}

/** Native wrapper detach must enter the bridge queue before track disposal. */
function disposeOwnedStream(stream: CallMediaStream | null): void {
  const tracks = stream?.getTracks?.() ?? [];
  tracks.forEach(stopTrack);
  releaseStream(stream);
  tracks.forEach(releaseTrack);
}

function clearRemoteStream(): void {
  if (ownsRemoteStream) disposeOwnedStream(remoteStream);
  else stopStream(remoteStream);
  ownsRemoteStream = false;
  remoteStream = null;
  emitMedia();
}

function cleanupCallResources(): void {
  clearMediaSetupDeadline();
  const oldLocalStream = localStream;
  const oldAssociationStream = mediaAssociationStream;
  const oldRemoteStream = remoteStream;
  const oldPc = pc;
  const oldLocalTracks = oldLocalStream?.getTracks?.() ?? [];
  const oldRemoteTracks = oldRemoteStream?.getTracks?.() ?? [];
  acceptingCallId = null;
  mediaRequests.audio += 1;
  mediaRequests.video += 1;
  mediaOperations.audio = Promise.resolve();
  mediaOperations.video = Promise.resolve();
  delete mediaSenders.audio;
  delete mediaSenders.video;
  canSwitchCamera = false;
  cameraDevices = [];
  selectedVideoDeviceId = undefined;
  selectedVideoFacingMode = undefined;
  localStream = null;
  mediaAssociationStream = null;
  remoteStream = null;
  pc = null;
  // v4.32.745: путь принадлежит соединению, а не службе. Оставить отметку
  // здесь — значит записать следующему звонку чужое время соединения.
  iceConnectedAt = null;
  pendingRemoteIce.length = 0;

  if (oldPc) {
    try { oldPc.ontrack = null; } catch { /* ignore */ }
    try { oldPc.onicecandidate = null; } catch { /* ignore */ }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    try { (oldPc as any).oniceconnectionstatechange = null; } catch { /* ignore */ }
  }
  stopStream(oldLocalStream);
  if (oldRemoteStream !== oldLocalStream) stopStream(oldRemoteStream);
  // Android resolves removeTrack through its live track map. Releasing a
  // track first leaves a disposed Java track attached to MediaStream.dispose.
  releaseStream(oldLocalStream);
  if (ownsRemoteStream) releaseStream(oldRemoteStream);
  if (oldAssociationStream !== oldLocalStream && oldAssociationStream !== oldRemoteStream) releaseStream(oldAssociationStream);
  try { oldPc?.close(); } catch { /* ignore */ }
  oldLocalTracks.forEach(releaseTrack);
  if (oldRemoteStream !== oldLocalStream) oldRemoteTracks.forEach(releaseTrack);
  ownsRemoteStream = false;
  emitMedia();
}

/** Release only a native wrapper; the sender/receiver can still own its tracks. */
function releaseStream(stream: CallMediaStream | null): void {
  try {
    const wrtc = loadWebRtc();
    // The browser registry belongs to media ownership, not to an RTCView:
    // several views may share a stream, and wrapper-only streams may have no view.
    if (wrtc?.removeStream) {
      const url = stream?.toURL?.();
      if (url) wrtc.removeStream(url);
    }
  } catch { /* browser registry cleanup is best effort */ }
  try { stream?.release?.(false); } catch { /* native teardown is best effort */ }
}

function tracksOf(stream: CallMediaStream | null, kind: MediaKind): CallMediaTrack[] {
  return (kind === 'audio' ? stream?.getAudioTracks?.() : stream?.getVideoTracks?.()) ?? [];
}

/** Device choice belongs to the call, including while its camera track is stopped. */
function rememberSelectedCamera(track: CallMediaTrack | undefined, fallback?: string): void {
  let actualDeviceId: string | undefined;
  try {
    const settings = track?.getSettings?.();
    actualDeviceId = settings?.deviceId;
    if (nativeCameraDirections(Platform.OS) && (settings?.facingMode === 'user' || settings?.facingMode === 'environment')) selectedVideoFacingMode = settings.facingMode;
  } catch { /* retain the acknowledged requested device */ }
  selectedVideoDeviceId = actualDeviceId || fallback || selectedVideoDeviceId;
}

/** No call state or signaling is touched. The preview owner must stop the result. */
export async function acquireCallPreviewMedia(media: CallMediaPreferences): Promise<CallMediaStream | null> {
  if (!media.audio && !media.video) return null;
  if (!await ensureCallPermissions(media)) throw new Error('call_media_permission_denied');
  const wrtc = loadWebRtc();
  if (!wrtc) throw new Error('call_media_unavailable');
  return await wrtc.mediaDevices.getUserMedia(mediaConstraints(media)) as CallMediaStream;
}

function mediaConstraints(media: CallMediaPreferences): MediaStreamConstraints {
  return { audio: media.audio, video: media.video && (media.videoDeviceId || media.videoFacingMode)
    ? {...(media.videoDeviceId ? {deviceId: {exact: media.videoDeviceId}} : {}),
      ...(media.videoFacingMode ? {facingMode: media.videoFacingMode} : {})} : media.video };
}

export async function listCallVideoInputs(): Promise<CallVideoInput[]> {
  const devices = await loadWebRtc()?.mediaDevices.enumerateDevices?.() ?? [];
  return callVideoInputs(devices, nativeCameraDirections(Platform.OS));
}

/** Reserve the media sections once. Enabling devices later only replaces tracks. */
async function configureMediaSenders(connection: RTCPeerConnection, isVideo: boolean): Promise<Partial<Record<MediaKind, MediaSender>>> {
  const stream = localStream;
  const Stream = loadWebRtc()?.MediaStream;
  if (!mediaAssociationStream) mediaAssociationStream = Stream ? new Stream() : stream;
  const association = mediaAssociationStream;
  const senders: Partial<Record<MediaKind, MediaSender>> = {};
  const mediaPc = connection as unknown as {
    addTransceiver?: (source: MediaKind | CallMediaTrack, init: {direction: string; streams?: CallMediaStream[]}) => MediaTransceiver;
    getTransceivers?: () => MediaTransceiver[];
    addTrack: (track: CallMediaTrack, stream: CallMediaStream) => MediaSender;
  };
  for (const kind of (isVideo ? ['audio', 'video'] : ['audio']) as MediaKind[]) {
    const track = tracksOf(stream, kind)[0];
    if (track && association) {
      // Literal initial-ON path, including after SRD: standard addTrack reuses
      // an unsent receiver transceiver and associates its stream IDs on M124.
      senders[kind] = mediaPc.addTrack(track, association);
      continue;
    }
    if (!mediaPc.addTransceiver) {
      // Older adapters support joining with existing media, but cannot enable
      // an absent track later without renegotiation. Production adapters use Unified Plan.
      continue;
    }
    const existing = mediaPc.getTransceivers?.().find((item) => !item.stopped && item.receiver.track?.kind === kind);
    if (existing) {
      existing.direction = 'sendrecv';
      senders[kind] = existing.sender;
    } else {
      senders[kind] = mediaPc.addTransceiver(kind, {
        direction: 'sendrecv', ...(association ? {streams: [association]} : {}),
      }).sender;
    }
  }
  return senders;
}

/** Device labels may be hidden before consent; unknown or one camera means no flip. */
export async function refreshCallCameraAvailability(): Promise<boolean> {
  const generation = callGeneration;
  const connection = pc;
  try {
    const devices = await loadWebRtc()?.mediaDevices.enumerateDevices?.() ?? [];
    if (callGeneration !== generation || pc !== connection) return false;
    cameraDevices = callVideoInputs(devices, nativeCameraDirections(Platform.OS));
    canSwitchCamera = cameraDevices.length > 1 && mediaEnabled(localStream, 'video');
  } catch {
    if (callGeneration !== generation || pc !== connection) return false;
    canSwitchCamera = false;
  }
  emitMedia();
  return canSwitchCamera;
}

function installLocalTrack(kind: MediaKind, track: CallMediaTrack, acquired: CallMediaStream): void {
  const previous = localStream;
  const replaced = tracksOf(previous, kind);
  const retained = (previous?.getTracks?.() ?? []).filter((item) => !replaced.includes(item));
  const Stream = loadWebRtc()?.MediaStream;
  if (Stream) localStream = new Stream([...retained, track]);
  else if (!previous) localStream = acquired;
  else {
    if (!previous.addTrack) throw new Error('call_media_stream_update_unavailable');
    replaced.forEach((item) => previous.removeTrack?.(item));
    previous.addTrack(track);
  }
  if (previous !== localStream) releaseStream(previous);
  if (acquired !== localStream) releaseStream(acquired);
  replaced.forEach(stopTrack);
  replaced.forEach(releaseTrack);
  if (kind === 'video') rememberSelectedCamera(track);
  emitMedia();
}

async function setCallMediaEnabled(kind: MediaKind, enabled: boolean): Promise<boolean> {
  const generation = callGeneration;
  const connection = pc;
  const request = ++mediaRequests[kind];
  // Privacy takes effect immediately, even while a previous acquisition is pending.
  if (!enabled) {
    tracksOf(localStream, kind).forEach((track) => { track.enabled = false; });
    if (kind === 'video') canSwitchCamera = false;
    emitMedia();
  }
  const current = (): boolean => callGeneration === generation && pc === connection && !!connection &&
    mediaRequests[kind] === request && (currentCall?.state === 'outgoing' || currentCall?.state === 'connected');
  const operation = mediaOperations[kind].catch(() => undefined).then(async () => {
    if (!current() || (kind === 'video' && !currentCall?.isVideo)) return false;
    const sender = mediaSenders[kind];
    if (!sender?.replaceTrack) return false;
    if (!enabled) {
      try { await sender.replaceTrack(null); } catch { /* disabled tracks remain private even on detach failure */ }
      if (!current()) return false;
      const old = tracksOf(localStream, kind);
      old.forEach(stopTrack);
      old.forEach((track) => {
        localStream?.removeTrack?.(track);
      });
      if (!localStream?.getTracks?.().length) {
        releaseStream(localStream);
        localStream = null;
      }
      old.forEach(releaseTrack);
      emitMedia();
      return false;
    }
    if (mediaEnabled(localStream, kind)) return true;
    let acquired: CallMediaStream | null = null;
    try {
      if (!await ensureCallPermissions({audio: kind === 'audio', video: kind === 'video'}) || !current()) return false;
      const wrtc = loadWebRtc();
      if (!wrtc) return false;
      acquired = await wrtc.mediaDevices.getUserMedia(mediaConstraints({
        audio: kind === 'audio', video: kind === 'video', videoDeviceId: selectedVideoDeviceId,
        videoFacingMode: selectedVideoFacingMode,
      })) as CallMediaStream;
      const track = tracksOf(acquired, kind)[0];
      if (!track || !current()) { disposeOwnedStream(acquired); return false; }
      track.enabled = false;
      await sender.replaceTrack(track);
      // RNWebRTC124 swallows native replaceTrack errors; track identity is the acknowledgement.
      if (!current() || sender.track !== track) { disposeOwnedStream(acquired); return false; }
      track.enabled = true;
      installLocalTrack(kind, track, acquired);
      if (kind === 'video') await refreshCallCameraAvailability();
      return current() && mediaEnabled(localStream, kind);
    } catch (e) {
      disposeOwnedStream(acquired);
      log.warn('call_media_enable_failed', {kind, err: e instanceof Error ? e.message : String(e)});
      if (current()) emitMedia();
      return false;
    }
  });
  mediaOperations[kind] = operation;
  return operation;
}

/** Returns the actual local enabled state; permission denial keeps the device off. */
export function setCallAudioEnabled(enabled: boolean): Promise<boolean> {
  return setCallMediaEnabled('audio', enabled);
}
export function setCallVideoEnabled(enabled: boolean): Promise<boolean> {
  return setCallMediaEnabled('video', enabled);
}

function setState(state: CallState, extra?: Partial<CallInfo>): void {
  if (!currentCall) return;
  currentCall = { ...currentCall, state, ...extra };
  emit();
}

/**
 * ICE нашёл путь — с этой секунды разговор действительно идёт (v4.32.745).
 *
 * Порядок двух событий не задан, поэтому сводит их вместе тот, кто пришёл
 * вторым: путь нашёлся при уже начатом разговоре — время проставит эта
 * функция; разговор начался при уже найденном пути — его проставит сам
 * переход, он читает `iceConnectedAt`.
 *
 * Повторное соединение после разрыва (ICE сорвался и подобрал пару заново)
 * время не переписывает: разговор тот же самый, и считается он с первой
 * секунды, когда собеседника стало слышно.
 */
function markMediaConnected(): void {
  clearMediaSetupDeadline();
  if (iceConnectedAt === null) iceConnectedAt = Date.now();
  if (currentCall && currentCall.state === 'connected' && currentCall.connectedAt === null) {
    setState('connected', { connectedAt: iceConnectedAt });
  }
}

async function getSignaling(): Promise<WebRTCSignaling | null> {
  if (signaling) return signaling;
  const cfg = await loadConfig();
  // v4.32.381: адрес уже приведён к пригодному для запроса виду в core/config
  // (см. normalizeEndpoints). Здесь остаётся только «задан или нет»: своя
  // нормализация тут расходилась с той, что делали push и диагностика, и все
  // три расходились с той, что делает экран настроек.
  const url = cfg.webrtc.signalingUrl;
  if (!url) {
    lastRegisterError = 'no_signaling_url';
    return null;
  }
  signaling = new WebRTCSignaling(url);
  return signaling;
}

/**
 * v4.32.124 (AUDIT P1): serialize concurrent ensureRegistered() calls via an
 * in-flight promise. Previously two callers (e.g. initCallService + an
 * incoming-offer trigger) could both observe signalingRegistered=false and
 * each run connect() + _setupIncomingHandlers, duplicating onOffer/onAnswer/
 * onIceCandidate subscriptions — every incoming signalling event then fired
 * twice.
 */
/**
 * v4.32.587. Повтор регистрации на сигнальном сервере.
 *
 * `ensureRegistered` звался ровно дважды: один раз при запуске и потом из
 * `initiateCall`. Если первая попытка не удалась — сервер лежал, сети ещё не
 * было, телефон только проснулся, — повторить её было НЕЧЕМ. Исходящий звонок
 * пробовал заново и потому иногда оживал; входящий не пробовал никогда, и
 * телефон оставался невидимым для звонящих до перезапуска приложения, ничем
 * этого не показывая.
 *
 * v4.32.615: таймер стал постоянным сторожем, а не разовым добором.
 *
 * Он заводился только если НЕ УДАЛАСЬ ПЕРВАЯ попытка, и снимался с первым же
 * успехом. Дальше регистрацию держал сам транспорт: при обрыве socket.io сам
 * переподключается и зовёт `reregisterAfterReconnect`. Но перерегистрация там
 * делается ровно один раз, а её неудача — истёкшее ожидание вызова, отказ
 * сервера — только пишется в журнал. Сокет при этом остаётся живым, поэтому
 * второго `connect` не будет, и повторить попытку становится нечем: телефон
 * снова невидим для звонящих до перезапуска, и опять ничем этого не
 * показывает. Разница с первым случаем только в том, что теперь до этого надо
 * доехать в метро.
 *
 * Сторож дёшев: `ensureRegistered` при живой регистрации спрашивает у
 * транспорта булев признак и выходит, в сеть не ходит.
 */
const REGISTER_RETRY_MS = 15_000;
let registerRetryTimer: ReturnType<typeof setInterval> | null = null;
/** Последняя причина отказа регистрации — для экрана диагностики. */
let lastRegisterError: string | null = null;

function stopRegisterRetry(): void {
  if (registerRetryTimer) {
    clearInterval(registerRetryTimer);
    registerRetryTimer = null;
  }
}

let ensureRegisteredInFlight: Promise<WebRTCSignaling | null> | null = null;
let ensureRegisteredInFlightEpoch = -1;
async function ensureRegistered(myPub: string, epoch = serviceEpoch): Promise<WebRTCSignaling | null> {
  if (ensureRegisteredInFlight && ensureRegisteredInFlightEpoch === epoch) return ensureRegisteredInFlight;
  const doIt = async (): Promise<WebRTCSignaling | null> => {
    const sig = await getSignaling();
    if (!sig) return null;
    if (serviceEpoch !== epoch || myPubB64Global !== myPub) return null;
    const transportRegistered = typeof sig.isRegistered === 'function' ? sig.isRegistered() : signalingRegistered;
    if (!signalingRegistered || !transportRegistered) {
      signalingRegistered = false;
      try {
        await sig.connect();
        if (serviceEpoch !== epoch || myPubB64Global !== myPub) return null;
        if (!mySigningPair) throw new Error('call_signaling_key_missing');
        await sig.register(myPub, myPub, mySigningPair); // roomId=myPub, peerId=myPub for call routing
        if (serviceEpoch !== epoch || myPubB64Global !== myPub) {
          try { sig.disconnect?.(); } catch { /* stale session */ }
          return null;
        }
        signalingRegistered = true;
        lastRegisterError = null;
        _setupIncomingHandlers(sig, myPub);
      } catch (e) {
        lastRegisterError = e instanceof Error ? e.message : String(e);
        log.warn('call_signaling_register_failed', { err: lastRegisterError });
        return null;
      }
    }
    return sig;
  };
  ensureRegisteredInFlightEpoch = epoch;
  ensureRegisteredInFlight = doIt().finally(() => {
    if (ensureRegisteredInFlightEpoch === epoch) {
      ensureRegisteredInFlight = null;
      ensureRegisteredInFlightEpoch = -1;
    }
  });
  return ensureRegisteredInFlight;
}

// v4.32.192 (Round-22 #2): shape-validate signaling payloads. A rogue/MITM
// signaling server can send oversized fromPeerId or sdp to corrupt state or
// OOM. fromPeerId must look like a base64 pubkey (43-48 chars); sdp capped.
//
// v4.32.427: своя копия правила уехала в pubKeyFormat. Копия разошлась с
// собственным комментарием: тот обещал 43–48 символов, а код принимал до 64 —
// то есть строку в полтора ключа длиной сигнальный сервер мог выдать за
// идентификатор собеседника.
//
// v4.32.832: псевдоним `isValidPeerId` убран. С v4.32.830 строка с провода
// идёт через `canonPubKeyB64`, который проверку формы делает сам, — и
// псевдоним остался без единого вызывающего, обещая проверку, которой в этом
// файле больше нет.
const MAX_SDP_LEN = 64 * 1024;
function isValidSdp(s: unknown): s is string {
  return typeof s === 'string' && s.length > 0 && s.length <= MAX_SDP_LEN;
}

/**
 * v4.32.581. Отправитель события — тот и только тот, с кем идёт разговор.
 *
 * Предложение (`onOffer`) идентификатор звонящего требовало, а ответ,
 * ICE-кандидат и «положили трубку» — нет: проверка вида
 * `msg.fromPeerId && msg.fromPeerId !== peer` пропускала событие без поля
 * вовсе. Послабление осталось от времён, когда сигнальный сервер поля ещё не
 * ставил; сейчас он ставит его на всех четырёх событиях (`fromPeerId:
 * registration.peerId`), и единственное, что послабление делало, — снимало
 * ровно ту проверку, ради которой этот блок и написан: сигнальный сервер в
 * модели угроз считается недоверенным, и событие без отправителя рвало любой
 * разговор, а ответ без отправителя ещё и уезжал в `setRemoteDescription`.
 */
function isFromPeer(fromPeerId: unknown, peer: string | undefined): boolean {
  // v4.32.830: сравниваются ключи, а не записи. Собеседник в разговоре записан
  // каноном, и строка с провода обязана свестись к нему же.
  return !!peer && canonPubKeyB64(fromPeerId) === peer;
}

function _setupIncomingHandlers(sig: WebRTCSignaling, myPub: string): void {
  sig.onOffer(async (msg) => {
    // v4.32.830: канон, а не строка сервера. Иначе запрет ниже искал в своём
    // списке ту запись ключа, которую выбрал звонящий, — а выбирает он её сам.
    const fromPubB64 = canonPubKeyB64(msg.fromPeerId);
    if (!fromPubB64 || fromPubB64 === myPub) return;
    if (!isValidSdp(msg.sdp)) return;
    // v4.32.318: заблокированный контакт до сих пор мог звонить. Сообщения от
    // него не доходили, «печатает…» не показывалось, отметки о прочтении не
    // уходили — а видеозвонок звонил на весь дом. Блокировка означает «этот
    // человек со мной не связывается», и звонок из неё не исключение.
    //
    // Молча: ни «занято», ни «отклонён». Любой ответ отсюда — это сигнал, что
    // устройство на связи и приложение работает; звонящему полагается видеть
    // ровно то же, что и при выключенном телефоне.
    await rateLimiter.whenReady();
    if (rateLimiter.isBlocked(fromPubB64)) {
      log.info('call_blocked_drop', { from: fromPubB64.slice(0, 8) });
      return;
    }
    // v4.32.585: подпись — первое, что проверяется у содержимого. Пока
    // конверт не вскрыт, мы не знаем ни SDP, ни номера звонка, ни даже того,
    // что предложение вообще исходит от собеседника, а не от сигнального
    // сервера. Поэтому и «занято» отсюда уходит только на проверенное
    // предложение: отвечать на неподтверждённое — значит подтверждать
    // постороннему, что телефон на связи.
    const pair = mySigningPair;
    if (!pair) return;
    const offerEnvelope = await openCallEnvelope(msg.sdp, {
      kind: 'offer',
      from: fromPubB64,
      to: myPub,
    });
    if (!offerEnvelope || offerEnvelope.sdp === undefined) {
      log.warn('call_offer_unverified', { from: fromPubB64.slice(0, 8) });
      return;
    }
    const isVideo = offerEnvelope.isVideo === true;

    // v4.32.615: тот же номер звонка второй раз — это повтор, а не звонок.
    // Молча: любой ответ отсюда сообщал бы пересылающему, что телефон на
    // связи, а повтор он мог прислать и сам.
    if (!rememberOffer(offerEnvelope.callId)) {
      log.info('call_offer_replay', { from: fromPubB64.slice(0, 8) });
      return;
    }

    // v4.32.573: новый звонок от того же человека, пока не убран прошлый, —
    // не «занято». (Дословный повтор предложения сюда уже не доходит: его
    // отсекает номер звонка выше.) Звонящий повторяет предложение, пока
    // телефон не появится в сети, и первый же дошедший повтор ставит звонок в
    // состояние «входящий». Ответить на следующий повтор «занято» значило бы
    // обрывать ровно тот звонок, который только что зазвонил.
    if (currentCall
      && (currentCall.state === 'incoming' || currentCall.state === 'connected')
      && currentCall.peerPubB64 === fromPubB64) {
      return;
    }
    // v4.32.615: встречный звонок. Двое набрали друг друга разом — и оба
    // получали «Занято»: у каждого чужое предложение приходило на свой
    // исходящий. Кому уступить, обе стороны считают одинаково — по ключам,
    // третий среди которых не появится: чей ключ больше, тот свой звонок и
    // держит. Уступивший сворачивает исходящий молча и принимает встречное
    // предложение как входящее; на той стороне телефон продолжает звонить и
    // дожидается ответа.
    if (currentCall
      && currentCall.state === 'outgoing'
      && currentCall.peerPubB64 === fromPubB64) {
      if (myPub > fromPubB64) {
        // Их предложение мы не берём, но баннер, которым их push разбудил наш
        // телефон, всё равно наш: звонок с той стороны уже свёрнут.
        dismissCallBanner(offerEnvelope.callId);
        log.info('call_glare_hold', { peer: fromPubB64.slice(0, 8) });
        return;
      }
      log.info('call_glare_yield', { peer: fromPubB64.slice(0, 8) });
      yieldOutgoingToGlare();
    }

    if (callInProgress()) {
      // Busy — decline automatically
      try {
        sig.sendAnswer(fromPubB64, await sealCallEnvelope(pair, myPub, {
          kind: 'answer', to: fromPubB64, callId: offerEnvelope.callId, control: 'busy',
        }));
      } catch (e) {
        // v4.32.623: единственный await после того, как номер звонка сгорел в
        // списке повторов. Сорвалось запечатывание — вернём номер, иначе
        // следующий повтор мы отбросим как «уже видели» и «занято» не уйдёт
        // вообще ни разу: звонящий будет слушать гудки до самого срока.
        forgetOffer(offerEnvelope.callId);
        throw e;
      }
      return;
    }

    // v4.32.142 (AUDIT P1 T2): if we're in the post-hangup 'ended' window, the
    // reset timer is armed and would nuke the fresh incoming call we're about
    // to install 2500ms from now. Cancel it before overwriting state.
    if (currentCall?.state === 'ended' && endedResetTimer) {
      clearTimeout(endedResetTimer);
      endedResetTimer = null;
    }

    activeCallId = offerEnvelope.callId;
    pendingOffer = {
      fromPubB64,
      fromName: fromPubB64.slice(0, 12),
      isVideo,
      sdp: offerEnvelope.sdp,
      callId: offerEnvelope.callId,
    };
    // v4.32.573: предложение доехало — баннер из шторки больше не нужен.
    dismissCallBanner(offerEnvelope.callId);

    currentCall = {
      state: 'incoming',
      peerPubB64: fromPubB64,
      peerName: fromPubB64.slice(0, 12),
      isVideo,
      connectedAt: null,
      direction: 'incoming',
      startedAt: Date.now(),
    };
    callGeneration += 1;
    // v4.32.549: у входящего звонка появился срок. Без него исчезнувший
    // звонящий (упало приложение, пропала сеть) оставлял звонок на экране
    // навсегда — гасить его было нечем.
    if (incomingTimeoutTimer) { clearTimeout(incomingTimeoutTimer); incomingTimeoutTimer = null; }
    incomingTimeoutTimer = setTimeout(() => {
      incomingTimeoutTimer = null;
      if (currentCall?.state === 'incoming') {
        void _hangup('unanswered', 'ringing_timeout');
      }
    }, ringingTimeoutMs('incoming') ?? INCOMING_RINGING_TIMEOUT_MS);
    emit();
  });

  sig.onAnswer(async (msg) => {
    if (!currentCall || currentCall.state !== 'outgoing') return;
    if (!isFromPeer(msg.fromPeerId, currentCall.peerPubB64)) return;
    // v4.32.585: ответ тоже под подписью — и отказ в том числе. Раньше строки
    // 'busy' и 'declined' сервер мог выдумать сам и оборвать любой звонок, а
    // подменённый SDP ответа давал ту же посадку посередине, что и подменённое
    // предложение. Номер звонка в конверте отсекает ответ от прошлого звонка.
    const answerEnvelope = await openCallEnvelope(msg.sdp, {
      kind: 'answer',
      // v4.32.830: канон разговора, а не строка сервера; isFromPeer выше уже
      // подтвердил, что это один и тот же ключ.
      from: currentCall.peerPubB64,
      to: myPub,
      ...(activeCallId ? { callId: activeCallId } : {}),
    });
    if (!answerEnvelope) {
      log.warn('call_answer_unverified', { from: String(msg.fromPeerId).slice(0, 8) });
      return;
    }
    if (answerEnvelope.control) {
      // И «занято», и «отклонён» — отказ собеседника, а не «не дозвонились».
      await _hangup('declined', answerEnvelope.control === 'busy' ? 'Занято' : 'Отклонён', 'remote');
      return;
    }
    if (answerEnvelope.sdp === undefined) return;
    try {
      const wrtc = loadWebRtc();
      const answerPc = pc;
      const generation = callGeneration;
      if (!answerPc || !wrtc) return;
      await answerPc.setRemoteDescription(new wrtc.RTCSessionDescription({ type: 'answer', sdp: answerEnvelope.sdp }));
      if (callGeneration !== generation || pc !== answerPc || currentCall?.state !== 'outgoing') return;
      await flushPendingIce(answerPc);
      if (callGeneration !== generation || pc !== answerPc || currentCall?.state !== 'outgoing') return;
      // v4.32.745: трубку сняли — но слышно ли друг друга, ответ SDP не
      // говорит. Время разговора ставит ICE, когда найдёт проходимый путь;
      // до тех пор здесь `null`, и это не «ещё не успели заполнить», а
      // «звука пока нет» — на нём держатся и надпись на экране, и журнал.
      setState('connected', { connectedAt: iceConnectedAt });
      armMediaSetupDeadline(answerPc, generation, answerEnvelope.callId);
    } catch (e) {
      log.warn('call_set_remote_answer_failed', { err: e instanceof Error ? e.message : String(e) });
    }
  });

  // v4.32.615: завершение принимается только под подписью собеседника.
  // Конверт едет внутри самого объекта кандидата — поле `type: 'hangup'`
  // осталось на прежнем месте, поэтому сигнальному серверу менять нечего:
  // он и раньше пересылал кандидат как есть.
  const handleSignedHangup = async (sealed: unknown): Promise<void> => {
    const peer = currentCall?.peerPubB64;
    if (!peer) return;
    const envelope = await openCallEnvelope(sealed, {
      kind: 'hangup',
      from: peer,
      to: myPub,
      ...(activeCallId ? { callId: activeCallId } : {}),
    });
    if (!envelope) {
      log.warn('call_hangup_unverified', { from: peer.slice(0, 8) });
      return;
    }
    log.info('call_remote_hangup_received');
    // Собеседник положил трубку. Если разговор ещё не начался, для нас это
    // несостоявшийся звонок, а не наш отказ.
    void _hangup('unanswered', 'Завершён', 'remote');
  };

  sig.onIceCandidate((msg) => {
    if (!isFromPeer(msg.fromPeerId, currentCall?.peerPubB64)) return;
    const sentinel = msg.candidate as { type?: string; e?: unknown } | null | undefined;
    if (sentinel && sentinel.type === 'hangup') {
      void handleSignedHangup(sentinel.e);
      return;
    }
    if (!msg.candidate) return;
    const wrtc = loadWebRtc();
    if (!wrtc) return;
    // v4.32.139 (AUDIT P0 T1): buffer if pc not yet created (callee hasn't
    // accepted) or remoteDescription not yet set (caller awaiting answer).
    // Flushed in initiateCall/onAnswer + acceptCall after setRemoteDescription.
    if (!pc || !pc.remoteDescription) {
      // v4.32.193 (Round-23 #3): cap pending-ICE buffer. A rogue signaling
      // server can flood candidates before pc/remoteDescription exists, OOM
      // the heap, and produce a multi-second flushPendingIce microtask storm
      // on accept. 64 candidates is far above any legitimate ICE gather.
      if (pendingRemoteIce.length >= 64) return;
      pendingRemoteIce.push(msg.candidate as RTCIceCandidateInit);
      return;
    }
    try {
      void pc.addIceCandidate(new wrtc.RTCIceCandidate(msg.candidate)).catch((e: unknown) => {
        log.warn('ice_add_failed', { err: e instanceof Error ? e.message : String(e) });
      });
    } catch { /* ignore */ }
  });

  // Событие `hangup` сигнального сервера ничего не подписывает: `fromPeerId`
  // в нём проставляет сам сервер, а места под конверт в нём нет — его формат
  // проверяется сервером по точному набору полей. Слушателя оставляем, чтобы
  // событие не считалось необработанным, но рвать по нему звонок нельзя:
  // именно этим сервер и обрывал бы любой разговор. Клиенты прошлых версий
  // шлют его вместе с сентинелом в ICE — там же приедет и их конверт, когда
  // они обновятся. До обновления цена такая: соединённый звонок закроется по
  // разрыву ICE (10 с), звонящий на входящем — по таймеру дозвона.
  const handleRemoteHangup = (msg: { fromPeerId?: string }): void => {
    if (!isFromPeer(msg.fromPeerId, currentCall?.peerPubB64)) return;
    log.info('call_hangup_event_ignored');
  };
  const callSig = sig as unknown as CallSignaling;
  if (typeof callSig.onHangup === 'function') {
    callSig.onHangup(handleRemoteHangup);
  } else if (callSig.socket) {
    callSig.socket.off?.('hangup');
    callSig.socket.on('hangup', handleRemoteHangup);
  }

  sig.onMissedCalls(async (msg) => {
    const calls = Array.isArray(msg?.calls) ? msg.calls.slice(0, 50) : [];
    // Список приезжает первым событием после регистрации — как раз тогда,
    // когда блок-лист ещё поднимается с диска. Тот же приём, что в onOffer:
    // дождаться, иначе отсев не сработает ровно в момент своей нужды.
    await rateLimiter.whenReady();
    const intake = await recordMissedCalls(calls, myPub);
    if (intake.added > 0) {
      log.info('call_missed_delivered', { count: intake.added });
      try {
        // Тот же приём, что и у dismissCallBanner: модуль уведомлений тянется
        // по требованию, чтобы звонки не зависели от него на старте.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const notifications = require('../../notifications/pushNotifications') as {
          notifyMissedCall(opts: { count: number }): Promise<void>;
        };
        void notifications.notifyMissedCall({ count: intake.added })
          .catch(() => { /* журнал уже пополнен */ });
      } catch { /* notifee не подключён (тесты, Expo Go) */ }
    }
    // v4.32.744: сказать человеку — важнее, чем сохранить, поэтому уведомление
    // поднимается и когда запись не легла: звонок он увидит хотя бы сейчас, в
    // списке, живущем в памяти. А вот расписку сервер получит только за
    // записанное — не записанное он отдаст ещё раз при следующем входе, и
    // повтор не раздвоит запись: тот же звонок уже отсеется по совпадению
    // ключа и времени.
    if (!intake.stored) log.warn('call_missed_not_stored', { count: intake.added });
    return intake.stored;
  });

  sig.onPeerUnavailable((msg) => {
    if (!currentCall || currentCall.peerPubB64 !== msg.targetPeerId) return;
    // v4.32.573: «нет в сети» больше не значит «недоступен». У закрытого
    // приложения сокета нет по определению, и прежний обрыв означал, что
    // дозвониться до свёрнутого телефона нельзя вовсе. Push уже отправлен —
    // остаётся повторять предложение, пока телефон не появится; не появится
    // за 45 секунд — звонок кончится обычным «Нет ответа».
    if (currentCall.state === 'outgoing') {
      // Человека нет в сети — сервер придержит звонок до его возвращения.
      // Расписка нужна для того, чтобы придержанному звонку он потом поверил.
      const receiptCallId = activeCallId;
      const receiptPair = mySigningPair;
      if (receiptCallId && receiptPair && missedReceiptSentFor !== receiptCallId) {
        missedReceiptSentFor = receiptCallId;
        const target = msg.targetPeerId;
        void (async () => {
          try {
            const sealed = await sealCallEnvelope(receiptPair, myPub, {
              kind: 'missed', to: target, callId: receiptCallId,
            });
            const s2 = await getSignaling();
            s2?.sendMissedReceipt(target, sealed);
          } catch {
            // Не ушла — звонок просто не попадёт в чужой журнал.
            if (missedReceiptSentFor === receiptCallId) missedReceiptSentFor = null;
          }
        })();
      }
      if (!outgoingRetryTimer && outgoingOffer) {
        log.info('call_awaiting_wake', { to: msg.targetPeerId.slice(0, 8) });
        outgoingRetryTimer = setInterval(() => {
          const pending = outgoingOffer;
          if (!pending || currentCall?.state !== 'outgoing') { stopOfferRetry(); return; }
          void (async () => {
            try {
              const s2 = await getSignaling();
              s2?.sendOffer(pending.myPub, pending.peerPubB64, pending.body);
            } catch { /* следующая попытка через интервал */ }
          })();
        }, OFFER_RETRY_INTERVAL_MS);
      }
      return;
    }
    // v4.32.633: `peer_unavailable` сервер сочиняет сам — подписи в событии
    // нет, а `targetPeerId` он же и проставляет, так что сверка с
    // `currentCall.peerPubB64` не даёт ничего. Рвать по нему разговор нельзя
    // ровно по той причине, что разобрана выше у события `hangup`: этим
    // сервер обрывал бы любой звонок между двумя людьми, и со стороны это
    // выглядело бы не нападением, а плохой связью. Цена отказа от обрыва уже
    // уплачена в другом месте: соединённый звонок закроет сторож ICE (разрыв
    // — сразу, «потерян» — через 10 секунд), входящий — срок дозвона.
    log.info('call_peer_unavailable_ignored', { state: currentCall.state });
  });
}

async function _createPc(myPub: string, remotePub: string): Promise<RTCPeerConnection | null> {
  const wrtc = loadWebRtc();
  if (!wrtc) return null;
  const sig = await getSignaling();
  const iceServers = await getIceServers(sig);
  const newPc = new wrtc.RTCPeerConnection({ iceServers });
  if (sig) {
    newPc.onicecandidate = (ev: RTCPeerConnectionIceEvent) => {
      if (ev.candidate) {
        sig.sendIceCandidate(remotePub, ev.candidate.toJSON() as Record<string, unknown>);
      }
    };
  }
  // v4.32.124 (AUDIT P0 #6): ICE failure / disconnect watchdog. Without this,
  // a silent mid-call network drop leaves the call stuck in `connected`
  // forever (UI shows "active" while no media flows). On `failed` we tear
  // down immediately; on `disconnected` we give ICE a 10s grace to recover
  // before hanging up.
  let iceGraceTimer: ReturnType<typeof setTimeout> | null = null;
  const clearGrace = (): void => {
    if (iceGraceTimer) { clearTimeout(iceGraceTimer); iceGraceTimer = null; }
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (newPc as any).oniceconnectionstatechange = () => {
    if (pc !== newPc) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const st = (newPc as any).iceConnectionState as string | undefined;
    if (st === 'failed') {
      clearGrace();
      void _hangup('unanswered', 'ice_failed');
    } else if (st === 'disconnected') {
      clearGrace();
      iceGraceTimer = setTimeout(() => {
        // v4.32.192 (Round-22 #4): guard pc generation. If _hangup already
        // ran and a NEW pc was created for a follow-up call, this stale
        // timer must NOT terminate the new call.
        if (pc !== newPc) return;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const cur = (newPc as any).iceConnectionState as string | undefined;
        if (cur === 'disconnected' || cur === 'failed') {
          void _hangup('unanswered', 'ice_disconnected_timeout');
        }
      }, 10_000);
    } else if (st === 'connected' || st === 'completed') {
      clearGrace();
      markMediaConnected();
    } else if (st === 'closed') {
      clearGrace();
    }
  };
  newPc.ontrack = (event: RTCTrackEvent) => {
    if (pc !== newPc) return;
    const tracks = [...(remoteStream?.getTracks?.() ?? [])];
    const incoming = [event.track as unknown as CallMediaTrack, ...(event.streams ?? []).flatMap((stream) =>
      (stream as unknown as CallMediaStream).getTracks?.() ?? [])].filter(Boolean);
    for (const track of incoming) {
      if (!tracks.some((old) => old === track || (!!track.id && old.id === track.id))) tracks.push(track);
    }
    const old = remoteStream;
    const oldOwned = ownsRemoteStream;
    // A fresh wrapper also makes RTCView rebind when audio preceded video.
    // event.streams is allowed to be empty for transceivers without an msid.
    if (wrtc.MediaStream) {
      remoteStream = new wrtc.MediaStream(tracks);
      ownsRemoteStream = true;
    } else {
      remoteStream = event.streams?.[0] as unknown as CallMediaStream ?? remoteStream;
      ownsRemoteStream = false;
    }
    emitMedia();
    if (oldOwned && old !== remoteStream) releaseStream(old);
  };
  return newPc;
}

async function sendHangupSignal(peer: string, state: CallState, callId: string | null): Promise<void> {
  // Prefer a dedicated event when the transport exposes it. The current
  // WebRTCSignaling wrapper predates that API, so its Socket.IO socket is also
  // supported here while the ICE sentinel remains the compatibility path.
  const sig = signaling ?? await getSignaling();
  if (!sig) return;
  if (state === 'incoming') {
    // v4.32.585: отказ тоже подписан. Неподписанное «отклонён» умел выдумать
    // сигнальный сервер, и звонящему это выглядело как отказ собеседника.
    const pair = mySigningPair;
    const myPub = myPubB64Global;
    if (!pair || !myPub || !callId) return;
    try {
      sig.sendAnswer(peer, await sealCallEnvelope(pair, myPub, {
        kind: 'answer', to: peer, callId, control: 'declined',
      }));
    } catch { /* ignore */ }
    return;
  }
  if (state !== 'outgoing' && state !== 'connected') return;

  const callSig = sig as unknown as CallSignaling;
  try {
    if (typeof callSig.sendHangup === 'function') {
      callSig.sendHangup(peer);
    } else {
      callSig.socket?.emit('hangup', { targetPeerId: peer });
    }
  } catch { /* legacy signaling fallback still runs */ }
  // Ключ `type` остаётся прежним: клиент прошлой версии рвёт звонок по нему и
  // лишнего поля не замечает. Новый клиент рвёт только по конверту, поэтому
  // без подписи (нет ключа или номера звонка) уходит голый сентинел — он
  // достанется старым клиентам, а новые его не примут, и это верная сторона.
  let sealedHangup: string | null = null;
  const hangupPair = mySigningPair;
  const hangupPub = myPubB64Global;
  if (hangupPair && hangupPub && callId) {
    try {
      sealedHangup = await sealCallEnvelope(hangupPair, hangupPub, {
        kind: 'hangup', to: peer, callId,
      });
    } catch { sealedHangup = null; }
  }
  try {
    sig.sendIceCandidate(peer, sealedHangup ? { type: 'hangup', e: sealedHangup } : { type: 'hangup' });
  } catch { /* ignore */ }
}

/**
 * Завершить звонок.
 *
 * v4.32.549: у завершения появился источник. Раньше сигнал собеседнику слал
 * только `hangupCall`, то есть нажатие человека, а все внутренние завершения —
 * сорок пять секунд без ответа, отказ ICE, разрыв, неудачный запуск — рвали
 * звонок молча. На исходящем это значило, что мы бросали дозваниваться, а
 * телефон собеседника продолжал звонить: остановить его было нечем.
 */
async function _hangup(
  cause: CallEndCause,
  note?: string,
  origin: TeardownOrigin = 'local'
): Promise<void> {
  // v4.32.177: clear outgoing timeout — чтобы он не выстрелил на следующий
  // звонок, запущенный в пределах 45-секундного окна предыдущего.
  if (outgoingTimeoutTimer) { clearTimeout(outgoingTimeoutTimer); outgoingTimeoutTimer = null; }
  if (incomingTimeoutTimer) { clearTimeout(incomingTimeoutTimer); incomingTimeoutTimer = null; }
  stopOfferRetry();
  // v4.32.124 (AUDIT P0 #5): guard against null currentCall. Reachable via
  // the catch in initiateCall after early abort, or if _hangup runs twice
  // (ICE watchdog + user hangup + 45s timeout all racing). Previously the
  // non-null assertion `currentCall!` crashed. Also idempotent re-entry
  // on state === 'ended' — don't re-record, don't re-tear-down.
  if (!currentCall) {
    pendingOffer = null;
    activeCallId = null;
    cleanupCallResources();
    return;
  }
  if (currentCall.state === 'ended') {
    cleanupCallResources();
    return;
  }
  // Сигнал уходит ДО того, как мы разберём своё состояние: собеседнику надо
  // сказать, в каком виде звонок был у нас (звонящий входящий — это отказ,
  // исходящий или разговор — обычная трубка).
  const notifyPromise =
    myPubB64Global && shouldNotifyPeer(currentCall.state, origin)
      ? sendHangupSignal(currentCall.peerPubB64, currentCall.state, activeCallId)
      : null;
  // v4.32.139 (AUDIT P0 T1): clear buffered remote ICE to prevent leak
  // between calls.
  pendingRemoteIce.length = 0;
  // Record call in log before clearing state
  if (currentCall.state !== 'idle') {
    log.info('call_hangup', {
      cause,
      note: note ?? null,
      state: currentCall.state,
      direction: currentCall.direction,
      connected: currentCall.connectedAt !== null,
    });
    recordCallEnd(currentCall, Date.now(), cause);
  }
  callGeneration += 1;
  activeCallId = null;
  cleanupCallResources();

  currentCall = { ...currentCall, state: 'ended', endReason: note === 'media_setup_timeout' ? note : undefined };
  emit();
  // Reset to idle after short delay.
  // v4.32.142 (AUDIT P1 T2): cancel any prior armed reset (e.g. back-to-back
  // hangups) and store the handle so a new incoming OFFER during the 2500ms
  // window can cancel it before installing a fresh `currentCall`.
  if (endedResetTimer) {
    clearTimeout(endedResetTimer);
    endedResetTimer = null;
  }
  endedResetTimer = setTimeout(() => {
    endedResetTimer = null;
    currentCall = null;
    pendingOffer = null;
    emit();
  }, 2500);
  if (notifyPromise) await notifyPromise;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Call this once after the key pair is known so the service can register on the signaling server.
 *
 * v4.32.586. Своё имя служба звонков БОЛЬШЕ НЕ ПРИНИМАЕТ СНАРУЖИ, а выводит из
 * той же пары, которой подписывает регистрацию. Раньше имя приходило отдельным
 * доводом, и App.tsx передавал туда `did:key:z…` — форму для пуша и ссылок, а
 * не для сигнализации. Отсюда:
 *
 *  1. Сигнальный сервер проверяет подпись регистрации ключом, взятым ИЗ САМОГО
 *     `peerId` (`verifyEd25519(peerId, …)`), и предварительно требует, чтобы
 *     `peerId` был каноническим base64 ровно на 32 байта. `did:key:` не
 *     проходит уже по алфавиту — двоеточие. Регистрация отвергалась всегда,
 *     `ensureRegistered` возвращал null, и `initiateCall` выходил на
 *     `call_no_signaling`, показывая человеку «Не удалось начать звонок».
 *     То есть звонки через интернет не работали вообще, а не иногда.
 *
 *  2. Тот же DID сравнивался с `fromPeerId` входящих событий, который сервер
 *     ставит из регистрации собеседника, то есть base64. Ни одно входящее
 *     событие не могло совпасть.
 *
 *  3. `sendCallWake` звал `didFromPubB64(myPub)` — на DID это null, и push о
 *     звонке молча не уходил.
 *
 * Единственное правильное значение здесь — base64 открытого ключа этой пары:
 * любое другое сервер не сможет проверить, потому что проверяет он подпись
 * ИМЕНЕМ. Поэтому имя и выводится на месте, а не передаётся.
 */
export async function initCallService(pair: KeyPairBytes, profileId = 1): Promise<void> {
  if (!isEd25519PublicKey(pair?.publicKey)) {
    log.warn('call_init_bad_key', { len: pair?.publicKey?.length ?? -1 });
    return;
  }
  const myPub = publicKeyToB64(pair.publicKey);
  const epoch = ++serviceEpoch;
  myPubB64Global = myPub;
  mySigningPair = pair;
  callProfileId = Number.isSafeInteger(profileId) && profileId > 0 ? profileId : 1;
  await loadCallLog(callProfileId);
  if (serviceEpoch !== epoch || myPubB64Global !== myPub) return;
  stopRegisterRetry();
  await ensureRegistered(myPub, epoch);
  // v4.32.963: после ожидания эпоху надо спросить заново. Первая попытка
  // регистрации ходит в сеть и на мёртвом сигнальном сервере висит до срока
  // ожидания; за это время человек успевает сменить профиль, и запуск под
  // новым ключом проходит целиком — со своим сторожем. Возвращаясь, старый
  // запуск клал свой сторож поверх: новый оставался заведённым, но
  // безымянным, снять его было уже нечем.
  if (serviceEpoch !== epoch || myPubB64Global !== myPub) return;
  // Сторож заводится в любом случае — и когда первая попытка удалась. Он
  // снимается только вместе со службой: пока она жива, регистрация должна
  // быть жива тоже.
  //
  // v4.32.963: и снимает себя он именно СЕБЯ. Раньше в тике стоял общий
  // `stopRegisterRetry`, а тот снимает то, что записано в поле, — то есть
  // сторожа текущей эпохи. Забытый сторож прошлого ключа продолжал тикать и
  // на каждом тике убивал живого: после второй смены профиля регистрацию не
  // восстанавливал уже никто, телефон переставал принимать звонки до
  // перезапуска, а экран диагностики показывал «повтор не идёт» — и это было
  // единственной правдой во всей картине.
  const mine: ReturnType<typeof setInterval> = setInterval(() => {
    if (serviceEpoch !== epoch || myPubB64Global !== myPub) {
      clearInterval(mine);
      if (registerRetryTimer === mine) registerRetryTimer = null;
      return;
    }
    if (isSignalingLive()) return;
    void ensureRegistered(myPub, epoch).catch(() => { /* следующая попытка через интервал */ });
  }, REGISTER_RETRY_MS);
  registerRetryTimer = mine;
}

/**
 * Видит ли нас сигнальный сервер прямо сейчас.
 *
 * Свой признак `signalingRegistered` — это память о том, что регистрация
 * когда-то удалась; после обрыва он остаётся поднятым, потому что снимать его
 * некому. Живое состояние знает только транспорт.
 */
function isSignalingLive(): boolean {
  if (!signalingRegistered) return false;
  const sig = signaling;
  if (!sig) return false;
  return typeof sig.isRegistered === 'function' ? sig.isRegistered() : true;
}

/**
 * Состояние службы звонков для экрана диагностики (v4.32.587).
 *
 * До сих пор единственным свидетельством того, что телефон виден звонящим,
 * было отсутствие жалоб. `/health` сигнального сервера отвечает всем подряд и
 * про регистрацию конкретного телефона не говорит ничего.
 */
export function getCallServiceStatus(): {
  hasKey: boolean;
  registered: boolean;
  retrying: boolean;
  lastError: string | null;
} {
  return {
    hasKey: !!myPubB64Global && !!mySigningPair,
    // v4.32.615: экран диагностики отвечал по памяти о прошлом успехе и
    // показывал «зарегистрирован» телефону, которого сервер уже не видит, —
    // то есть ровно в том случае, ради которого экран и открывают.
    registered: isSignalingLive(),
    retrying: registerRetryTimer !== null,
    lastError: lastRegisterError,
  };
}

/**
 * v4.32.124 (AUDIT P1): tear down call service on logout / wallet wipe.
 * Clears myPubB64Global (so the next identity doesn't sign calls as the
 * previous one) and resets the signalling-registered flag so
 * ensureRegistered reconnects cleanly for the new user.
 */
export async function disposeCallService(): Promise<void> {
  serviceEpoch += 1;
  try {
    const call = currentCall;
    if (call && call.state !== 'idle' && call.state !== 'ended') {
      const cause: CallEndCause = call.state === 'incoming' ? 'declined' : 'unanswered';
      // Local teardown runs synchronously inside _hangup; the awaited promise
      // lets profile switching wait for signaling cleanup before installing the
      // next identity. v4.32.549: сигнал собеседнику шлёт сам `_hangup`.
      await _hangup(cause, 'service_disposed');
    } else {
      cleanupCallResources();
    }
  } catch { /* ignore */ }
  try { signaling?.disconnect?.(); } catch { /* ignore */ }
  stopRegisterRetry();
  myPubB64Global = null;
  mySigningPair = null;
  signaling = null;
  signalingRegistered = false;
  ensureRegisteredInFlight = null;
  pendingOffer = null;
  currentCall = null;
  callProfileId = null;
  // Номера чужих звонков привязаны к личности, под которой их принимали:
  // после смены профиля они уже ничего не сторожат.
  seenOfferCallIds.clear();
  if (outgoingTimeoutTimer) {
    clearTimeout(outgoingTimeoutTimer);
    outgoingTimeoutTimer = null;
  }
  if (incomingTimeoutTimer) {
    clearTimeout(incomingTimeoutTimer);
    incomingTimeoutTimer = null;
  }
  stopOfferRetry();
  emitMedia();
  if (endedResetTimer) {
    clearTimeout(endedResetTimer);
    endedResetTimer = null;
  }
  callLog = [];
  // v4.32.979: отметку о непрочитанном журнале тоже сбрасываем — следующий
  // `loadCallLog` поставит её заново, если столбец и правда не открывается.
  callLogUnreadableFor = null;
  emit();
  emitCallLog();
  log.info('call_service_disposed');
}

/**
 * Update the display name of an incoming call (once the caller's name is resolved).
 */
export function updateIncomingCallerName(peerPubB64: string, name: string): void {
  if (pendingOffer && pendingOffer.fromPubB64 === peerPubB64) {
    pendingOffer.fromName = name;
  }
  if (currentCall && currentCall.peerPubB64 === peerPubB64) {
    currentCall = { ...currentCall, peerName: name };
    emit();
  }
}

/**
 * Subscribe to call state changes. Returns unsubscribe function.
 */
export function subscribeCall(cb: CallListener): () => void {
  listeners.add(cb);
  cb(currentCall); // immediate snapshot
  return () => listeners.delete(cb);
}

/** Subscribe to local/remote media changes without exposing signaling state. */
export function subscribeCallMedia(cb: CallMediaListener): () => void {
  mediaListeners.add(cb);
  cb(getMediaSnapshot());
  return () => mediaListeners.delete(cb);
}

/** Return the current local and remote media snapshot. */
export function getCallMedia(): CallMediaState {
  return getMediaSnapshot();
}

/** Return the current media streams for RTCView or other call surfaces. */
export function getCallMediaStreams(): Pick<CallMediaState, 'localStream' | 'remoteStream'> {
  const media = getMediaSnapshot();
  return { localStream: media.localStream, remoteStream: media.remoteStream };
}

/** Whether the active call has a local video track that can be controlled. */
export function hasLocalVideoTrack(): boolean {
  return (localStream?.getVideoTracks?.().length ?? 0) > 0;
}

/**
 * Get current call info.
 */
export function getCurrentCall(): CallInfo | null {
  return currentCall;
}

/**
 * Разбудить телефон того, кому звонят (v4.32.573).
 *
 * Импорт отложенный: слой уведомлений тянет за собой Firebase и notifee, и
 * статическая связка звонков с ним замкнула бы модули друг на друга. Тот же
 * приём, что и у отправки сообщений (см. social/messaging).
 *
 * Ошибка здесь ничего не отменяет: push — это только будильник, а сам звонок
 * едет по сокету и повторяется, пока не доедет.
 */
async function sendCallWake(myPub: string, peerPubB64: string, callId: string): Promise<void> {
  try {
    const myDid = didFromPubB64(myPub);
    const peerDid = didFromPubB64(peerPubB64);
    if (!myDid || !peerDid) return;
    // require, а не import(): слой уведомлений тянет за собой firebase и
    // notifee, и держать его в статическом графе звонков незачем — но и
    // асинхронный import здесь лишний, будить надо в тот же миг.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { pushNotificationService } =
      require('../../notifications/pushNotifications') as typeof import('../../notifications/pushNotifications');
    await pushNotificationService.sendCallPush(peerDid, callId, myDid);
  } catch (e) {
    log.info('call_wake_push_failed', { err: e instanceof Error ? e.message : String(e) });
  }
}

/**
 * Чем кончилась попытка позвонить (v4.32.747).
 *
 * Метод отвечал `boolean`, и все пять мест, откуда звонят, писали на этот
 * `false` одно и то же: «Не удалось начать звонок». А отказов здесь девять, и
 * они требуют от человека разного. Микрофон запрещён — надо идти в настройки
 * телефона. Собеседник заблокирован — надо снять блокировку. Нет связи с
 * сигнальным сервером — надо проверить интернет и повторить. Уже идёт другой
 * звонок — надо сначала его закончить. Приложение ещё запускается — надо
 * подождать секунду. Ни одного из этих действий фраза «Не удалось» не
 * подсказывала, а половина из них ничем другим и не подсказывается: экрана,
 * где видно, что микрофон запрещён, в приложении нет.
 *
 * Два исхода нарочно без надписи. `'started'` — звонок пошёл. `'cancelled'` —
 * пока прогревался микрофон, человек сам нажал отбой (или пришло переключение
 * профиля); показывать ему ошибку на его же действие незачем.
 *
 * Строки, а не числа и не объект: их видно в журнале как есть, и добавление
 * нового отказа ломает сборку в том месте, где его забыли назвать словами
 * (`callStartText` разбирает союз целиком).
 */
export type CallStartResult =
  | 'started'
  | 'busy'
  | 'blocked'
  | 'no-identity'
  | 'no-webrtc'
  | 'no-signaling'
  | 'no-permission'
  | 'cancelled'
  | 'failed';

/**
 * Initiate an outgoing call to a peer.
 */
export async function initiateCall(peerPubB64: string, peerName: string, isVideo = false, media: CallMediaPreferences = MEDIA_OFF, signal?: AbortSignal): Promise<CallStartResult> {
  const selectedMedia = { ...media, audio: media.audio, video: isVideo && media.video };
  if (signal?.aborted) return 'cancelled';
  const myPub = myPubB64Global;
  const epoch = serviceEpoch;
  if (!myPub) { log.warn('call_no_my_pub'); return 'no-identity'; }
  // v4.32.318: заблокированному не пишут (sendMessage возвращает отказ) —
  // значит и не звонят. Иначе разговор с тем, кого сам же и заблокировал,
  // начинался бы с половины, которую он не услышит: его ответ не дойдёт.
  await rateLimiter.whenReady();
  if (signal?.aborted || serviceEpoch !== epoch || myPubB64Global !== myPub) return 'cancelled';
  if (rateLimiter.isBlocked(peerPubB64)) {
    log.info('call_out_blocked', { to: peerPubB64.slice(0, 8) });
    return 'blocked';
  }
  if (callInProgress()) {
    log.warn('call_already_active');
    return 'busy';
  }

  const wrtc = loadWebRtc();
  if (!wrtc) {
    log.warn('call_webrtc_unavailable');
    return 'no-webrtc';
  }

  const sig = await ensureRegistered(myPub);
  if (signal?.aborted || serviceEpoch !== epoch || myPubB64Global !== myPub) return 'cancelled';
  if (!sig) { log.warn('call_no_signaling'); return 'no-signaling'; }

  // v4.32.124 (AUDIT P0 #4): verify RECORD_AUDIO / CAMERA BEFORE state flips.
  // Denial used to crash inside getUserMedia; now we fail fast with no
  // half-initialised `outgoing` state leaking to the UI.
  const permsOk = await ensureCallPermissions(selectedMedia);
  if (signal?.aborted || serviceEpoch !== epoch || myPubB64Global !== myPub) return 'cancelled';
  if (!permsOk) {
    log.warn('call_permissions_denied', { isVideo });
    return 'no-permission';
  }

  // v4.32.740: занятость спрашивается ещё раз — теперь перед самой записью.
  // Первая проверка стоит до трёх ожиданий: `rateLimiter.whenReady`,
  // `ensureRegistered` (ходит в сеть) и `ensureCallPermissions` (может показать
  // системное окно разрешений и висеть, пока человек не ответит). Входящий
  // звонок, доехавший в это окно, успевал установиться целиком: `onOffer`
  // записывал `incoming`, гасил баннер из шторки и сжигал номер звонка в списке
  // виденных предложений. Здешняя запись `outgoing` затирала его молча —
  // `recordCallEnd` при этом не звали, так что в списке звонков не появлялось
  // даже «Пропущен», а повторы предложения от звонящего отбрасывались как уже
  // виденные. Звонок исчезал для обеих сторон и не оставлял следа.
  if (callInProgress()) {
    log.warn('call_already_active_late', { incoming: currentCall?.direction === 'incoming' });
    return 'busy';
  }

  // v4.32.142 (AUDIT P1 T2): if a user initiates a new call during the
  // post-hangup 'ended' window, cancel the pending reset timer so it doesn't
  // fire later and null out the freshly-installed `currentCall`.
  // v4.32.740: отмена переехала сюда, вплотную к записи. Раньше таймер гасили
  // до ожиданий — и отказ в разрешениях оставлял состояние `ended` навсегда:
  // отменённый сброс уже не приходил, а ставить `null` было некому.
  if (endedResetTimer) {
    clearTimeout(endedResetTimer);
    endedResetTimer = null;
  }

  // v4.32.573: номер звонка. Он ничего не значит и ни с чем не связан — он
  // нужен, чтобы push о звонке не склеился с прошлым баннером и чтобы
  // разбудившийся телефон погасил баннер, когда предложение доедет.
  // v4.32.633: рождается вместе с состоянием «исходящий», а не через
  // несколько секунд после него. Раньше `activeCallId` присваивался только
  // перед отправкой предложения — после прогрева камеры, запроса ICE-серверов
  // по сети и подписи конверта. Всё это время ожидаемый номер в
  // `openCallEnvelope` не подставлялся вовсе (`activeCallId ? … : {}`), а
  // значит и не сверялся, и сигнальный сервер мог переиграть в это окно
  // подписанный «Отклонён» от прошлого звонка тому же собеседнику. Человек
  // видел отказ, которого не было: телефон собеседника даже не звонил.
  const callId = newCallId(randomBytes(16));
  const generation = callGeneration + 1;
  callGeneration = generation;
  activeCallId = callId;
  currentCall = {
    state: 'outgoing',
    peerPubB64,
    peerName,
    isVideo,
    connectedAt: null,
    direction: 'outgoing',
    startedAt: Date.now(),
  };
  selectedVideoDeviceId = selectedMedia.videoDeviceId;
  selectedVideoFacingMode = selectedMedia.videoFacingMode;
  clearRemoteStream();
  emit();
  const abort = (): void => {
    if (callGeneration === generation && activeCallId === callId) void _hangup('unanswered', 'call_start_cancelled');
  };
  signal?.addEventListener('abort', abort, {once: true});

  try {
    if (signal?.aborted) { abort(); return 'cancelled'; }
    if (callGeneration !== generation || currentCall?.state !== 'outgoing') return 'cancelled';
    // Get local media
    const freshStream = selectedMedia.audio || selectedMedia.video
      ? await wrtc.mediaDevices.getUserMedia(mediaConstraints(selectedMedia)) as CallMediaStream : null;
    // v4.32.177: stale-check. Если между getUserMedia и этой точкой юзер hangup'нул
    // (currentCall сброшен в _hangup), микрофон/камера должны остаться выключены.
    // Раньше мы всё равно присваивали localStream и треки продолжали стримить.
    if (callGeneration !== generation || !currentCall || currentCall.state !== 'outgoing') {
      disposeOwnedStream(freshStream);
      log.info('call_initiate_stale_abort');
      return 'cancelled';
    }
    localStream = freshStream as CallMediaStream;
    rememberSelectedCamera(tracksOf(localStream, 'video')[0]);
    emitMedia();
    const createdPc = await _createPc(myPub, peerPubB64);
    if (callGeneration !== generation || !currentCall || currentCall.state !== 'outgoing') {
      try { createdPc?.close(); } catch { /* ignore */ }
      return 'cancelled';
    }
    pc = createdPc;
    if (!pc) throw new Error('no_pc');

    const senders = await configureMediaSenders(pc, isVideo);
    if (callGeneration !== generation || pc !== createdPc || currentCall?.state !== 'outgoing') return 'cancelled';
    Object.assign(mediaSenders, senders);
    void refreshCallCameraAvailability();

    // Create offer
    const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: isVideo });
    if (callGeneration !== generation || pc !== createdPc || currentCall?.state !== 'outgoing') return 'cancelled';
    await pc.setLocalDescription(offer);
    if (callGeneration !== generation || pc !== createdPc || currentCall?.state !== 'outgoing') return 'cancelled';

    // The signaling server authorizes offers against the sender's registered
    // room. Each peer is registered in its own room, so using the target's
    // room here makes the server reject every offer with room_mismatch.
    if (!mySigningPair) { log.warn('call_no_signing_key'); return 'no-identity'; }
    // v4.32.585: предложение уходит подписанным — отпечаток DTLS внутри SDP
    // тем самым привязан к ключу личности звонящего.
    const offerBody = await sealCallEnvelope(mySigningPair, myPub, {
      kind: 'offer', to: peerPubB64, callId, sdp: offer.sdp ?? '', isVideo,
    });
    if (callGeneration !== generation || pc !== createdPc || currentCall?.state !== 'outgoing') return 'cancelled';
    sig.sendOffer(myPub, peerPubB64, offerBody);
    outgoingOffer = { myPub, peerPubB64, body: offerBody };
    // Разбудить телефон, которого может не быть в сети. Уходят только номер
    // звонка и DID звонящего: sdp несёт адреса устройства и в push не едет.
    void sendCallWake(myPub, peerPubB64, callId);

    // Auto-timeout after 45s. v4.32.177: держим handle и очищаем при hangup
    // чтобы не срабатывал на новый звонок, запущенный в течение окна.
    if (outgoingTimeoutTimer) { clearTimeout(outgoingTimeoutTimer); outgoingTimeoutTimer = null; }
    outgoingTimeoutTimer = setTimeout(() => {
      outgoingTimeoutTimer = null;
      if (currentCall?.state === 'outgoing') {
        void _hangup('unanswered', 'Нет ответа');
      }
    }, ringingTimeoutMs('outgoing') ?? OUTGOING_RINGING_TIMEOUT_MS);

    return 'started';
  } catch (e) {
    log.warn('call_initiate_failed', { err: e instanceof Error ? e.message : String(e) });
    if (callGeneration === generation && currentCall?.state === 'outgoing') void _hangup('unanswered', 'initiate_failed');
    return 'failed';
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

/**
 * Accept an incoming call.
 */
export async function acceptCall(media: CallMediaPreferences = MEDIA_OFF, signal?: AbortSignal): Promise<boolean> {
  const myPub = myPubB64Global;
  if (!myPub || !pendingOffer || !currentCall || currentCall.state !== 'incoming') return false;
  const { fromPubB64, fromName, sdp: offerSdp, isVideo, callId: acceptedCallId } = pendingOffer;
  const generation = callGeneration;
  const selectedMedia = { ...media, audio: media.audio, video: isVideo && media.video };
  if (signal?.aborted) return false;
  if (acceptingCallId === acceptedCallId) return false;
  acceptingCallId = acceptedCallId;
  const abort = (): void => {
    if (callGeneration === generation && activeCallId === acceptedCallId) void _hangup('unanswered', 'call_accept_cancelled');
  };
  signal?.addEventListener('abort', abort, {once: true});
  try {
    // v4.32.142 (AUDIT P1 T2): defensive cancel — onOffer already clears the
    // reset timer when transitioning from 'ended'→'incoming', but if acceptCall
    // is reached via any other path (stale UI, race) ensure no stale reset
    // lingers to null `currentCall` mid-handshake.
    if (endedResetTimer) {
      clearTimeout(endedResetTimer);
      endedResetTimer = null;
    }
    // Трубку взяли — срок ожидания больше не нужен.
    if (incomingTimeoutTimer) { clearTimeout(incomingTimeoutTimer); incomingTimeoutTimer = null; }

    const wrtc = loadWebRtc();
    if (!wrtc) {
      void declineCall();
      return false;
    }

    const sig = await getSignaling();
    if (callGeneration !== generation || currentCall?.state !== 'incoming' || pendingOffer?.callId !== acceptedCallId) return false;
    if (!sig) {
      void declineCall();
      return false;
    }

    // v4.32.124 (AUDIT P0 #4): permission gate BEFORE any media device call.
    // On denial decline cleanly — caller's retry/decline UX still works.
    const permsOk = await ensureCallPermissions(selectedMedia);
    if (signal?.aborted || callGeneration !== generation || currentCall?.state !== 'incoming') return false;
    if (!permsOk) {
      log.warn('call_accept_permissions_denied', { isVideo });
      if (callGeneration === generation && currentCall?.state === 'incoming') void declineCall();
      return false;
    }

    selectedVideoDeviceId = selectedMedia.videoDeviceId;
    selectedVideoFacingMode = selectedMedia.videoFacingMode;
    const freshStream = selectedMedia.audio || selectedMedia.video
      ? await wrtc.mediaDevices.getUserMedia(mediaConstraints(selectedMedia)) as CallMediaStream : null;
    // v4.32.128 (AUDIT): re-check call state after async getUserMedia —
    // permission dialog can take seconds, during which a second incoming
    // OFFER (different peer) or a remote hangup can overwrite `pendingOffer`
    // and `currentCall`. Without this guard, setRemoteDescription below would
    // answer the *wrong* peer using the ORIGINAL captured SDP, and the later
    // `currentCall = { state: 'connected', peerPubB64: fromPubB64 }` would
    // silently drop the newer incoming call from UI.
    if (
      callGeneration !== generation ||
      !pendingOffer ||
      pendingOffer.fromPubB64 !== fromPubB64 ||
      !currentCall ||
      currentCall.state !== 'incoming' ||
      currentCall.peerPubB64 !== fromPubB64
    ) {
      log.warn('call_accept_stale_after_perms', {
        hadPending: !!pendingOffer,
        curState: currentCall?.state,
      });
      disposeOwnedStream(freshStream);
      return false;
    }
    localStream = freshStream;
    rememberSelectedCamera(tracksOf(localStream, 'video')[0]);
    emitMedia();
    const createdPc = await _createPc(myPub, fromPubB64);
    if (
      callGeneration !== generation ||
      !pendingOffer ||
      !currentCall ||
      currentCall.state !== 'incoming' ||
      currentCall.peerPubB64 !== fromPubB64
    ) {
      try { createdPc?.close(); } catch { /* ignore */ }
      return false;
    }
    pc = createdPc;
    if (!pc) throw new Error('no_pc');

    await pc.setRemoteDescription(new wrtc.RTCSessionDescription({ type: 'offer', sdp: offerSdp }));
    if (callGeneration !== generation || pc !== createdPc || currentCall?.state !== 'incoming') return false;
    const senders = await configureMediaSenders(pc, isVideo);
    if (callGeneration !== generation || pc !== createdPc || currentCall?.state !== 'incoming') return false;
    Object.assign(mediaSenders, senders);
    void refreshCallCameraAvailability();
    await flushPendingIce(pc);
    if (callGeneration !== generation || pc !== createdPc || currentCall?.state !== 'incoming') return false;
    const answer = await pc.createAnswer();
    if (callGeneration !== generation || pc !== createdPc || currentCall?.state !== 'incoming') return false;
    await pc.setLocalDescription(answer);
    if (callGeneration !== generation || pc !== createdPc || currentCall?.state !== 'incoming') return false;

    if (!mySigningPair) throw new Error('call_no_signing_key');
    // v4.32.623: запечатывание конверта — тоже await, и проверки после него не
    // было. За эти миллисекунды человек успевал нажать «сбросить»: ответ уходил
    // уже отменённому звонку, а строка ниже воскрешала звонок из currentCall,
    // ставшего к тому моменту null — `{...null}` даёт объект без собеседника и
    // без направления, то есть «разговор» на экране с пустым именем и без
    // возможности его завершить.
    const sealedAnswer = await sealCallEnvelope(mySigningPair, myPub, {
      kind: 'answer', to: fromPubB64, callId: acceptedCallId,
      sdp: associateLocalCallSdp(answer.sdp ?? '', mediaAssociationStream?.id),
    });
    if (callGeneration !== generation || pc !== createdPc || currentCall?.state !== 'incoming') return false;
    sig.sendAnswer(fromPubB64, sealedAnswer);

    // Направление и время начала переносятся из строки входящего звонка
    // (проверка выше гарантирует, что это она же), а не проставляются заново.
    // v4.32.745: `connectedAt` — время найденного пути, а не поднятой трубки;
    // у принимающего ICE к этой строке нередко уже успел соединиться, поэтому
    // читаем отметку, а не ставим свою.
    currentCall = { ...currentCall, state: 'connected', peerName: fromName, isVideo, connectedAt: iceConnectedAt };
    armMediaSetupDeadline(createdPc, generation, acceptedCallId);
    pendingOffer = null;
    emit();
    return true;
  } catch (e) {
    log.warn('call_accept_failed', { err: e instanceof Error ? e.message : String(e) });
    if (callGeneration === generation && currentCall?.state === 'incoming') void declineCall();
    return false;
  } finally {
    if (acceptingCallId === acceptedCallId) acceptingCallId = null;
    signal?.removeEventListener('abort', abort);
  }
}

/**
 * Decline or hang up the current call.
 */
export async function hangupCall(): Promise<void> {
  // Кнопку нажали на звонящем входящем — это отказ. На своём исходящем то же
  // нажатие значит «передумал звонить», и отказом собеседника это не было.
  const cause: CallEndCause = currentCall?.state === 'incoming' ? 'declined' : 'unanswered';
  // v4.32.549: сигнал собеседнику ушёл отсюда в `_hangup` — там он достаётся
  // и всем внутренним завершениям, которые прежде обрывали звонок молча.
  await _hangup(cause);
}

/**
 * Decline an incoming call without connecting.
 */
export async function declineCall(): Promise<void> {
  await hangupCall();
}

/**
 * Toggle mute on local audio tracks. Returns the NEW muted state.
 *
 * v4.32.126 (AUDIT P2): fix inverted return value. Prev impl named the
 * local `newMuted = track.enabled` (which actually captured the PREVIOUS
 * enabled state, not the new muted state), then returned `!newMuted` —
 * so when we muted the mic the caller got `false` and CallOverlay's
 * mute button icon desynced from reality. Rewritten with unambiguous
 * vars: `wasEnabled` (before flip) → `willBeMuted = wasEnabled`.
 */
export function toggleMute(): boolean {
  if (!localStream) return false;
  // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
  const audioTracks = (localStream as { getAudioTracks(): Array<{ enabled: boolean }> }).getAudioTracks();
  if (audioTracks.length === 0) return false;
  const wasEnabled = audioTracks[0].enabled; // true = mic was on (unmuted)
  const willBeMuted = wasEnabled;            // we're about to flip → muted iff was on
  audioTracks.forEach((t) => { t.enabled = !willBeMuted; });
  emitMedia();
  return willBeMuted;
}

/** Toggle the front-facing local camera track. Returns the NEW enabled state. */
export function toggleCamera(): boolean {
  if (!localStream) return false;
  const videoTracks = localStream.getVideoTracks?.() ?? [];
  if (videoTracks.length === 0) return false;
  const frontTrack = videoTracks.find((track) => track.facing === 'front') ?? videoTracks[0];
  const willBeEnabled = !frontTrack.enabled;
  frontTrack.enabled = willBeEnabled;
  emitMedia();
  return willBeEnabled;
}

/** @deprecated Use toggleCamera(). */
export function toggleVideo(): boolean {
  return toggleCamera();
}

/** Switch only when enumeration proves an alternate camera exists. */
export async function switchCamera(): Promise<boolean> {
  const generation = callGeneration;
  const connection = pc;
  const request = ++mediaRequests.video;
  const current = (): boolean => callGeneration === generation && pc === connection && !!connection &&
    mediaRequests.video === request && mediaEnabled(localStream, 'video');
  const operation = mediaOperations.video.catch(() => undefined).then(async () => {
    if (!current() || !await refreshCallCameraAvailability() || !current()) return false;
    const track = tracksOf(localStream, 'video')[0];
    const settings = track?.getSettings?.();
    const target = nextCallCamera(cameraDevices, settings?.deviceId, nativeCameraDirections(Platform.OS) ? settings?.facingMode : undefined);
    if (!track || !target) return false;
    let acquired: CallMediaStream | null = null;
    try {
      if (Platform.OS !== 'web' && track.applyConstraints) {
        await track.applyConstraints(cameraSwitchConstraints(target, nativeCameraDirections(Platform.OS), settings));
        if (!current()) return false;
        rememberSelectedCamera(track, target.deviceId);
        emitMedia();
        return true;
      }
      const sender = mediaSenders.video;
      const wrtc = loadWebRtc();
      if (!sender || !wrtc) return false;
      acquired = await wrtc.mediaDevices.getUserMedia({ audio: false, video: Platform.OS !== 'web'
        ? cameraSwitchConstraints(target, nativeCameraDirections(Platform.OS), settings) : {deviceId: {exact: target.deviceId}} }) as CallMediaStream;
      const replacement = tracksOf(acquired, 'video')[0];
      if (!replacement || !current()) { disposeOwnedStream(acquired); return false; }
      replacement.enabled = false;
      await sender.replaceTrack(replacement);
      if (!current() || sender.track !== replacement) { disposeOwnedStream(acquired); return false; }
      replacement.enabled = true;
      rememberSelectedCamera(replacement, target.deviceId);
      installLocalTrack('video', replacement, acquired);
      await refreshCallCameraAvailability();
      return current();
    } catch (e) {
      disposeOwnedStream(acquired);
      log.warn('call_camera_switch_failed', {err: e instanceof Error ? e.message : String(e)});
      return false;
    }
  });
  mediaOperations.video = operation;
  return operation;
}

log.info('call_service_loaded');
