// Раннер маршрутов квестов по файлам шагов (*.steps). Портирован из ai_char/guides/guide_run.js
// (там он обкатан вживую на персонаже AI__), но без зависимости от ai_char/module.js: всё, что
// нужно из основного бота (бой, меню квестов), передаётся через opts -- daily_quests_piraty.js
// не экспортирует свои функции и требовать его нельзя (при require он сразу поднимает браузер).
//
// CLI:      node guides/guide_run.js guides/имя.steps [сНомераШага]
// Библиотека: const { runGuide } = require('./guides/guide_run');
//             await runGuide(page, file, from, { fightLoop, resetToQuestMenu, clickInfoForQuest })
//             -> { status: 'done'|'stop'|'mismatch'|'lost'|'nofight'|'error', index }
//
// Синтаксис шагов:
//   # ...        комментарий
//   текст        нажать ссылку, чей текст начинается с этого (регистр/ё/кавычки/маркеры не важны)
//   ?текст       то же, но необязательно (нет ссылки -- шаг пропускается)
//   *текст       жать, пока ссылка есть на экране (длинные цепочки "Далее")
//   @konj N      конём по шорткату lway=N (7 -- Рыбацкая деревня)
//   @sapper      мини-игра "Сапёр" 6x6 (решатель приходит из основного бота через deps)
//   @road        начало дороги до сцены; @arrived -- её конец. Дорогу раннер проходит ЗАНОВО при
//   @arrived     каждом входе в маршрут, а реплики и бои после неё -- по сохранённому шагу.
//   @until М | Л  жать ссылку Л, пока на экране не появится маркер М (дорога неизвестной длины)
//   @city N      амулетом в город: 1 Последний портал, 2 Стоунгард, 3 Эвилгард, 4 Кулак Хаоса,
//                8 Девтаун, 9 Дорожный крест
//   @heal 0.8    лечиться НА МЕСТЕ до доли от максимума HP (при висящем бое пропускается -- HP
//                тогда не растёт). Значение БОЛЬШЕ 1 -- абсолютный порог в HP: @heal 1300.
//   @fight       бой: порог HP, "В бой!"/"Принять бой"/"Напасть", затем fightLoop основного бота
//   ?@fight      бой, только если он уже на экране (засады)
//   @qinfo Имя   открыть [инфо] квеста в меню Q и уехать "К месту выполнения"
//   @autolone    дальше самому жать единственную ссылку сцены (кроме боя/отказа)
//   @stop текст  остановиться намеренно
//
// Прогресс пишется в <файл>.progress после каждого шага, повторный запуск продолжает с него.
const fs = require('fs');
const path = require('path');
const { sleep, norm, getBodyText, links, sceneLinks, goto } = require('./lib');

const DEFAULT_HP_GATE = Number(process.env.HP_GATE || 0.7);

async function dump(page, tag) {
  const t = await getBodyText(page);
  const l = await links(page);
  console.log(`\n== ${tag} [${new Date().toLocaleTimeString('ru-RU')}] ==\n`
    + t.replace(/\n\s*\n+/g, '\n').slice(0, 1200)
    + '\nLINKS: ' + l.map((x) => x.t).join(' | '));
  return { t, l };
}

async function travelWait(page) {
  for (let i = 0; i < 30; i++) {
    const t = await getBodyText(page);
    if (!/В пути|Вы используете амулет|осталось\s+\d+/i.test(t)) return;
    await sleep(6000);
    await goto(page, 'location.php');
  }
}

async function readHp(page) {
  await goto(page, 'pers.php');
  const text = await getBodyText(page);
  const hp = text.match(/\((-?\d+)\s*\/\s*(\d+)\)/);
  const rate = text.match(/Лечение:\s*(\d+)\s*hp\/мин/i);
  return hp ? { hp: Number(hp[1]), max: Number(hp[2]), rate: rate ? Number(rate[1]) : null } : null;
}

// gate: доля от максимума HP (0..1) либо абсолютный порог, если больше 1. Абсолютный нужен там,
// где порог задан правилом в HP, а не процентом (Паша, 25.09.2026 про Кораблекрушение:
// "10 резервов и 1300 хп") -- доля привязалась бы к текущему максимуму и поехала бы при его росте.
async function healInPlace(page, gate) {
  for (let i = 0; i < 20; i++) {
    const s = await readHp(page);
    if (!s) { await sleep(60000); continue; }
    const target = gate > 1 ? Math.ceil(gate) : Math.ceil(s.max * gate);
    if (s.hp >= target) { console.log(`guide HP ${s.hp}/${s.max} >= ${target}`); return s; }
    const rate = s.rate > 0 ? s.rate : 14;
    const ms = Math.ceil(((target - s.hp) / rate) * 60000) + 10000;
    console.log(`guide HP ${s.hp}/${s.max}, нужно ${target}, ${rate}/мин -> жду ${Math.round(ms / 1000)} сек`);
    await sleep(ms);
  }
  return null;
}

