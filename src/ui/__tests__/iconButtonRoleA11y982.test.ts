/**
 * Значок со словом рядом — тоже кнопка, и озвучка обязана это слышать
 * (v4.32.982).
 *
 * Дефект. Правило v4.32.950 закрыло нажимаемые, внутри которых нет ничего,
 * кроме надписи. Следующий по частоте вид — значок и одна надпись рядом:
 * «Удалить» с корзиной, «Переслать» со стрелкой, «Открыть» с кружком
 * ожидания. Восемьдесят таких мест роли не имели вовсе, и озвучка читала их
 * обычным текстом: слово произносилось, «кнопка» после него — нет, в обход по
 * элементам управления место не попадало.
 *
 * Цена. Видно на одном диалоге. В настройках («Открыть зашифрованную копию»,
 * «Включить вход по лицу», «Привязать Apple ID») соседняя «Отмена» роль в
 * v4.32.950 получила — внутри у неё только надпись. А «Открыть», «Включить»,
 * «Продолжить» не получили: рядом с надписью стоит кружок ожидания. Итог —
 * диалог, в котором на ощупь находится только отказ. Подтвердить нечем.
 *
 * Правка. Роль на каждое из этих мест. Не всем «кнопка»: галочки опроса
 * («Режим викторины», «Скрыть имена голосовавших», «Несколько вариантов») —
 * это `checkbox` с `checked`, полосы вкладок в «Медиа и файлах» и во вложениях
 * — `tab` с `selected`, а две ссылки в профиле на 𝕏 и GitHub — `link`, потому
 * что они уводят из приложения. Переключатели, у которых нажатие не делает
 * дела, а меняет выбор («Канал»/«Группа», режим опроса, метка места, сердце
 * под комментарием), остались кнопками, но получили `selected`.
 *
 * Границы. Правило по-прежнему узкое: ровно одна надпись и ровно один спутник,
 * и спутник этот — значок известного семейства либо кружок ожидания. Место, где
 * внутри две надписи или своя разметка, под правило не попадает: там с равным
 * правом строка списка, и «кнопка» соврала бы не реже, чем молчание. Обёртка
 * `AppPressable` роли по умолчанию так и не выдаёт (см. её собственную запись)
 * — именно поэтому пропуск здесь означает тишину, а не значение по умолчанию.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';

const UI = join(__dirname, '..');

function collect(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === '__tests__' || name === 'node_modules') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...collect(full));
    else if (name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

/** Открывающий тег целиком: `{}` и кавычки внутри не обрывают его. */
function openingTag(source: string, from: number): string {
  let depth = 0;
  let quote = '';
  for (let i = from; i < source.length; i += 1) {
    const c = source[i];
    if (quote) {
      if (c === '\\') { i += 1; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
    else if (c === '>' && depth === 0) return source.slice(from, i + 1);
  }
  return source.slice(from);
}

const PRESSABLE = /<(AppPressable|Pressable|TouchableOpacity)\b/g;
/** Семейства значков, которые в доме и используются. */
const ICON = /^(Ionicons|MaterialIcons|MaterialCommunityIcons|Feather|FontAwesome\d*|AntDesign|Entypo|Octicons)$/;

/** Спутник надписи: значок или кружок ожидания. */
function isCompanion(name: string): boolean {
  return name === 'ActivityIndicator' || ICON.test(name);
}

type Site = { file: string; line: number; label: string; tag: string };

/** Нажимаемые, внутри которых ровно одна надпись и ровно один её спутник. */
function scanIconButtons(): Site[] {
  const out: Site[] = [];
  for (const full of collect(UI)) {
    const src = readFileSync(full, 'utf8');
    const file = relative(UI, full);
    PRESSABLE.lastIndex = 0;
    for (let m = PRESSABLE.exec(src); m !== null; m = PRESSABLE.exec(src)) {
      const tag = openingTag(src, m.index);
      if (tag.endsWith('/>')) continue;
      const bodyStart = m.index + tag.length;
      const bodyEnd = src.indexOf(`</${m[1]}>`, bodyStart);
      if (bodyEnd === -1) continue;
      const body = src.slice(bodyStart, bodyEnd);
      const elements = [...body.matchAll(/<([A-Z][\w.]*)/g)].map((e) => e[1]);
      if (elements.length !== 2) continue;
      if (elements.filter((e) => e === 'Text').length !== 1) continue;
      if (!elements.some(isCompanion)) continue;
      const textAt = body.indexOf('<Text');
      const textTag = openingTag(body, textAt);
      const inner = body.slice(textAt + textTag.length, body.lastIndexOf('</Text>')).trim();
      out.push({
        file,
        line: src.slice(0, m.index).split('\n').length,
        label: inner.replace(/\s+/g, ' ').slice(0, 60),
        tag,
      });
    }
  }
  return out;
}

const sites = scanIconButtons();
/** Место в настройках по надписи: номера строк там уезжают от любой правки. */
const settingsSites = (label: string): Site[] =>
  sites.filter((s) => s.file === join('screens', 'SettingsScreen.tsx') && s.label === label);

/**
 * Место по обработчику нажатия, а не по номеру строки (v4.32.1034).
 *
 * Номера строк здесь съезжали от любой правки выше по файлу, и закрепка
 * падала там, где роль была на месте, — ровно то, за что их уже выгнали из
 * проверки ссылок в профиле (v4.32.993). Обработчик у каждого из этих мест
 * свой и переживает перестановку строк; `toHaveLength(1)` сторожит от того,
 * чтобы якорь однажды стал совпадать с двумя местами сразу и проверка
 * молча ослабла.
 */
const byPress = (parts: string[], press: string): Site[] => {
  const file = join(...parts);
  return sites.filter((s) => s.file === file && s.tag.includes(press));
};

/**
 * Галочка по тому, что она переключает (v4.32.1021).
 *
 * По номерам строк она и находилась — и номера уехали в третий раз, теперь от
 * правки в другом месте FeedScreen. Довод тот же, что у соседей в v4.32.1016:
 * у проверки с номером строки дела нет, а держаться она должна за место.
 * Признак места здесь — сам обработчик: галочка ровно затем и стоит, чтобы
 * перевернуть свой признак, и второй такой в файле нет.
 */
const toggleSite = (file: string[], flag: string): Site[] => {
  const setter = `set${flag[0].toUpperCase()}${flag.slice(1)}((v) => !v)`;
  return sites.filter((s) => s.file === join(...file) && s.tag.includes(setter));
};

describe('ПРОВЕРКА НЕ ПУСТАЯ: обход находит значок с надписью', () => {
  it('таких мест в доме не меньше девяноста', () => {
    expect(sites.length).toBeGreaterThanOrEqual(90);
  });

  it('разбор тега не обрывается на «>» внутри выражения и кавычек', () => {
    expect(openingTag('<A n={x > 1 ? 2 : 3} b="c>d">тело', 0)).toBe('<A n={x > 1 ? 2 : 3} b="c>d">');
  });

  it('спутником считается значок или кружок ожидания, но не что угодно', () => {
    expect(isCompanion('Ionicons')).toBe(true);
    expect(isCompanion('ActivityIndicator')).toBe(true);
    expect(isCompanion('FontAwesome5')).toBe(true);
    expect(isCompanion('View')).toBe(false);
    expect(isCompanion('Text')).toBe(false);
  });

  it('часть таких мест роль имела и до правки — обход не «всё подряд»', () => {
    // Если бы обход собирал только безролевые, пустой список ниже ничего бы
    // не доказывал: он был бы пуст и на неправленом дереве.
    const withRole = sites.filter((s) => /accessibilityRole=/.test(s.tag));
    expect(withRole.length).toBeGreaterThanOrEqual(10);
  });

  it('роль берётся из короткого списка, а не придумывается на месте', () => {
    const allowed = new Set(['button', 'link', 'checkbox', 'tab', 'radio', 'text', 'switch']);
    const odd = sites
      .map((s) => [s, /accessibilityRole="([^"]+)"/.exec(s.tag)] as const)
      .filter(([, m]) => m !== null && !allowed.has(m[1]))
      .map(([s, m]) => `${s.file}:${s.line} ${m?.[1]}`);
    expect(odd).toEqual([]);
  });

  it('найдены и «Удалить», и кружок ожидания в настройках', () => {
    expect(sites.filter((s) => s.label === 'Удалить').length).toBeGreaterThanOrEqual(2);
    // v4.32.1016: держимся за само место, а не за номер его строки. Номер
    // уезжал уже дважды (v4.32.1001 и здесь) от правок выше по файлу, и
    // каждый раз это ломало проверку, у которой с номером дела нет. Надпись
    // «Открыть» в настройках одна, и именно она тут нужна.
    const opens = settingsSites('Открыть');
    expect(opens).toHaveLength(1);
  });
});

describe('ЗАКРЕПКА: у каждого такого места роль есть', () => {
  it('без роли не осталось ни одного', () => {
    const bad = sites
      .filter((s) => !/accessibilityRole=/.test(s.tag))
      .map((s) => `${s.file}:${s.line} (${s.label})`);
    expect(bad).toEqual([]);
  });

  it('«Открыть» и «Включить» в настройках слышны так же, как соседняя «Отмена»', () => {
    // Ровно тот диалог, на котором виден перекос: отказ находился на ощупь,
    // подтверждение — нет.
    //
    // v4.32.1016: по надписям, а не по номерам строк — см. соседнюю запись.
    for (const label of ['Открыть', 'Включить', 'Продолжить']) {
      const found = settingsSites(label);
      expect(found).toHaveLength(1);
      expect(found[0].tag).toContain('accessibilityRole="button"');
    }
  });

  it('заглушка «нажмите, чтобы загрузить» тоже кнопка — она вне обхода', () => {
    // Внутри у неё `View` с надписью, спутника-значка нет: правило её не
    // ловит, поэтому сторожим по имени.
    //
    // v4.32.1063: держимся за сам тег, а не за его написание в одну строку.
    // Заглушка получила третье состояние («настройку ещё читают») и вместе с
    // ним `accessibilityState`, тег переехал на несколько строк — и закрепка
    // упала там, где роль никуда не девалась. Повод у неё прежний и живой:
    // обход это место по-прежнему не видит (внутри `View`, а теперь ещё и
    // развилка), значит роль сюда никто не поставит, кроме этой проверки.
    for (const rel of [['screens', 'chat-components', 'GroupPhotoGrid.tsx'],
                       ['screens', 'chat-components', 'MediaStrip.tsx']]) {
      const src = readFileSync(join(UI, ...rel), 'utf8');
      const tags = [...src.matchAll(/<AppPressable\b/g)]
        .map((m) => openingTag(src, m.index))
        .filter((t) => t.includes('onPress={() => setWanted(true)}'));
      expect([rel.join('/'), tags.length]).toEqual([rel.join('/'), 1]);
      expect(tags[0]).toContain('accessibilityRole="button"');
      // Одной роли мало: «кнопка» без имени звучит как «кнопка» и только.
      expect(tags[0]).toContain('accessibilityLabel=');
      // Место это обходом и правда не ловится — иначе закрепка сторожила бы
      // то, что и без неё под правилом.
      expect(sites.filter((s) => s.file === join(...rel) && s.tag === tags[0])).toEqual([]);
    }
  });
});

describe('ЗАКРЕПКА: выбор не назван командой', () => {
  it('галочки опроса объявлены галочками и говорят, отмечены ли', () => {
    const boxes: [string[], string][] = [
      [['components', 'modals', 'chat', 'ChatPollCreatorModal.tsx'], 'isQuiz'],
      [['components', 'modals', 'chat', 'ChatPollCreatorModal.tsx'], 'anonymous'],
      [['components', 'modals', 'groups', 'GroupPollCreatorModal.tsx'], 'isQuiz'],
      [['components', 'modals', 'groups', 'GroupPollCreatorModal.tsx'], 'allowMultiple'],
      [['components', 'modals', 'groups', 'GroupPollCreatorModal.tsx'], 'anonymous'],
      [['screens', 'FeedScreen.tsx'], 'pollAnonymous'],
      [['screens', 'FeedScreen.tsx'], 'pollMultiSelect'],
    ];
    for (const [file, flag] of boxes) {
      const found = toggleSite(file, flag);
      expect(found).toHaveLength(1);
      expect(found[0].tag).toContain('accessibilityRole="checkbox"');
      expect(found[0].tag).toContain(`accessibilityState={{ checked: ${flag} }}`);
    }
  });

  it('полосы вкладок объявлены вкладками и говорят, какая открыта', () => {
    const attach = byPress(['components', 'AttachSheet.tsx'], 'onPress={() => setActiveTab(t.id)}');
    expect(attach).toHaveLength(1);
    expect(attach[0].tag).toContain('accessibilityRole="tab" accessibilityState={{ selected: isActive }}');

    for (const parts of [['components', 'modals', 'chat', 'ChatSharedMediaModal.tsx'],
                         ['components', 'modals', 'groups', 'GroupSharedMediaModal.tsx']]) {
      const found = byPress(parts, 'onPress={() => setActiveTab(tab.id)}');
      expect(found).toHaveLength(1);
      expect(found[0].tag)
        .toContain('accessibilityRole="tab" accessibilityState={{ selected: activeTab === tab.id }}');
    }
  });

  it('«Канал»/«Группа» — выбор, и озвучка слышит, какой сделан', () => {
    const found = byPress(['components', 'modals', 'groups', 'GroupCreateModal.tsx'], 'onPress={() => setType(t)}');
    expect(found).toHaveLength(1);
    expect(found[0].tag).toContain('accessibilityState={{ selected: type === t }}');
  });

  it('ссылки на 𝕏 и GitHub названы ссылками: они уводят из приложения', () => {
    // Bind to the external navigation action: brand icons no longer live in
    // the text, and verification badges add extra companion elements.
    for (const action of ['profile_twitter', 'profile_github']) {
      const source = readFileSync(join(UI, 'screens', 'ProfileScreen.tsx'), 'utf8');
      const marker = source.indexOf(`'${action}'`);
      expect(marker).toBeGreaterThan(-1);
      const start = source.lastIndexOf('<AppPressable', marker);
      expect(openingTag(source, start)).toContain('accessibilityRole="link"');
    }
  });
});

describe('ПОВОД ДЛЯ ПРАВКИ ЖИВ', () => {
  it('обёртка по-прежнему не выдаёт роль по умолчанию', () => {
    // Без этого пропуск роли был бы безобидным: «кнопка» звучала бы сама.
    const wrapper = readFileSync(join(UI, 'components', 'AppPressable.tsx'), 'utf8');
    expect(wrapper).toContain('По умолчанию роли НЕТ, и это намеренно');
    expect(wrapper).not.toContain('accessibilityRole="button"');
  });

  it('правило v4.32.950 этот вид намеренно не ловило', () => {
    // Оно требовало РОВНО одну надпись и ничего больше. Значок рядом выводил
    // место из-под правила — отсюда и диалог с одной найденной кнопкой.
    const src = readFileSync(join(UI, '__tests__', 'wordedButtonRoleA11y950.test.ts'), 'utf8');
    expect(src).toContain("if (elements.length !== 1 || elements[0] !== 'Text') continue;");
    const settings = readFileSync(join(UI, 'screens', 'SettingsScreen.tsx'), 'utf8');
    const open = settings.indexOf('>Открыть</Text>');
    expect(open).toBeGreaterThan(0);
    const start = settings.lastIndexOf('<AppPressable', open);
    expect(openingTag(settings, start).length).toBeGreaterThan(0);
    // Внутри — и кружок ожидания, и надпись: две сущности, не одна.
    expect(settings.slice(start, open)).toContain('<ActivityIndicator');
  });

  it('правило остаётся узким: место с двумя надписями роли не требует', () => {
    let wide = 0;
    for (const full of collect(UI)) {
      const src = readFileSync(full, 'utf8');
      PRESSABLE.lastIndex = 0;
      for (let m = PRESSABLE.exec(src); m !== null; m = PRESSABLE.exec(src)) {
        const tag = openingTag(src, m.index);
        if (tag.endsWith('/>') || /accessibilityRole=/.test(tag)) continue;
        const bodyStart = m.index + tag.length;
        const bodyEnd = src.indexOf(`</${m[1]}>`, bodyStart);
        if (bodyEnd === -1) continue;
        const body = src.slice(bodyStart, bodyEnd);
        const elements = [...body.matchAll(/<([A-Z][\w.]*)/g)].map((e) => e[1]);
        if (elements.filter((e) => e === 'Text').length >= 2) wide += 1;
      }
    }
    expect(wide).toBeGreaterThanOrEqual(20);
  });
});
