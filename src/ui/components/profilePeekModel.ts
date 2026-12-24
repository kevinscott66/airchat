/**
 * Что показывает карточка профиля (v4.32.363).
 *
 * Вынесено из UserProfilePeek: сама карточка — @stable, а решения в ней
 * («как зовут», «в контактах ли», «под каким именем добавлять») до сих пор
 * жили внутри JSX и не проверялись ничем. Тут нет React и нет платформенных
 * модулей — только правила.
 */

import type { ProfileLink } from '../../core/identity/profileLinks';
import { publicKeyToDidKey, parseDidKey } from '../../core/identity/did';
import { publicKeyFromB64, publicKeyToB64 } from '../../core/crypto/pubKeyFormat';
import { nameInitials } from '../../core/social/contactLabel';
import { shortIdentity } from '../identity/shortId';

export type PeekPeer = { pubB64: string; did: string };

/**
 * Нормализует pubB64 / did в пару {pubB64, did}. Возвращает null, если ни одна
 * форма не пригодна. Ни одна ветка не бросает: Buffer.from на негодной base64
 * молча выбрасывает лишние символы, а parseDidKey отдаёт null, — поэтому годность
 * решает проверка длины и алфавита, а не отсутствие исключения.
 */
export function resolvePeer(
  pubB64?: string | null,
  did?: string | null
): PeekPeer | null {
  // v4.32.427: try/catch отсюда убраны — ни одна из двух веток бросить не
  // может. Buffer.from на негодной base64 не бросает, parseDidKey отдаёт null.
  // Оба catch были мёртвыми, а комментарий над ними обещал защиту от
  // исключений, которых не бывает.
  if (pubB64) {
    const raw = publicKeyFromB64(pubB64);
    if (raw) return { pubB64, did: publicKeyToDidKey(raw) };
  }
  if (did) {
    // Длина после parseDidKey не проверяется: парсер отдаёт ровно 32 байта.
    const raw = parseDidKey(did);
    if (raw) return { pubB64: publicKeyToB64(raw), did };
  }
  return null;
}

/** did:key:z6Mk…xYz → z6Mk…xYz, середина вырезана. */
export function shortDid(did: string, keep = 8): string {
  return shortIdentity(did, keep);
}

export type PeekContact = {
  displayName: string;
  /** Контакт заведён автоматически при переписке, а не добавлен человеком. */
  implicit?: boolean;
  /** Как он назвал себя сам — из его же конверта профиля. */
  peerName?: string;
  /** Канонический username, присланный аккаунтом. Без «@». */
  username?: string;
  /** «О себе» из того же конверта. */
  bio?: string;
  /** v4.32.616: местоимения и статус из того же конверта. */
  pronouns?: string;
  peerStatus?: string;
  /** Официальная галочка. Проверена при приёме конверта, здесь — только ответ. */
  verified?: boolean;
  verifiedUntil?: number;
  /** v4.32.575: привязанные учётные записи — как приехали в конверте. */
  links?: ProfileLink[] | null;
};

/**
 * Своя карточка (v4.32.567).
 *
 * Берётся не из адресной книги: себя в контактах нет, и не должно быть. До
 * этой версии карточка своего профиля этого не знала — искала себя среди
 * контактов, не находила и показывала «Без имени (Вы)» человеку, у которого
 * имя и фотография заданы на соседнем экране.
 */
export type PeekOwn = {
  name?: string | null;
  username?: string | null;
  bio?: string | null;
  /** v4.32.616: свои местоимения и статус — из своих же полей профиля. */
  pronouns?: string | null;
  status?: string | null;
  verified?: boolean;
  verifiedUntil?: number;
  /** v4.32.575: свои привязки — из своих же полей профиля. */
  links?: ProfileLink[] | null;
};

export type PeekIdentity = {
  /** Заголовок карточки. */
  title: string;
  /** Имя, под которым пойдёт «Добавить в контакты» и открытие чата. */
  contactName: string;
  /** Имя настоящее (наше или его собственное), а не заглушка из DID. */
  named: boolean;
  /** Буквы на аватаре. */
  initials: string;
  /** Добавлен в адресную книгу руками. Implicit-строка этим не считается. */
  inContacts: boolean;
  /** Подпись под именем. */
  hint: string;
  /** Юзернейм без «@». `null` — не задан. */
  username: string | null;
  /** «О себе». `null` — пусто. */
  bio: string | null;
  /**
   * v4.32.616: местоимения и статус. `null` — не заданы.
   *
   * Ровно те же поля, что в редакторе своего профиля: до этой версии карточка
   * показывала три поля из шести, и человек, заполнивший профиль целиком,
   * видел у себя одно, а у собеседника — другое.
   */
  pronouns: string | null;
  status: string | null;
  /** Показывать ли официальную галочку. */
  verified: boolean;
  verifiedUntil?: number;
  /**
   * Привязанные учётные записи. Пустой массив — показывать нечего.
   *
   * Признака «подтверждено» здесь нет намеренно: у собеседника он берётся не
   * из конверта, а из своей же проверки адреса публикации (peerLinkVerify).
   * Иначе галочку рисовало бы чужое слово.
   */
  links: ProfileLink[];
};