// Вернуться туда, где идёт сцена квеста: location.php, а если игра предлагает -- "Продолжить квест".
async function backToScene(page) {
  await goto(page, 'location.php');
  const l = await links(page);
  const cont = l.find((x) => /^Продолжить квест$/i.test(x.t));
  if (cont) await goto(page, cont.h);
}

// Точное совпадение выигрывает всегда. Нечёткое засчитывается, только если подошла РОВНО одна
// ссылка: на живом прогоне (ai_char, 18.09.2026) префикс совпал не с той из шести похожих строк,
// напарник погиб и квест сорвался. Неоднозначность = остановка, никогда не угадываем.
function findLink(l, want) {
  const w = norm(want);
  const n = (x) => norm(x.t);
  const exact = l.find((x) => n(x) === w);
  if (exact) return exact;

  const tiers = [
    (x) => n(x).startsWith(w),
    (x) => w.length >= 8 && n(x).includes(w),
    (x) => w.length >= 12 && n(x).startsWith(w.slice(0, Math.max(12, Math.floor(w.length * 0.6)))),
  ];
  for (const f of tiers) {
    const hits = l.filter(f);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      console.log('guide: НЕОДНОЗНАЧНЫЙ шаг, кандидаты:', hits.map((x) => x.t).join(' || '));
      return null;
    }
  }
  return null;
}

// Резерв ("(N)" рядом с HP) -- это минуты активности; ходьба и бои его тратят. Когда он кончился,
// игра НЕ выполняет действие, а показывает "Вам нужно отдохнуть еще N мин. Вернуться". Раньше это
// ловилось только перед следующим шагом: отклонённый шаг успевал записаться как выполненный, а
// после отдыха раннер продолжал со следующего -- персонаж оставался на старом месте и маршрут
// разъезжался (21.09.2026, «Смерть ростовщика», часть 3). Теперь проверяем сразу после действия и
// повторяем тот же шаг.
// Возвращает true, если пришлось отдыхать (значит, шаг НЕ выполнен и его надо повторить).
async function restIfBlocked(page) {
  const rest = (await getBodyText(page)).match(/отдохнуть\s+еще\s+(\d+)\s*мин/i);
  if (!rest) return false;
  const minutes = Number(rest[1]) || 1;
  console.log(`guide: резерв кончился, игра отклонила действие -- жду ${minutes} мин и повторяю шаг`);
  await sleep((minutes * 60 + 20) * 1000);
  await backToScene(page);
  return true;
}