/**
 * Кто перед нами и что об этом написать.
 *
 * Два правила, из-за которых это вообще отдельная функция:
 *
 * 1. Implicit-контакт — не контакт. Строка создаётся сама при первой переписке
 *    с незнакомцем (ensureImplicitContact) и в «Контактах» не показывается.
 *    Карточка же считала контактом любую найденную строку: писала «В ваших
 *    контактах» про незнакомца и прятала «Добавить в контакты» — то есть
 *    единственный способ добавить написавшего вам человека был недоступен
 *    ровно там, где он нужен.
 *
 * 2. Безымянному нельзя давать имя «Контакт». Ни одно место вызова не передаёт
 *    fallbackName, а у implicit-строки displayName пустой, — и заголовком
 *    служило слово «Контакт». Оно же уходило в addContact: двое добавленных
 *    незнакомцев становились двумя одинаковыми «Контактами» в списке чатов.
 *    Заглушка из DID хотя бы различает людей и явно выглядит как ID.
 */
export function peekIdentity(input: {
  contact: PeekContact | null;
  fallbackName?: string | null;
  /**
   * Адресная книга не прочиталась (v4.32.1052).
   *
   * `contact === null` до этой версии означало ровно одно — «такого в книге
   * нет», и подсказка говорила «Не в контактах». На непрочитанной книге это
   * неправда о собственной записной книжке человека, а рядом с ней ещё и имя
   * подменено: местная подпись хранится в той же строке, и вместо неё в
   * карточку попадает то, которым собеседник назвался сам.
   */
  bookUnknown?: boolean;
  did: string;
  isSelf: boolean;
  /** Своя карточка. Учитывается только при isSelf — чужую она не заменяет. */
  own?: PeekOwn | null;
  /**
   * v4.32.616: юзернейм, по которому сюда пришли, — из реестра имён.
   *
   * Нужен ровно для незнакомца: у него нет строки в адресной книге, значит
   * и юзернейма взять неоткуда, а пришли к нему именно по нему. Показывается
   * последним: свой и присланный владельцем — точнее того, что мы набрали.
   *
   * Именем он НЕ становится ни при каких условиях. Так и было до этой версии:
   * `@margarita` открывался как человек по имени «margarita», хотя имя себе
   * он задавал другое.
   */
  usernameHint?: string | null;
}): PeekIdentity {
  const { contact, fallbackName, did, isSelf } = input;
  const own = isSelf ? input.own ?? null : null;
  // Порядок именно такой: своё имя — своё, местная подпись важнее того, как
  // человек назвал себя сам, а подсказка с экрана идёт последней.
  const name = (own?.name || '').trim()
    || (contact?.displayName || '').trim()
    || (contact?.peerName || '').trim()
    || (fallbackName || '').trim();
  const named = name.length > 0;
  const inContacts = !!contact && contact.implicit !== true;
  const hint = isSelf
    ? 'Это ваш профиль'
    : inContacts
      ? 'В ваших контактах'
      : contact
        ? 'Не в контактах — вы переписывались'
        : input.bookUnknown
          // v4.32.1052: не «не в контактах», а «не знаем». Разница видна тут же
          // ниже: имя в шапке может быть не тем, которое дали ему вы.
          ? 'Список контактов не прочитался'
          : 'Не в контактах';
  return {
    // В шапке — «Без имени»: DID и так показан строкой ниже, дважды один и тот
    // же набор знаков читается как ошибка. А вот в адресную книгу такой человек
    // уходит именно с DID-заглушкой — там ему жить рядом с другими.
    title: named ? name : 'Без имени',
    contactName: named ? name : shortDid(did, 6),
    named,
    // У did:key все ключи Ed25519 начинаются одинаково, так что инициал из
    // заглушки был бы «Z» у каждого встречного.
    initials: named ? nameInitials(name) : '?',
    inContacts,
    hint,
    username: (own?.username || contact?.username || input.usernameHint || '')
      .trim().replace(/^@/, '') || null,
    bio: (own?.bio || contact?.bio || '').trim() || null,
    pronouns: (own?.pronouns || contact?.pronouns || '').trim() || null,
    status: (own?.status || contact?.peerStatus || '').trim() || null,
    verified: isSelf ? !!own?.verified : contact?.verified === true,
    verifiedUntil: isSelf ? own?.verifiedUntil : contact?.verifiedUntil,
    links: (isSelf ? own?.links : contact?.links) ?? [],
  };
}