async function runGuide(page, FILE, fromArg, opts = {}) {
  // throwIfPaused -- необязательный хук от вызывающего сценария: он знает про кнопку "Пауза" в
  // Telegram, а раннер про неё нет. Проверяем между шагами, чтобы длинная цепочка не доигрывалась
  // ещё десяток экранов после того, как пользователь забрал браузер себе. Прогресс (.progress)
  // к этому моменту уже записан, так что после "Продолжить" маршрут пойдёт с того же места.
  const { fightLoop, resetToQuestMenu, clickInfoForQuest, throwIfPaused, solveSapper } = opts;
  const HP_GATE = Number(opts.hpGate || DEFAULT_HP_GATE);
  const PROG = FILE + '.progress';
  const steps = fs.readFileSync(FILE, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  const from = fromArg !== undefined && fromArg !== null
    ? Number(fromArg)
    : (fs.existsSync(PROG) ? Number(fs.readFileSync(PROG, 'utf8')) : 0);
  const name = FILE.split(/[\\/]/).pop();

  let fights = 0;

  // Дорога до сцены (@road ... @arrived) проходится ЗАНОВО при каждом входе в маршрут. Между
  // проходами цикл уводит персонажа с места (рыбалка, ферма, другие квесты), а сохранённый номер
  // шага молча предполагает, что мы всё ещё в сцене. 28.09.2026 из-за этого «Жертвоприношение» и
  // «Рыбацкая деревня» встали намертво: в .progress лежало 2 (дорога пройдена), персонаж стоял в
  // Кулаке Хаоса, и шаг 2 («Крестьянин» / «Осмотреться») не находился ни в одном проходе -- бот
  // каждые четыре минуты упирался в один и тот же экран. Реплики и бои переигрывать нельзя,
  // поэтому дорогу размечает сам .steps, а не догадка раннера.
  const lastMarkBefore = (mark, upto) => {
    let k = -1;
    for (let j = 0; j < upto && j < steps.length; j++) if (steps[j] === mark) k = j;
    return k;
  };
  let start = from;
  let replayRoad = false;
  if (from > 0) {
    const arrived = lastMarkBefore('@arrived', from);
    const road = lastMarkBefore('@road', from);
    if (road > arrived) {
      // Прервались посреди дороги -- идём её с начала, середина дороги сама по себе бессмысленна.
      start = road;
    } else if (arrived >= 0) {
      const roadOfArrived = lastMarkBefore('@road', arrived);
      if (roadOfArrived >= 0) { start = roadOfArrived; replayRoad = true; }
    }
  }
  if (start !== from) {
    console.log(`guide ${name}: сохранён шаг ${from}, но сначала прохожу дорогу заново с шага ${start}.`);
  }
  // Пока переигрывается дорога, сохранённый шаг не трогаем: иначе сбой на дороге затёр бы место
  // в цепочке, и следующий проход начал бы квест с чужого экрана.
  const saveProg = (v) => { if (!replayRoad) fs.writeFileSync(PROG, String(v)); };
  // @autolone действует до конца файла. При возобновлении раннер прыгает на сохранённый шаг мимо
  // самой метки, поэтому учитываем метку, если она стоит раньше этого шага.
  let autoLone = steps.slice(0, from).includes('@autolone');
  // Вышел ли маршрут ЗА дорогу, то есть открылась ли вообще сцена квеста. Дорога сама по себе
  // ничего не доказывает: доехать на место можно и когда квест на кулдауне. Вызывающий (quests.js)
  // по этому признаку решает, считать ли цепочку начатой.
  let inRoad = false;
  let pastRoad = false;
  let result = { status: 'error', index: from };

  try {
    // «Продолжить квест» на локации открывает ЛЮБУЮ незаконченную сцену, не обязательно нашу.
    // 12.10.2026 висела сцена «Рыбацкой деревни», и «Жертвоприношение», начиная дорогу с амулета,
    // первым делом жало «Продолжить квест» -- попадало к Старому рыбаку и вставало на «Амулет».
    // Поэтому в сцену возвращаемся, только если продолжаем прямо из неё; дорога (и первый заход)
    // начинается с обычной локации.
    if (from === 0 || steps[start] === '@road') {
      await goto(page, 'location.php');
    } else {
      await backToScene(page);
    }

    // Возобновляем сцену, а у персонажа уже висит бой этой сцены: ехать по дороге (конь, вход в
    // сцену) нельзя и незачем -- сначала бой. 12.10.2026 после первого боя на рынке «Рыбацкой
    // деревни» висел второй, а раннер при возобновлении поехал конём в деревню.
    if (replayRoad) {
      const fightPending = async () => (await links(page)).some((x) => /^В бой!?$/i.test(x.t))
        || /Ударить/.test(await getBodyText(page));
      let pending = await fightPending();
      // Бой может быть виден только за «Продолжить квест» -- заглядываем туда и, если боя нет,
      // возвращаемся на локацию, ничего больше не нажимая (сцена может быть и чужой).
      if (!pending && (await links(page)).some((x) => /^Продолжить квест$/i.test(x.t))) {
        await backToScene(page);
        pending = await fightPending();
        if (!pending) await goto(page, 'location.php');
      }
      if (pending) {
        console.log(`guide ${name}: висит бой сцены -- дорогу не прохожу, продолжаю с шага ${from}`);
        start = from;
        replayRoad = false;
      }
    }

    let restRetries = 0;

    for (let i = start; i < steps.length; i++) {
      if (throwIfPaused) throwIfPaused(`${name} [${i}/${steps.length}]`);

      let step = steps[i];
      console.log(`\n--- ${name} [${i}/${steps.length}] ${step}`);

      // Могли попасть на экран отдыха ещё до шага (прошлый заход, чужое действие в игре).
      for (let r = 0; r < 5 && await restIfBlocked(page); r++) { /* ждём и пробуем снова */ }

      // «Восстановите здоровье» -- сцена не пускает дальше, пока HP низкое. 17.11.2026 «Пиратский
      // рейд, ч.2»: сюжетный удар бутылкой ставит HP в -10, и «Продолжить квест» отвечает только этим.
      // Лечимся на месте (сцена ждёт) и возвращаемся в неё.
      if (/Восстановите\s+здоровье/i.test(await getBodyText(page))) {
        console.log(`guide ${name}: сцена просит «Восстановите здоровье» -- лечусь на месте`);
        await goto(page, 'location.php');
        await healInPlace(page, 0.95);
        await backToScene(page);
      }

      // Запрет на продолжение квеста после боя. Гайд «Пиратский рейд 2» (kate2008): «Надо бы перевести
      // дух. Осталось 20 мин.» -- точный текст в нашей игре проверить вживую (Паша 17.11.2026: «про 20
      // надо самому проверить»). Ждать 20 минут внутри маршрута -- значит держать цикл; уходим и
      // возвращаемся, когда запрет кончится. Сцена живёт на сервере, место в цепочке сохраняем.
      {
        const body = await getBodyText(page);
        // Вживую 17.11.2026 («Пиратский рейд, ч.1»): запрета после боёв НЕ было, зато между этапами
        // «Легион на марше. Вы можете пока заняться иными делами и встретить их через 31 мин.
        // Локацию можно покидать.» -- это и есть «конец дня» из гайда 2017 года.
        const ban = body.match(/перевести\s+дух[\s\S]{0,80}?Осталось\s+(\d+)\s*мин/i)
          || body.match(/заняться\s+иными\s+делами[\s\S]{0,80}?через\s+(\d+)\s*мин/i)
          || body.match(/через\s+(\d+)\s*мин\.?\s*Локацию\s+можно\s+покидать/i)
          || body.match(/запрет\D{0,60}(\d+)\s*мин/i);
        if (i > start && ban) {
          const minutes = Number(ban[1]) || 20;
          // Шаг, который привёл сюда, выполнен (часто это бой -- повторять его нельзя), поэтому место
          // в цепочке -- текущий шаг. Если сцена после запрета окажется дальше, перескок её догонит.
          console.log(`guide ${name}: запрет на продолжение квеста, осталось ${minutes} мин -- ухожу, место в цепочке шаг ${i}`);
          saveProg(i);
          result = { status: 'rest', index: i, minutes };
          break;
        }
      }

      // «Рыбака нигде не видно. Приходите через 6 дн.» -- квест уже сделан и на откате (12.10.2026:
      // его доиграл прошлый запуск, а сохранённый шаг остался, и бот каждый цикл искал бой).
      if (i > start && /Приходите\s+через\s+\d+\s*(дн|сут)/i.test(await getBodyText(page))) {
        console.log(`guide ${name}: игра ответила «приходите через N дн.» -- квест уже сделан, на откате`);
        result = { status: 'cooldown', index: from };
        break;
      }

      // «Наступила ночь, расследование лучше начать завтра.» -- следующая часть многодневной
      // цепочки ещё не открылась (11.10.2026, «Жертвоприношение»). Не ошибка маршрута: место в
      // цепочке не трогаем, просто уходим.
      // «Пиратский рейд» (гайд kate2008) кончает день другой фразой: «Солнце уже почти зашло за
      // горизонт. Вестей раньше завтрашнего дня ждать не стоит.» -- смысл тот же.
      if (i > start && /лучше\s+начать\s+завтра|раньше\s+завтрашнего\s+дня/i.test(await getBodyText(page))) {
        // Но та же фраза -- обычный КОНЕЦ дня по гайду («Наступила ночь... Уйти»). Если в этом
        // проходе мы уже прошли шаги сцены, день доигран, а не «не открылся». 12.10.2026 бот прошёл
        // день 2 целиком, принял конец дня за «не открылся» и не засчитал его; 13.10 игра открыла
        // день 3, а бот повторил на нём разговоры дня 2 вместо кладовой Диеге -- и к Скатору пришёл
        // без улик, без ответа «кукольник».
        if (pastRoad) {
          console.log(`guide ${name}: «лучше начать завтра» после шагов сцены -- день доигран`);
          const leave = (await links(page)).find((x) => /^Уйти$/i.test(x.t));
          if (leave) await goto(page, leave.h);
          saveProg(steps.length);
          result = { status: 'done', index: steps.length };
          break;
        }
        console.log(`guide ${name}: игра ответила «лучше начать завтра» после шага ${i - 1} -- часть ещё не открылась`);
        result = { status: 'not_yet', index: from };
        break;
      }

      // «Вы выполняете другую миссию. Вернуться» -- игра не пустила в сцену, потому что висит другая
      // миссия. Дальше по шагам идти нельзя: 06.10.2026 «Смерть ростовщика» приняла этот экран за
      // пройденный разговор в таверне, необязательные шаги «пропустились», и прогресс уехал на шаг
      // 12 -- который без слухов в таверне не появляется никогда.
      if (i > start && /выполняете\s+другую\s+миссию/i.test(await getBodyText(page))) {
        console.log(`guide ${name}: игра ответила «Вы выполняете другую миссию» после шага ${i - 1} -- остановка, место в цепочке не двигаю`);
        saveProg(i - 1);
        result = { status: 'other_mission', index: i - 1 };
        break;
      }

      // Шаги-клики можно безопасно повторить, если игра отклонит их из-за резерва. Для @fight это
      // неверно: бой к тому моменту уже прошёл, повтор ждал бы несуществующую кнопку боя.
      let canRetryAfterBlock = false;

      if (step === '?@fight') {
        const t0 = await getBodyText(page);
        const l0 = await links(page);
        if (/Ударить/.test(t0) || l0.some((x) => /^В бой!?$/i.test(x.t))) {
          step = '@fight';
        } else {
          console.log('guide: дополнительного боя нет');
          saveProg(i + 1);
          continue;
        }
      }

      if (step === '@road') {
        // Висит бой сцены -- в дорогу не уходим. 17.11.2026 «Пиратский рейд, ч.1»: «*Далее» долистал
        // до «В бой!» в доме, следующим шагом шла дорога этапа 4, @qinfo открыл меню -- «Вы в бою».
        if (i > start && (await links(page)).some((x) => /^В бой!?$/i.test(x.t))) {
          await dump(page, 'FIGHT PENDING BEFORE ROAD');
          console.log(`guide ${name}: перед дорогой на шаге ${i} висит бой, которого нет в маршруте -- остановка`);
          saveProg(i);
          result = { status: 'mismatch', index: i };
          break;
        }
        // Разметка: ниже дорога до сцены, её можно проходить заново сколько угодно раз.
        inRoad = true;
      } else if (step === '@arrived') {
        inRoad = false;
        if (replayRoad) {
          replayRoad = false;
          // Сохранённый шаг может быть ВПЕРЕДИ сцены (старый .progress, сцена сброшена сервером).
          // 13.10.2026 «Жертвоприношение» день 2: .progress=21, а сцена открылась с самого начала
          // дня -- раннер прыгнул на «*Далее»/«?Уйти», оба необязательные, нажал «Уйти» и записал
          // день как пройденный, хотя ни с Рейной, ни с Диеге не говорил. Поэтому сверяемся с
          // экраном: если ни один шаг-клик от сохранённого места дальше не виден, а более ранний
          // шаг сцены виден -- продолжаем с него.
          const plain = (s) => !/^[@*?]/.test(s) && !/^(далее|продолжить квест|уйти)$/i.test(norm(s));
          const lNow = await links(page);
          let resumeAt = from;
          let aheadSeen = false;
          // На обычной локации (есть «Амулет»/«Конь») совпадение с дальними шагами -- случайность:
          // 18.11.2026 «Неожиданная встреча» стояла на шаге 10 (внутри сцены), а «Идти на север» на
          // площади Хорсхуфа совпало с поздним шагом, и раннер не вернулся ко входу в таверну.
          const onLocationNow = lNow.some((x) => /^(Амулет|Конь)$/i.test(x.t));
          for (let j = from; j < steps.length && !aheadSeen && !onLocationNow; j++) {
            if (plain(steps[j]) && findLink(lNow, steps[j])) aheadSeen = true;
          }
          if (!aheadSeen) {
            for (let j = i + 1; j < from; j++) {
              if (plain(steps[j]) && findLink(lNow, steps[j])) { resumeAt = j; break; }
            }
          }
          if (resumeAt !== from) {
            console.log(`guide ${name}: сохранён шаг ${from}, но сцена на шаге ${resumeAt} «${steps[resumeAt]}» -- продолжаю с него.`);
          } else {
            console.log(`guide ${name}: дорога пройдена заново, возвращаюсь к шагу ${from}.`);
          }
          i = resumeAt - 1;
          continue;
        }
      } else if (step === '@autolone') {
        autoLone = true;
      } else if (step.startsWith('@qinfo')) {
        const qn = step.slice(6).trim();
        if (!resetToQuestMenu || !clickInfoForQuest) {
          console.log('guide: @qinfo недоступен (не переданы resetToQuestMenu/clickInfoForQuest)');
          saveProg(i);
          result = { status: 'mismatch', index: i };
          break;
        }
        await resetToQuestMenu(page);
        const infoOk = await clickInfoForQuest(page, qn);
        const l0 = await links(page);
        const go = l0.find((x) => /^К месту выполнения$/i.test(x.t));
        if (!infoOk || !go) {
          await dump(page, 'QINFO FAILED');
          saveProg(i);
          result = { status: 'mismatch', index: i };
          break;
        }
        await goto(page, go.h);
        await sleep(6500);
        await goto(page, 'location.php');
        await travelWait(page);
      } else if (step.startsWith('@until')) {
        // @until Маркер | Ссылка -- жать «Ссылка», пока на экране не появится «Маркер».
        // Нужно там, где длину дороги считать нельзя: 27.09.2026 «Рыбацкая деревня» по гайду шла
        // «Идти на юг (4 раза)», но четырёх клеток не хватило (после таверны идут ещё тайлы
        // Южного тракта), а лишние клики по направлению уводят мимо цели -- ссылка направления
        // видна на каждой клетке, и перебором тут не отделаешься.
        canRetryAfterBlock = true;
        const [markerRaw, linkRaw] = step.slice(6).split('|');
        const marker = norm(String(markerRaw || '').trim());
        const linkText = String(linkRaw || '').trim();
        let arrived = norm(await getBodyText(page)).includes(marker);
        for (let hop = 0; hop < 12 && !arrived; hop++) {
          const lu = await links(page);
          const go = lu.find((x) => norm(x.t).startsWith(norm(linkText)));
          if (!go) break;
          await goto(page, go.h);
          await sleep(1200);
          await restIfBlocked(page);
          arrived = norm(await getBodyText(page)).includes(marker);
          console.log(`guide: @until «${markerRaw.trim()}» -- шаг ${hop + 1}, ${arrived ? 'на месте' : 'идём дальше'}`);
        }
        if (!arrived) {
          await dump(page, 'UNTIL FAILED');
          console.log(`guide ${name}: @until не довёл до «${String(markerRaw).trim()}» -> остановка`);
          saveProg(i);
          result = { status: 'mismatch', index: i };
          break;
        }
      } else if (step === '@sapper') {
        // Мини-игра "Сапёр" 6x6 ("Достаньте это, не напоровшись на ..."). Решатель живёт в основном
        // боте (solveSapperUntilDone) и приходит через deps -- в раннере своего нет.
        if (typeof solveSapper !== 'function') {
          console.log('guide: @sapper недоступен (не передан solveSapper)');
          saveProg(i);
          result = { status: 'mismatch', index: i };
          break;
        }
        const solved = await solveSapper(page, { label: `${name}: сапёр` });
        if (!solved) {
          await dump(page, 'SAPPER FAILED');
          console.log(`guide ${name}: сапёр не решён -> остановка`);
          saveProg(i);
          result = { status: 'mismatch', index: i };
          break;
        }
      } else if (step.startsWith('@konj')) {
        // @konj N -- конь-шорткат location.php?mod=konj&lway=N. Дешевле и короче пешей дороги, и
        // не зависит от числа клеток (Паша, 27.09.2026 про Рыбацкую деревню: "вместо этого пути
        // используй конь - рыбацкая деревня"). lway=7 -- Рыбацкая деревня (тот же адрес, что в
        // guides/gallery.js).
        canRetryAfterBlock = true;
        const n = step.split(/\s+/)[1];
        await goto(page, `location.php?mod=konj&lway=${n}`);
        await sleep(6000);
        await goto(page, 'location.php');
        await travelWait(page);
      } else if (step.startsWith('@city')) {
        canRetryAfterBlock = true;
        const n = step.split(/\s+/)[1];
        await goto(page, `location.php?mod=fastway&lway=${n}`);
        await sleep(6000);
        await goto(page, 'location.php');
        await travelWait(page);
      } else if (step.startsWith('@heal')) {
        const gate = Number(step.split(/\s+/)[1] || HP_GATE);
        await backToScene(page);
        const lh = await links(page);
        if (lh.some((x) => /^(В бой!?|Принять бой!?)$/i.test(x.t)) || /Ударить/.test(await getBodyText(page))) {
          console.log('guide: @heal пропущен -- бой уже висит, HP не восстанавливается');
        } else {
          await healInPlace(page, gate);
          await backToScene(page);
        }
      } else if (step.startsWith('@stop')) {
        await dump(page, 'STOP');
        console.log(`guide ${name}: остановка по плану на шаге ${i}: ${step.slice(5).trim()}`);
        saveProg(i + 1);
        result = { status: 'stop', index: i + 1 };
        break;
      } else if (step === '@fight') {
        if (typeof fightLoop !== 'function') {
          console.log('guide: @fight недоступен (не передан fightLoop)');
          saveProg(i);
          result = { status: 'mismatch', index: i };
          break;
        }
        let { t, l } = await dump(page, 'BEFORE FIGHT');
        // Уже предложенный бой висит: HP тогда не восстанавливается, ждать лечения бессмысленно.
        const pending = l.some((x) => /^В бой!?$/i.test(x.t));
        if (pending) console.log('guide: бой уже висит -> без ожидания HP');

        if (!/Ударить/.test(t)) {
          if (!pending) {
            const s = await readHp(page);
            if (!s || s.hp < s.max * HP_GATE) await healInPlace(page, HP_GATE);
            await backToScene(page);
          }
          ({ t, l } = await dump(page, 'FIGHT SCREEN'));

          // Перед боем бывают экраны-виньетки с одной "Далее" -- листаем их до кнопки боя.
          for (let k = 0; k < 6 && !/Ударить/.test(t); k++) {
            const scene = sceneLinks(l);
            if (scene.some((x) => /^(В бой!?|Принять бой!?|Напасть.*)$/i.test(x.t))) break;
            if (scene.length !== 1 || !/^Далее/i.test(scene[0].t)) break;
            console.log('guide: перед боем "Далее"');
            await goto(page, scene[0].h);
            ({ t, l } = await dump(page, 'FIGHT SCREEN'));
          }

          const b = l.find((x) => /^В бой!?$/i.test(x.t))
            || l.find((x) => /^Принять бой!?$/i.test(x.t))
            || l.find((x) => /^Напасть/i.test(x.t));
          if (!b && !/Ударить/.test(t)) {
            await dump(page, 'NO FIGHT LINK');
            console.log(`guide ${name}: шаг ${i} ждал бой, но кнопки боя нет.`);
            saveProg(i);
            result = { status: 'nofight', index: i };
            break;
          }
          if (b) await goto(page, b.h);
          t = await getBodyText(page);
          if (!/Ударить/.test(t)) {
            const l2 = await links(page);
            const b2 = l2.find((x) => /^В бой!?$/i.test(x.t));
            if (b2) await goto(page, b2.h);
          }
        }

        const won = await fightLoop(page).catch((e) => { console.log('guide fightLoop error', e.message); return null; });
        fights++;
        const s = await readHp(page);
        console.log(`guide >>> бой ${fights} result=${won} HP ${s && s.hp}/${s && s.max}`);
        if (s && s.hp <= 0) {
          console.log(`guide ${name}: бой на шаге ${i} ПРОИГРАН (HP ${s.hp}/${s.max}).`);
          saveProg(i);
          result = { status: 'lost', index: i };
          break;
        }
        await backToScene(page);
      } else if (step.startsWith('*')) {
        canRetryAfterBlock = true;
        const want = step.slice(1).trim();
        for (let k = 0; k < 10; k++) {
          const { l } = await dump(page, `REPEAT ${i}.${k}`);
          const hit = findLink(l, want);
          if (!hit) break;
          await goto(page, hit.h);
        }
      } else {
        canRetryAfterBlock = true;
        const optional = step.startsWith('?');
        const want = optional ? step.slice(1).trim() : step;
        let { l } = await dump(page, `STEP ${i}`);
        let hit = findLink(l, want);

        // Гайды пропускают повествовательные экраны: если шага нет, а "Далее" -- единственный
        // путь дальше, жмём его сами.
        for (let k = 0; !hit && k < 12; k++) {
          const real = sceneLinks(l);
          if (real.length !== 1) break;
          const lone = real[0].t;
          const isNext = /^Далее$/i.test(lone);
          const forbidden = /^(в\s*бой!?|принять\s+бой!?|напасть|атаковать|ударить|вступить\s+в\s+бой|уйти|отказаться)/i
            .test(lone.replace(/^[-\s]+/, ''));
          if (!isNext && !(autoLone && !forbidden)) break;
          console.log(isNext ? 'guide: авто "Далее"' : `guide: авто единственная ссылка: ${lone}`);
          await goto(page, real[0].h);
          ({ l } = await dump(page, `STEP ${i} after auto Далее`));
          hit = findLink(l, want);
        }

        // Сцена живёт на сервере и могла уйти дальше, чем знает наш .progress (часть квеста прошли
        // раньше вручную или старым кодом). 12.10.2026 «Рыбацкая деревня» после «Подойти ближе»
        // открылась сразу на рынке (часть 3, «- Эх, ну пошли на рынок.»), а раннер ждал «Спросить в
        // чем дело» из части 1 и вставал. Поэтому, если шага нет, ищем БЛИЖАЙШИЙ дальнейший шаг-клик,
        // который есть на экране, и продолжаем с него. Только обычные шаги (без @/*/?) -- служебные
        // маркеры и повторяемые кнопки вроде «Далее» перескок не запускают.
        // На обычной локации (есть «Амулет»/«Конь») перескок запрещён: там шаги -- ходьба, и любой
        // дальний «Конь» или «Идти на юг» совпадёт. 14.10.2026 «Шепот»: после неверной фигуры во
        // дворе конюшни раннер «перескочил» на «Конь» и уехал в горы мимо бара со знахарем.
        const onLocation = l.some((x) => /^(Амулет|Конь)$/i.test(x.t));
        let jumpToHeal = false;
        if (!hit && !optional && !onLocation) {
          for (let j = i + 1; j < steps.length; j++) {
            const sj = steps[j];
            if (/^[@*?]/.test(sj) || /^(далее|продолжить квест|уйти)$/i.test(norm(sj))) continue;
            const ahead = findLink(l, sj);
            if (ahead) {
              console.log(`guide ${name}: шага ${i} «${want}» нет, а на экране шаг ${j} «${sj}» -- сцена уже дальше, перескакиваю`);
              // Перед найденным шагом стоит @heal -- значит, этот клик открывает бой, и после него HP
              // уже не восстанавливается. 17.11.2026 «Неожиданная встреча»: перескок прямо на «Мы пришли
              // уничтожить всех призраков!» мимо @heal, и Алеора уложила Цунами с 2591/2960.
              if (steps[j - 1] && steps[j - 1].startsWith('@heal')) {
                i = j - 2; // for(;;i++) приведёт ровно на @heal
                jumpToHeal = true;
              } else {
                i = j;
                hit = ahead;
              }
              break;
            }
          }
        }
        if (jumpToHeal) continue;

        // 30.11.2026, Паша: «бот открывает шаг с сапёром и уходит». Сцена «Жертвоприношения» после
        // «Помощь Ахмату» открывается СРАЗУ на сетке сапёра (клетки-ссылки gamekl=), а маршрут ждал
        // «Идти к месту ритуала» и вставал. Сетка на экране и впереди есть @sapper -- идём к нему.
        if (!hit && !onLocation) {
          const sapAt = steps.indexOf('@sapper', i + 1);
          const gridOnScreen = sapAt > 0 && await page.evaluate(() => !!document.querySelector('a[href*="gamekl="]')).catch(() => false);
          if (gridOnScreen) {
            console.log(`guide ${name}: шага ${i} «${want}» нет, а на экране сетка сапёра -- перехожу к шагу ${sapAt} @sapper`);
            i = sapAt - 1;
            continue;
          }
        }

        if (!hit) {
          if (optional) {
            console.log('guide: необязательный шаг, пропускаю');
            saveProg(i + 1);
            continue;
          }
          console.log(`guide ${name}: ШАГ ${i} «${want}» НЕ НАЙДЕН -> остановка. На экране: `
            + sceneLinks(l).map((x) => x.t).slice(0, 12).join(' / '));
          saveProg(i);
          result = { status: 'mismatch', index: i };
          break;
        }

        await goto(page, hit.h);
        if (/fastway|konj/.test(hit.h)) await travelWait(page);
      }

      // Игра могла отклонить действие из-за резерва -- тогда шаг НЕ выполнен, и записывать его в
      // прогресс нельзя: после отдыха повторяем тот же шаг.
      if (await restIfBlocked(page) && canRetryAfterBlock) {
        restRetries += 1;
        if (restRetries > 6) {
          console.log(`guide ${name}: шаг ${i} снова и снова упирается в резерв -> остановка.`);
          saveProg(i);
          result = { status: 'mismatch', index: i };
          break;
        }
        i -= 1;
        continue;
      }
      restRetries = 0;

      saveProg(i + 1);
      // Шаг вне дороги реально выполнен -- значит экран сцены был, квест на месте.
      // @qinfo -- это ещё подход к сцене (инфо -> «К месту выполнения»), а не сама сцена: если после
      // него сцена не открылась, цепочку начатой считать нельзя.
      if (!inRoad && step !== '@road' && step !== '@arrived' && !step.startsWith('@qinfo')) pastRoad = true;
      if (i === steps.length - 1) {
        result = { status: 'done', index: steps.length };
        await dump(page, 'END');
        console.log(`guide ${name}: все шаги пройдены (${steps.length}), боёв ${fights}.`);
      }
    }
    // Цикл дошёл до конца без остановки, но последний шаг был необязательным и пропущен
    // («?Задание завершено» -- continue проходит мимо проверки выше). Каждая остановка ставит свой
    // статус, так что 'error' здесь значит только это. 14.10.2026 «Шепот» сдан (1087 дин), а
    // раннер вернул error.
    if (result.status === 'error') {
      result = { status: 'done', index: steps.length };
      console.log(`guide ${name}: все шаги пройдены (${steps.length}), боёв ${fights}.`);
    }
  } catch (e) {
    // Пауза -- не провал маршрута: прокидываем её наверх, чтобы quests.js не записал квесту
    // "ошибку" и не отложил его, а сценарий просто встал. Прогресс уже на диске.
    if (e && e.scenarioPaused) throw e;
    console.log('guide FAILED', e.message);
  }

  if (from >= steps.length) result = { status: 'done', index: steps.length };
  // Возобновление ИЗ СЦЕНЫ (сохранённый шаг уже за дорогой): сцену мы видели раньше, и если сейчас
  // не нашёлся первый же шаг, это не значит «квест не начат». 12.10.2026 «Рыбацкая деревня» с
  // сохранённым шагом 36 не нашла «Понятно» сразу за дорогой, и вызывающий стёр прогресс как у
  // неначатой цепочки.
  const arrivedBeforeFrom = lastMarkBefore('@arrived', from);
  const roadBeforeFrom = lastMarkBefore('@road', from);
  const resumed = from > 0 && !(roadBeforeFrom > arrivedBeforeFrom);
  return { ...result, pastRoad, resumed };
}

module.exports = { runGuide, travelWait, restIfBlocked };

// Разовый прогон в своём окне браузера (сценарий при этом должен быть остановлен -- один профиль).
if (require.main === module) {
  const { chromium } = require('playwright');
  (async () => {
    const { browserLaunchArgs } = require('./lib');
    const ctx = await chromium.launchPersistentContext(path.join(__dirname, '..', 'chrome-profile'), {
      headless: false,
      viewport: null,
      // Тот же обход DNS, что в look.js: у Chrome свой резолвер, и он иногда отдаёт
      // ERR_NAME_NOT_RESOLVED на lbast.ru, когда curl с той же машины ходит нормально.
      args: await browserLaunchArgs(),
    });
    const page = ctx.pages()[0] || (await ctx.newPage());
    const { fightLoop } = require('./fight_standalone');
    const { resetToQuestMenu, clickInfoForQuest } = require('./qmenu_standalone');
    try {
      const r = await runGuide(page, process.argv[2], process.argv[3], { fightLoop, resetToQuestMenu, clickInfoForQuest });
      console.log('RESULT', JSON.stringify(r));
    } catch (e) {
      console.log('RESULT error', String(e.message).split('\n')[0]);
    } finally {
      await ctx.close();
    }
  })();
}
