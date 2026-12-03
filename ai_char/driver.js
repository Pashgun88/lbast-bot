// Драйвер для персонажа AI__ — раскачка отдельного низкоуровневого персонажа.
// НЕ связан с manager_bot.js / daily_quests_piraty.js (это отдельный аккаунт lbast.ru,
// отдельный профиль браузера ai_char/chrome-profile-ai-char). Основного персонажа не трогает.
//
// Запуск: node ai_char/driver.js
// Переменная окружения AI_MAX_CYCLES (по умолчанию 6) — сколько циклов сделать за запуск.

const { chromium } = require('playwright');
const path = require('path');
const { runGuideQuestsIfDue, GUIDE_QUESTS, STATE_FILE: GUIDE_STATE_FILE } = require('./guides/quests');
function readGuideState() {
  try { return JSON.parse(require('fs').readFileSync(GUIDE_STATE_FILE, 'utf8')); } catch (e) { return {}; }
}
// Состояние хранит записи ВСЕХ когда-либо запущенных квестов, в том числе выключенных позже.
// 29.09.2026: «Магическую башню» Паша велел не делать, я вынул её из GUIDE_QUESTS - а эти проверки
// читают файл состояния, а не список. Оставшаяся запись с part держала ферму насмерть: «Ферма
// пропущена: башня ждёт» при полных HP и резерве. Ждём только того, что есть в списке.
function activeGuideState() {
  const live = new Set(GUIDE_QUESTS.map((q) => q.name));
  const st = readGuideState();
  const out = {};
  for (const [name, qs] of Object.entries(st)) if (live.has(name)) out[name] = qs;
  return out;
}
const { runBungaloIfDue } = require('./guides/bungalo');
const { watchBungaloTasksIfDue } = require('./guides/bungalo_watch');
const { runAuctionRemindersIfDue } = require('./lib/auction_watch');
const { runFortFishingIfDue } = require('./lib/fort_fishing');
const { sendGargoyleTeethIfDue } = require('./lib/teeth_supply');
const { sendHealingElixirsIfDue } = require('./lib/healing_elixir_sale');
const { writeStockFactsIfDue } = require('./lib/stock_facts');

// dotenv лежал в зависимостях, но его никто не подключал: .env в корне репозитория не читался
// вовсе, и AI_LOGIN/AI_PASS появлялись только если их вручную экспортировали в шелле. До сих
// пор это не всплывало потому, что сессия жила в профиле Chrome и логин не требовался ни разу,
// - но при смерти сессии драйвер молча выходил с кодом 1. Подключаем ДО require('./module'):
// module.js читает process.env на этапе загрузки.
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
// Паша, 19.09.2026 (экономия токенов): нестандартные случаи драйвер сам шлёт в Telegram, а на чат
// отвечает Haiku (chat_autoreply.js) - Claude больше не нужно держать монитор над логом.
require('./telegram_alerts').installAlertHook();
const { handleChatTrigger } = require('./chat_autoreply');
const chatMemory = require('./chat_memory');

const {
  doScenario,
  runDailyQuests,
  getBodyText,
  parseStats,
  handleUnreadMailIfAny,
  pause,
  runAssassinGuildQuestsIfAvailable,
  runGalleryQuestIfAvailable,
  runFishEyeIfDue,
  runPodvalyFarmRound,
  runHarpyFarmRound,
  runBisonFarmRound,
  runBoarFarmRound,
  runMolegFarmRound,
  runGargoyleFarmRound,
  runSawmillGuardRound,
  runDemonLakeQuestIfAvailable,
  runShipwreckQuestIfAvailable,
  runFishRestaurantQuestIfAvailable,
  handleIncomingAttackIfAny,
  ensureHealingGearEquipped,
  isAnyBuffAleActive,
  runHerbQuestsIfAvailable,
  runThursdayDailiesIfAvailable,
  runWeekdayHuntsIfDue,
  hasPendingFightQuests,
  escapeStuckSceneIfAny,
  resolvePendingFightIfAny,
  runFishingIfDue,
  fryFishWhileHealing,
  runOrdoQuestsIfAvailable,
  runOrdoMedalTurnIn,
  runOrdoItemsAdIfDue,
  runGolemRequestsIfDue,
  runExpSnapshotIfDue,
  golemDueWithinMs,
  GOLEM_CLEAR_AHEAD_MS,
  runChatMonitorCycle,
  runStatueOfGloryIfDue,
  runShepotQuestIfAvailable,
  runDovolstvieIfAvailable,
} = require('./module');

const LOGIN = process.env.AI_LOGIN;
const PASS = process.env.AI_PASS;
// Паша: "идём без лимита, потом установим лимит по времени, а не по циклам" - раньше
// был AI_MAX_CYCLES=200, что останавливало фарм после исчерпания счётчика (не баг, но не
// то, что нужно - обнаружено 16.09.2026, когда драйвер тихо доработал до "FINAL STATE" и
// перестал фармить). Infinity по умолчанию убирает этот стоп; переменная окружения всё
// ещё может задать конкретное число, если понадобится вручную ограничить прогон.
const MAX_CYCLES = Number(process.env.AI_MAX_CYCLES || Infinity);

// Скорость регена. Запасное значение на случай, если анкету ещё не читали: живое число берётся из
// профиля (lib/levelup.js -> S.healRatePerMin), потому что реген зависит от места - 03.10.2026 Паша:
// «лечение смотри в Кулаке Хаоса в профиле, я тебе дом купил максимальный».
const HEAL_RATE_HP_PER_MIN = 16;
const healRate = () => (S.healRatePerMin > 0 ? S.healRatePerMin : HEAL_RATE_HP_PER_MIN);

// Одиночные необязательные бои вне сюжетных квестов (Рыбий глаз, будущий "слизняк" и т.п.) —
// по прямой просьбе Паши идти в такой бой только при HP > 50% от максимума, чтобы не ловить
// поражение на ровном месте ради необязательной активности.
// 15.09.2026: живой КО - зашли в бой "Рыбий глаз" на 179/330 (54%), эликсир ни разу не сработал
// (видимо, урон одним ударом перепрыгнул через порог 30%), итог -12 HP. 50% оказалось
// недостаточным запасом против всплеска урона - поднято до 70% (тот же вывод, что раньше
// сделали для банкира асассинов после его живого КО).
const OPTIONAL_FIGHT_MIN_HP_FRACTION = 0.7;
// Порог берём не константой, а через fightHpFraction(): в режиме ожидания шмота (no_fight.flag)
// он поднимается до 90% - Паша 26.09.2026: «кроме харчевни и бизона и то с 90% начинай».
function hasEnoughHpForOptionalFight(stats) {
  if (typeof stats.hpCurrent !== 'number' || typeof stats.hpMax !== 'number') return false;
  return stats.hpCurrent > stats.hpMax * fightHpFraction();
}

// Единый хелпер для каждого необязательного/дневного шага цикла - зеркалит
// `runQuestStepSafe`/`runNonQQuestSafe` у Tsunami (`daily_quests_piraty.js`): ловит
// ошибку шага, логирует HP после успешного шага, и если оно упало до 0 - сразу уходит в
// waitForHeal вместо того, чтобы гонять дальше по остальным шагам цикла вслепую.
// Раньше этот блок (try/catch + чтение HP + сравнение) был вручную скопирован 8 раз.
// Фарм-сессия. Паша, 18.09.2026: "ты не бегай по 1 бою на бизона и кабана, можешь по часам
// как-то или по полдня". Раньше каждый цикл делал ОДИН бой и потом целый круг проверок квестов,
// статуи, писем, лечения - боёв выходило 4-8 в час. Когда боевые квесты на сегодня закрыты,
// крутим только ферму: бизон, кабан, при HP ниже 70% - лечение в Кулаке Хаоса (там дом) до 95%.
// Длина сессии - AI_FARM_SESSION_MIN (по умолчанию 60 мин, для "полдня" - 360).
const FARM_SESSION_MIN = Number(process.env.AI_FARM_SESSION_MIN || 60);
// Точка фарма: 'moleg' (Гора Вейлия, с 04.10.2026 по решению Паши) или 'hides' - прежние
// кабан/бизон/лесопилка ради кож. Меняется переменной окружения AI_FARM_SPOT без правок кода.
const FARM_SPOT_ENV = String(process.env.AI_FARM_SPOT || 'moleg').toLowerCase() === 'hides' ? 'hides' : 'moleg';
// Паша, 10.10.2026: «останови фарм на молеге ... пока не получишь новый шмот». Запрет снимается
// файлом (wait_for_gear.flag), поэтому точку считаем КАЖДЫЙ раз, а не один раз при запуске: убрал
// файл - молег вернулся сам, без перезапуска драйвера.
function farmSpot() {
  if (require('./lib/state').waitingForGear()) return 'hides';
  return FARM_SPOT_ENV;
}
const FARM_HEAL_TARGET = 0.95;
// Ниже этой доли HP в сессии не бьёмся, а уходим лечиться домой. Для молега порог выше: бой
// снимает половину запаса (231 из 460), и начинать его на 70% - значит не дожить до конца.
// Дома в Кулаке Хаоса реген 26 hp/мин против 18 на Горе Вейлия, так что лечиться выгодно именно там.
// 13.10.2026, Паша: «асейчас почему фарм не идет? 1 бой и все». Порог был один на обе точки - 0.9
// от молега, самого дорогого боя. Горгулья стоит 19% запаса, но после неё HP падало ниже 0.9, и
// сессия уходила лечиться до 95% - по бою в пять минут. Теперь порог сессии - МИНИМАЛЬНЫЙ из
// порогов точек: пока по силам хоть одна, бьём её, а не лечимся. Если жребий выпал на молега, а HP
// хватает только на горгулью, раунд молега сам откажется и фарм-сессия тут же пробует вторую точку
// (запасной вариант в runFarmSession) - доля 70/30 при этом не ломается, номер раунда двигается всегда.
// Паша, 05.11.2026 19:38: «сделай 100% фарм на молеге на 48 часов». До этого момента горгулью не
// бьём вовсе: кольцо - только молег, лечимся до его порога, а не уходим на горгулью. Потом само
// возвращается обычное кольцо 7 горгулий / 3 молега.
const MOLEG_ONLY_UNTIL = Date.parse('2026-11-07T19:38:00+03:00');
function molegOnlyNow() {
  return Date.now() < MOLEG_ONLY_UNTIL;
}
function farmFightFloor() {
  if (farmSpot() !== 'moleg') return 0.7;
  const { farmFloorFor } = require('./lib/farm');
  if (molegOnlyNow()) return farmFloorFor('moleg');
  return Math.min(farmFloorFor('moleg'), farmFloorFor('gargoyle'));
}
// До какого HP лечимся, когда ждут квесты с боями (порог входа в них - 70%, берём с запасом).
const QUEST_HEAL_TARGET = 0.85;
// Цель лечения обязана быть ВЫШЕ боевого порога, иначе драйвер лечится до 85%, а бой требует 90% -
// и так по кругу (поймано сразу после включения режима ожидания шмота 26.09.2026).
function questHealTarget() {
  return Math.max(QUEST_HEAL_TARGET, Math.min(0.98, fightHpFraction() + 0.03));
}

// Приказ «не мешай»: файл ai_char/pause.flag. Паша, 01.10.2026: «это я прохожу одноразовый квест
// чтобы тебя не нагружать» - а драйвер в это время водит ТОГО ЖЕ персонажа, и состояние игры общее:
// одно открытие location.php (а ожидание восстановления делает это каждые пять минут) закрывает
// квестовую сцену, в которой Паша стоит руками. Пока флаг лежит, главный цикл игру не трогает
// вовсе. Чат оставляем: он живёт в своей вкладке и персонажа не двигает.
// Срок у приказа 4 часа - забытый файл не должен останавливать драйвер на сутки (правило: у всякого
// гейта есть предел; выключенный квест и неизвестное Q-меню уже держали ферму бесконечно).
const PAUSE_FLAG = path.join(__dirname, 'pause.flag');
const PAUSE_MAX_MS = 4 * 60 * 60 * 1000;
function pauseOrder() {
  try {
    const age = Date.now() - require('fs').statSync(PAUSE_FLAG).mtimeMs;
    return age > PAUSE_MAX_MS ? { stale: true, age } : { active: true, age };
  } catch (e) {
    return {};
  }
}

// Сон с 23:00 до 05:00 (Паша, 19.09.2026: «уходи спать с 23:00 по 05:00 - солдатский сон короткий
// но крепкий»). Во сне ни фарма, ни квестов, ни чата. Спать уходит домой, в Кулак Хаоса. Подъём в
// 05:00 плюс 0-15 минут, чтобы не вставать секунда в секунду. Строка в лог раз в 10 минут: сторож
// telegram_alerts иначе примет сон за зависание (лог молчит 15 мин).
const SLEEP_FROM_HOUR = 23;
const SLEEP_TO_HOUR = 5;
function isSleepTime(d = new Date()) {
  const h = d.getHours();
  return h >= SLEEP_FROM_HOUR || h < SLEEP_TO_HOUR;
}
async function sleepUntilMorning(page) {
  const wake = new Date();
  if (wake.getHours() >= SLEEP_FROM_HOUR) wake.setDate(wake.getDate() + 1);
  wake.setHours(SLEEP_TO_HOUR, Math.floor(Math.random() * 16), 0, 0);
  // Висящий бой не оставляем на ночь: во сне HP не лечится, пока бой открыт.
  await resolvePendingFightIfAny(page).catch(() => false);
  await page.goto('http://lbast.ru/location.php?mod=fastway&lway=4', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  const hhmm = (d) => d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  console.log(`Сон: отбой в ${hhmm(new Date())}, дома в Кулаке Хаоса; подъём в ${hhmm(wake)}.`);
  while (Date.now() < wake.getTime()) {
    await new Promise((r) => setTimeout(r, Math.min(10 * 60_000, Math.max(1000, wake.getTime() - Date.now()))));
    if (Date.now() < wake.getTime()) console.log(`Сон: сплю, подъём в ${hhmm(wake)}.`);
  }
  // Пульс ставим на подъёме, а не во сне: ночью он не нужен (Паша, 01.10.2026), но к 05:15, когда
  // сторож снова начинает смотреть, пульс должен быть свежим - иначе шесть часов сна прочитаются
  // как зависание и драйвер перезапустится на пустом месте.
  beat();
  console.log('Сон: подъём!');
}

// 19.09.2026 драйвер ~30 мин стоял в цикле лечения при полном HP (Паша: «кажется страница зависла»):
// вызов страницы (evaluate/innerText) не вернулся, а сторож лога молчал, потому что писал чат.
// Теперь у шагов лечения есть предел: не уложился - пишем «Зависание» (уходит в Telegram) и
// перезагружаем вкладку.
async function withHangGuard(page, label, ms, fn) {
  let timer;
  const hang = new Promise((resolve) => { timer = setTimeout(() => resolve(HANG), ms); });
  const res = await Promise.race([fn(), hang]);
  clearTimeout(timer);
  if (res !== HANG) return res;
  console.log(`Зависание: ${label} не вернулся за ${Math.round(ms / 60000)} мин - перезагружаю вкладку.`);
  await page.goto('about:blank', { timeout: 30000 }).catch(() => {});
  return undefined;
}
// 21.09.2026 (Паша: «посмотри почему не запустился фарм утром / хром висел»): в 22:26 рендерер
// Chrome завис на location.php, через три цикла драйвер пошёл пересоздавать вкладку - и не смог:
// браузера уже не было («Target page, context or browser has been closed»). Дальше node крутился
// девять часов вхолостую, ни фарма, ни сна, ни оповещения. Вкладку пересоздать нельзя, если
// закрыт весь браузер, - значит нужен новый процесс. Перезапускаем себя тем же логом (append) и
// выходим; Паше уходит строка в Telegram.
// Сам перезапуск живёт в lib/self_restart.js: с 29.09.2026 им пользуется и монитор чата.
const { BROWSER_GONE_RE, restartSelfBrowserGone, beat } = require('./lib/self_restart');

const HANG = Symbol('hang');

async function readLocationStats(page) {
  const st = await withHangGuard(page, 'замер HP', 3 * 60_000, async () => {
    await page.goto('http://lbast.ru/location.php', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    return parseStats(await getBodyText(page).catch(() => ''));
  });
  return st || {};
}

// Паша, 18.09.2026: "копи, и смотри, выгоднее всего если кож будет равное количество" (кожи
// под будущий дубильный набор). На старте было 17 кож бизона и 2 кабана. Считаем их по
// инвентарю (не каждый бой даёт кожу) и не ходим на бизона, пока его кож больше кабаньих.
async function readHideCounts(page) {
  await page.goto('http://lbast.ru/inv.php', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  const text = await getBodyText(page).catch(() => '');
  const num = (re) => { const m = text.match(re); return m ? Number(m[1]) : 0; };
  if (!/У вас\s+\d+\s+дин/i.test(text)) return null; // инвентарь не открылся - счёт неизвестен
  const counts = {
    boar: num(/Кожа дикого кабана\s+(\d+)/i),
    bison: num(/Кожа дикого бизона\s+(\d+)/i),
  };
  // Последний известный счёт держим в S: раунды фарма в общем цикле не могут лазить в инвентарь
  // каждый круг, а равновесие соблюдать должны (25.09.2026, Паша: «у тебя кож бизона 20 а кабана
  // 43, ты не следишь?»).
  S.lastHideCounts = { ...counts, at: Date.now() };
  return counts;
}

// Равновесие кож. Паша, 18.09.2026: «выгоднее всего если кож будет равное количество». Ограничение
// стояло ТОЛЬКО на бизона («не ходим на бизона, пока его кож больше кабаньих»), а кабан бился всегда
// - к 25.09 вышло 20 против 43. Теперь правило симметричное: отстающего бьём, ушедшего вперёд не
// трогаем. Допуск в 2 кожи, чтобы не переключаться из-за одной шкуры.
const HIDE_BALANCE_TOLERANCE = 2;
function hideBalanceAllows(target, hides = S.lastHideCounts) {
  if (!hides || typeof hides.boar !== 'number' || typeof hides.bison !== 'number') return true;
  if (target === 'boar') return hides.boar <= hides.bison + HIDE_BALANCE_TOLERANCE;
  if (target === 'bison') return hides.bison <= hides.boar + HIDE_BALANCE_TOLERANCE;
  return true;
}

async function runFarmSession(page) {
  let hides = await readHideCounts(page);
  if (hides) console.log(`Фарм-сессия: кожи бизон ${hides.bison}, кабан ${hides.boar}.`);
  const deadline = Date.now() + FARM_SESSION_MIN * 60_000;
  let fights = 0;
  let lastMailAt = Date.now();
  console.log(`Фарм-сессия: ${FARM_SESSION_MIN} мин (до ${new Date(deadline).toLocaleTimeString('ru-RU')}).`);
  while (Date.now() < deadline && !isSleepTime()) {
    // 18.10.2026. Паша попросил голема на 18:11:36, а шла часовая фарм-сессия (до 19:06) - и до
    // шага «Голем по просьбе» цикл не дошёл бы вовсе. Гейт «не начинать фарм перед големом» стоял
    // только ПЕРЕД сессией, а уже начатая сессия про голема ничего не знала. Пришлось гасить
    // драйвер руками, и я опоздал на десять секунд.
    // Поэтому проверка стоит здесь, первой в круге сессии, и БЕЗ условия «хотя бы один бой»:
    // просьба Паши в названную секунду важнее любого круга фарма.
    if (golemDueWithinMs(GOLEM_CLEAR_AHEAD_MS)) {
      console.log('Фарм-сессия: подошёл голем по просьбе - прерываю фарм немедленно, вернусь после.');
      break;
    }
    // 23.09.2026, Паша: «рыбий глаз перестал делаться сегодня». Сессия фарма длится час, а Рыбий
    // глаз повторяется каждые 25 минут, камни Драбаса - раз в 3 часа: внутри сессии их никто не
    // звал, и за час они просто пропадали. Подошёл срок - выходим из фарма, общий круг их сделает
    // и вернётся сюда же. Один бой за сессию делаем обязательно, чтобы не мотаться туда-обратно.
    if (fights > 0) {
      const due = [];
      if (canRunFishEyeFightNow()) due.push('Рыбий глаз');
      if (canRunDrabasNow()) due.push('камни Драбаса');
      // И вообще любой боевой квест: он важнее фарма, а резерв у нас один на всё. 24.09.2026
      // сессия успевала выжрать резерв до 2 минут, и «Варьете» весь час не проходило по порогу.
      if (hasPendingFightQuestsNow()) due.push(`квесты (${(S.farmHeldBy || []).join(', ') || 'есть'})`);
      // 27.09.2026: квест может стать готовым ПОСРЕДИ сессии - у «Неожиданной встречи» кончилась
      // трёхчасовая пауза, пока драйвер час фармил, и до боя с Алеорой дело так и не дошло.
      // Поэтому проверяем незакрытый маршрут на каждом круге сессии, а не только на входе в неё.
      const midRoute = guideQuestInProgress() || guideQuestDueNow();
      if (midRoute) due.push(`квесту «${midRoute}» пора`);
      if (due.length) {
        console.log(`Фарм-сессия: подошёл срок - ${due.join(', ')}. Прерываю фарм, вернусь после.`);
        break;
      }
    }
    let st = await readLocationStats(page);
    if (typeof st.hpCurrent !== 'number') {
      // висящий бой или залипшая сцена - разбираем здесь же, не выходя из сессии
      if (await resolvePendingFightIfAny(page).catch(() => false)) continue;
      await escapeStuckSceneIfAny(page).catch(() => false);
      st = await readLocationStats(page);
      if (typeof st.hpCurrent !== 'number') {
        console.log('Фарм-сессия: HP не читается -> пауза минута.');
        await new Promise((r) => setTimeout(r, 60_000));
        continue;
      }
    }
    if (st.hpCurrent <= 0) {
      await waitForHeal(page);
      continue;
    }
    if (st.hpCurrent < st.hpMax * farmFightFloor()) {
      // лечимся в Кулаке Хаоса до 95%, замер раз в 2 минуты
      const here = await getBodyText(page).catch(() => '');
      if (!/Кулак Хаоса/i.test(here)) {
        await page.goto('http://lbast.ru/location.php?mod=fastway&lway=4', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      }
      await readHealRateHere(page).catch(() => 0); // скорость регена читаем на месте, в Кулаке
      console.log(`Фарм-сессия: HP ${st.hpCurrent}/${st.hpMax} -> лечусь в Кулаке Хаоса до ${Math.round(FARM_HEAL_TARGET * 100)}% (реген ${healRate()} hp/мин).`);
      // Жарить сразу по приходу, не дожидаясь первого замера через 2 минуты (Паша, 19.09.2026).
      const firstSt = await readLocationStats(page);
      await withHangGuard(page, 'кухня', 5 * 60_000, () => fryFishWhileHealing(page, firstSt).catch(() => {}));
      let lastHealLog = Date.now();
      for (;;) {
        // Шаг ожидания 30 секунд, а не две минуты: из лечения надо успеть выйти к назначенному
        // голему, а лечение длится до двадцати минут. Замер HP всё равно делается не чаще,
        // чем раз в две минуты (healTick), - лишних запросов к игре нет.
        for (let healTick = 0; healTick < 4; healTick += 1) {
          await new Promise((r) => setTimeout(r, 30_000));
          if (golemDueWithinMs(GOLEM_CLEAR_AHEAD_MS)) break;
        }
        if (golemDueWithinMs(GOLEM_CLEAR_AHEAD_MS)) {
          console.log('Лечение в сессии: подошёл голем по просьбе - выхожу из лечения.');
          break;
        }
        beat(); // долгое лечение - это жизнь, а не зависание
        const h = await readLocationStats(page);
        if (typeof h.hpCurrent !== 'number') break;
        if (h.hpCurrent >= h.hpMax * FARM_HEAL_TARGET || Date.now() >= deadline || isSleepTime()) break;
        // признак жизни для сторожа лога (строки чата он не считает)
        if (Date.now() - lastHealLog >= 10 * 60_000) { lastHealLog = Date.now(); console.log(`Лечение: HP ${h.hpCurrent}/${h.hpMax}.`); }
        // Пока лечимся - жарим рыбу на кухне в доме, если резерв полный (Паша, 19.09.2026).
        await withHangGuard(page, 'кухня', 5 * 60_000, () => fryFishWhileHealing(page, h).catch(() => {}));
      }
      continue;
    }
    if (Date.now() - lastMailAt > 15 * 60_000) {
      lastMailAt = Date.now();
      await handleUnreadMailIfAny(page).catch(() => {});
      const h = await readHideCounts(page);
      if (h) {
        hides = h;
        console.log(`Фарм-сессия: кожи бизон ${hides.bison}, кабан ${hides.boar}.`);
      }
    }
    S.farmCooldownUntil = 0; // сроки кулдаунов этого круга собираем заново (ставит lib/farm.js)
    // Рыбалка между боями: попытка раз в 2 минуты, до 6 карасей в день.
    await runFishingIfDue(page).catch((e) => console.log('Фарм-сессия: рыбалка:', e.message));
    const buffed = await isAnyBuffAleActive(page).catch(() => false);
    // Точка фарма. Паша, 04.10.2026: «давай сменим точку фарма на молега». Молег стоит на Горе
    // Вейлия, бой снимает ~231 HP из 460 и даёт заметно больше опыта, чем кабан (171) - клан третий
    // месяц советовал «сидеть на молегах до 17-го». Прежний фарм (кабан/бизон/лесопилка) оставлен в
    // коде целиком: переключается AI_FARM_SPOT=hides, без правок.
    if (farmSpot() === 'moleg') {
      // Паша, 12.10.2026: «раздели фарм пополам на горгулью и молега», 13.10.2026: «смени фарм
      // больше на горгулью чем на молега 30/70% пока» - семь раундов горгульи на три молега.
      // Порядок берём из готового кольца farmOrder(), а не из жребия: монетка на коротком дне
      // запросто выдаст подряд пять молегов, и доля окажется совсем не той, что просили.
      // Номер раунда двигаем ВСЕГДА, даже когда точка оказалась недоступна: иначе кулдаун одной
      // из них залипнет на ней же. Если выбранная не вышла, тут же пробуем другую - ждать минуту,
      // когда рядом есть доступный бой, незачем.
      // 16.10.2026. Кольцо просит 3 молега из 10, а выходило 1 на 19 горгулий. Причина не в игре
      // (Паша: «боты не возрождаются в этой игре... они всегда есть»), а в порогах: молегу нужно
      // 90% запаса, горгулье 60%. Сессия бьёт горгулий, пока HP не упало до 60%, и к моменту, когда
      // кольцо называет молега, HP почти никогда не дотягивает до 90% - круг молега просто терялся.
      // Теперь он не теряется, а записывается ДОЛГОМ: как только HP снова хватит, следующий бой
      // будет молегом, независимо от того, что говорит кольцо.
      const order = farmOrder();
      let pick = order[S.farmRoundNo % order.length];
      S.farmRoundNo = (S.farmRoundNo + 1) % order.length;
      const molegFloor = require('./lib/farm').farmFloorFor('moleg');
      // HP берём из st - замера, сделанного в начале этого же круга сессии (переменная stats
      // здесь не существует, в сессии замер называется st).
      const hpFrac = st && st.hpMax ? st.hpCurrent / st.hpMax : 0;
      // Долг по молегу имеет смысл только когда молег вообще разрешён.
      if (molegAllowed() && hpFrac >= molegFloor && (S.farmMolegDebt || 0) > 0) {
        pick = 'moleg';
        S.farmMolegDebt = Math.max(0, (S.farmMolegDebt || 0) - 1);
        console.log(`Фарм-сессия: отдаю долг по молегу (осталось ${S.farmMolegDebt}), HP хватает.`);
      } else if (!molegOnlyNow() && molegAllowed() && pick === 'moleg' && hpFrac < molegFloor) {
        // Долг копим, но не бесконечно: три круга - уже половина кольца, больше незачем.
        S.farmMolegDebt = Math.min(3, (S.farmMolegDebt || 0) + 1);
        console.log(`Фарм-сессия: молегу нужно ${Math.round(molegFloor * 100)}% HP, сейчас ${Math.round(hpFrac * 100)}% - беру горгулью, молег в долг (${S.farmMolegDebt}).`);
        pick = 'gargoyle';
      }
      try { require('./lib/state').persistDailyQuestState(); } catch (e) { /* не критично */ }
      const round = async (which) => {
        const fn = which === 'gargoyle' ? runGargoyleFarmRound : runMolegFarmRound;
        return fn(page, buffed).catch((e) => { console.log(`Фарм-сессия: ${which}:`, e.message); return false; });
      };
      let mo = await round(pick);
      if (!mo) {
        // Если молег запрещён, подменять им горгулью нельзя - ждём горгулью.
        // В режиме «только молег» горгулью подменой не берём - ждём молега.
        const other = molegOnlyNow() ? null : (pick === 'gargoyle' ? (molegAllowed() ? 'moleg' : null) : 'gargoyle');
        if (!other && molegOnlyNow()) {
          console.log('Фарм-сессия: молег недоступен, а до 07.11 19:38 бьём только молега - жду его.');
        } else if (!other) {
          // БЕЗ скобок здесь была дыра: строка round(other) выполнялась бы и при запрете, а
          // round(null) берёт ветку «не горгулья», то есть пошла бы ровно на молега.
          console.log('Фарм-сессия: горгулья недоступна, а молег запрещён (сложных ботов не бьём) - жду.');
        } else {
          console.log(`Фарм-сессия: ${pick} недоступен - пробую ${other} в этом же круге.`);
          mo = await round(other);
        }
      }
      if (mo) fights += 1;
      if (!mo) {
        const left = S.farmCooldownUntil > Date.now() ? S.farmCooldownUntil - Date.now() : 60_000;
        const ms = Math.max(30_000, Math.min(left, 5 * 60_000, Math.max(0, deadline - Date.now()) || 30_000));
        console.log(`Фарм-сессия: обе точки недоступны -> жду ${Math.round(ms / 60_000 * 10) / 10} мин.`);
        beat();
        await new Promise((r) => setTimeout(r, ms));
      }
      continue;
    }
    // Бьём того, чьих кож меньше: правило равновесия работает в обе стороны (см. hideBalanceAllows).
    const g = await runSawmillGuardRound(page).catch((e) => { console.log('Фарм-сессия: сторож лесопилки:', e.message); return false; });
    if (g) fights += 1;
    let k = false;
    if (hideBalanceAllows('boar', hides)) {
      k = await runBoarFarmRound(page, buffed).catch((e) => { console.log('Фарм-сессия: кабан:', e.message); return false; });
      if (k) fights += 1;
    } else if (hides) {
      console.log(`Фарм-сессия: кабаньих кож ${hides.boar} против ${hides.bison} бизоньих - кабана пропускаю, догоняю бизоном.`);
    }
    let b = false;
    if (hideBalanceAllows('bison', hides)) {
      b = await runBisonFarmRound(page, buffed).catch((e) => { console.log('Фарм-сессия: бизон:', e.message); return false; });
      if (b) fights += 1;
    } else if (hides) {
      console.log(`Фарм-сессия: бизоньих кож ${hides.bison} против ${hides.boar} кабаньих - бизона пропускаю, догоняю кабаном.`);
    }
    if (!b && !k && !g) {
      // Обе цели на кулдауне. Раньше тут всегда ждали ровно минуту и спрашивали снова - за час
      // сессии это шесть десятков лишних заходов на сайт при кулдауне ботов в 5 минут (по журналу
      // выше 5-6 не бывает). Теперь ждём столько, сколько назвала сама игра (S.farmCooldownUntil),
      // но не дольше 5 минут: в начале каждого круга проверяются сроки квестов, а они важнее фарма.
      const left = S.farmCooldownUntil > Date.now() ? S.farmCooldownUntil - Date.now() : 60_000;
      const ms = Math.max(30_000, Math.min(left, 5 * 60_000, Math.max(0, deadline - Date.now()) || 30_000));
      console.log(`Фарм-сессия: цели на кулдауне -> жду ${Math.round(ms / 60_000 * 10) / 10} мин.`);
      beat();
      await new Promise((r) => setTimeout(r, ms));
    }
  }
  console.log(`Фарм-сессия окончена: ${fights} боёв.`);
  return fights > 0;
}

// Режим «без боёв» (письмо Паши 20.09.2026: «Прекрати пока форму не вывозишь ботов, только рыбалка,
// в общем всё что без боя»). Включается файлом-флагом ai_char/no_fight.flag или AI_NO_FIGHT=1 -
// файл проверяется каждый цикл, поэтому режим снимается и включается без перезапуска драйвера.
// Мирное продолжает работать: рыбалка, травы, довольствие, дерево жизни, статуя, кухня, письма, чат.
const { getFightMode, fightHpFraction, S, SHTOLNI_MIN_HP_FRACTION } = require('./lib/state');
const { claimTrigPremiumIfReady } = require('./lib/trig_premium');
const { sellFriedFishIfDue, sellHidesInGeneralShop } = require('./lib/fish_sale');
const { acceptOrdoOffersIfAny } = require('./lib/offers');
const { runFortressPowerIfDue } = require('./lib/fortress');
const { checkLevelUpIfDue, readHealRateHere } = require('./lib/levelup');
const { sendSkullsIfDue } = require('./lib/skulls');
const { sendGolemElixirsIfDue } = require('./lib/golem_elixir_supply');
const { runCitizenWorkIfDue } = require('./lib/citizen_work');
const { runTitanSchoolIfDue } = require('./lib/titan_school');
const { runHerbGuildIfDue } = require('./lib/herb_guild');
const { canRunFishEyeFightNow, canRunDrabasNow, hasPendingFightQuests: hasPendingFightQuestsNow } = require('./lib/daily_quests');
const { buyFestiveAleIfNeeded } = require('./lib/ale_shop');
const { acceptPendingLeasesIfAny } = require('./lib/lease');
const { takeClanEmblemIfDue } = require('./lib/clan_emblem');
const { dropBrokenGearIfAny } = require('./lib/broken_gear');
// Шаги цикла с ЦЕПОЧКОЙ боёв - выключены и в режиме 'single' (между боями не полечиться).
const CHAIN_FIGHT_STEPS = new Set([
  'Шепот quest step',
]);
// Шаги с ОДИНОЧНЫМ ботом - разрешены в 'single' (Паша 20.09.2026: «Попробуй одиночных ботов бить»).
const SINGLE_FIGHT_STEPS = new Set([
  'demon lake quest step', 'shipwreck quest step', 'Fish Eye step',
  'Дейлики по дню недели', 'Дейлики недели (как у Цунами)', 'Harpy hunt (вторник)',
  'Boar farm round',
  'Sawmill guard round',
  // 22.09.2026, Паша прошёл ресторан вручную: «активируй ресторан опять в квесты». Три боя с гейтами
  // HP между ними, поэтому в 'single' разрешён, в 'none' - нет.
  'Fish Restaurant quest step',
  // 21.09.2026, Паша: «почему не идёт ордо делать?» Ордо стоял в цепочках зря: по логу его бои
  // снимают 0-100 HP из 400 (главарь и бандит-мародёр по одному), это одиночные бои.
  'Ордо экзекуторс',
  // 21.09.2026, Паша: «делай их тоже, продадим». У банкира и картины гаунтлет охраны/псов, но на 5 ур.
  // они стоили 0-100 HP из 400; решение Паши - делать и в этом режиме.
  'assassin quest step',
  // Гайды: в 'none' выключены целиком, в 'single' внутри решает allowedInSingleMode (Штольни - да).
  'Квесты по гайду',
  // Галерея: засады на поиске лазулитов - одиночные боты; в 'none' не идёт.
  'gallery quest step',
  // Бизон разрешён даже в 'none' - Паша: «бизона можешь попробовать побить, он слабый».
]);
// 26.09.2026, Паша: «рыбий глаз тоже можешь делать». Мало было добавить имя квеста в
// WEAK_FIGHT_QUESTS (это гейт Q-меню) - шаг цикла отсекался ЗДЕСЬ, по метке, и молча: за весь
// день 0 боёв на арене при лимите 10 и невыполненном дейлике «шесть побед». Два гейта на одно
// решение - и второй о первом не знает; поэтому ниже каждый пропущенный ШАГ пишет себя в лог.
// 12.10.2026, Паша: «ты еще не одел шмот на 9ый. Не бей сильных ботов, сделай пока дейлики и слабые
// боты». Режим 'none' дейлики глушил целиком - а это ровно то, что делать как раз НУЖНО. Гарпия
// сюда не входит намеренно: это раунд фарма (ферма в этом режиме и так стоит), и её бёрст-урон
// однажды снял половину запаса HP за один бой.
// 'Fish Eye step' убран 12.10.2026: см. TOO_STRONG_SINGLE_BOTS в lib/state.js - три нокаута за
// утро. Шаг цикла и гейт квеста - два разных входа в один и тот же бой, закрывать нужно оба.
// Кольцо раундов фарма: 7 горгулий на 3 молега (Паша, 13.10.2026), молеги расставлены вразбивку.
// Кабан и бизон в фарме. Паша, 16.10.2026: «остается только молег и горгулья, кабан и бизон
// только на дейлики». Фарм на кожи целиком остаётся в коде и включается переменной AI_FARM_SPOT=hides
// (тогда farmSpot() !== 'moleg', и длинная фарм-сессия сама идёт по прежней ветке).
const HIDE_FARM_ENABLED = process.env.AI_FARM_SPOT === 'hides';
// 20.10.2026, Паша: «не бей сложных ботов» - я понял это как запрет на молега (самый тяжёлый у нас:
// 733 HP за бой из 930 и 6 нокаутов против 3 у горгульи за весь лог) и убрал его из кольца.
// 24.10.2026 Паша поправил: «а почему молега не бьешь? Должен ведь» - значит молег к «сложным
// ботам» не относился. Возвращаю прежнюю долю: 3 молега на 7 горгулий. Гейт по HP (molegFloor) и
// долг по пропущенным кругам остаются - от нокаутов берегут они, а не запрет.
// 27.10.2026, Паша: «отменяй бои на молеге до 11 уровня с новым шмотом». Молег - самый тяжёлый
// бой: 733 HP из 930 за раз и 6 нокаутов за лог против 3 у горгульи. До нового комплекта это
// размен опыта на нокауты, поэтому ждём и уровень, и экипировку.
//
// Условий ДВА, и уровня одного мало: на 11-м в старом шмоте молег включился бы сам - ровно то,
// от чего Паша и предостерёг. Второе условие - файл-разрешение ai_char/moleg_on.flag: я создам
// его, когда комплект будет надет, и это же мой способ доложить, что фарм вернулся.
const MOLEG_FROM_LEVEL = 11;
const MOLEG_GEAR_FLAG = require('path').join(__dirname, 'moleg_on.flag');
// 05.11.2026, Паша: «возобнови фарм на молеге» - на 10 уровне, без ожидания нового комплекта.
// Запрет от 27.10 снят его же словом; гейт по HP (molegFloor) и долг остаются защитой от нокаутов.
const MOLEG_RESUMED_BY_PASHA = true;
function molegAllowed() {
  if (MOLEG_RESUMED_BY_PASHA) return true;
  if ((S.charLevel || 0) < MOLEG_FROM_LEVEL) return false;
  try { return require('fs').existsSync(MOLEG_GEAR_FLAG); } catch (e) { return false; }
}
// Кольцо пересобирается на каждом круге: уровень берётся в бою, и ждать перезапуска драйвера,
// чтобы молег вернулся, незачем.
function farmOrder() {
  if (molegOnlyNow()) return ['moleg'];
  return molegAllowed()
    ? ['gargoyle', 'gargoyle', 'moleg', 'gargoyle', 'gargoyle', 'gargoyle', 'moleg', 'gargoyle', 'gargoyle', 'moleg']
    : ['gargoyle'];
}

const NONE_MODE_ALLOWED_STEPS = new Set(['Сводка запасов', 'Зубы горгульи Ханку', 'Эликсиры исцеления Паше', 'Рыбалка в форте', 'Аукционы: напоминания', 'Бунгало: дозор за заданиями', 'Гильдия травников', 'Объявление о продаже ордо', 'Голем по просьбе', 'Опыт: суточный замер',
  'Эликсиры голема в казну',
  'Дейлики по дню недели', 'Дейлики недели (как у Цунами)']);
const noFightLoggedSteps = new Set();

// Есть ли квест по гайду, который сейчас доступен и ждёт только HP? Штольни требуют почти полного
// запаса (SHTOLNI_MIN_HP_FRACTION), и ферма-филлер обязана уступить: квест раз в сутки, ферма - нет.
function guideQuestWaitsForHp(stats) {
  if (!stats || typeof stats.hpCurrent !== 'number' || !stats.hpMax) return null;
  const st = readGuideState();
  const q = GUIDE_QUESTS.find((x) => x.name === 'Штольни');
  if (!q) return null;
  const done = st['Штольни'] && st['Штольни'].lastDone;
  const sameDay = done && new Date(done).toLocaleDateString('ru-RU') === new Date().toLocaleDateString('ru-RU');
  if (sameDay) return null;
  const need = Math.ceil(stats.hpMax * SHTOLNI_MIN_HP_FRACTION);
  return stats.hpCurrent < need ? `Штольни (нужно ${need}/${stats.hpMax})` : null;
}

// Квест по гайду доступен и ждёт ТОЛЬКО резерв - фарм в это время его же и обкрадывает.
// 27.09.2026: «Вспышки прошлого», «Унесенные ветром» и «Неожиданная встреча» висели с резервом -1 мин,
// а драйвер уходил в часовую фарм-сессию, которая резерв тратит; так резерв не набрался бы никогда.
// Метку ставит сам гейт в guides/quests.js (reserveWaitAt), поэтому здесь верим только свежей -
// не старше 40 минут: за это время квест либо пошёл, либо гейт напишет метку заново.
// Незакрытый маршрут по гайду: у квеста в guides_state.json начата часть. Такой квест держит
// живую сцену, и фарм его только оттягивает - 27.09.2026 «Неожиданная встреча» стояла перед
// Алеорой, а драйвер ушёл в часовую фарм-сессию и вернулся бы к квесту только через час.
// Квест по гайду, которому пора: период вышел (или его ещё не проходили) и пауза после срыва
// кончилась. 28.09.2026: фарм-сессия прерывалась только на квест ПОСРЕДИ маршрута, а «созрел по
// времени» не считала - и «Унесенные», «Колодец» и «Башня» ждали час, пока сессия докрутится.

// Квест с частями-днями, у которого сегодняшняя часть уже пройдена, СЧИТАЕТСЯ ЗАКОНЧЕННЫМ на сегодня:
// следующая часть - это завтра. 28.09.2026 без этой проверки фарм стоял весь вечер из-за
// «Жертвоприношения», у которого день первый был закрыт в 20:44.
function dayPartDoneToday(qs) {
  return !!(qs && qs.partDoneDay && qs.partDoneDay === new Date().toLocaleDateString('sv-SE'));
}

function guideQuestDueNow() {
  const st = readGuideState();
  const now = Date.now();
  for (const q of GUIDE_QUESTS) {
    const qs = st[q.name] || {};
    if (qs.suppressedUntil && now < qs.suppressedUntil) continue;
    if (dayPartDoneToday(qs)) continue;
    // Квест, которого НЕТ в меню Q, начаться не может - и держать из-за него фарм нельзя. 28.09.2026
    // фарм встал из-за «Галереи искусств»: по календарю она созрела, а в меню её нет вовсе.
    // Список меню берём последний непустой и не старше двух часов; квестам с inQMenu:false меню не нужно.
    if (q.inQMenu !== false && qs.part === undefined) {
      const fresh = S.lastQMenuAt && now - S.lastQMenuAt < 2 * 60 * 60000;
      // 29.09.2026, Паша: «а сейчас почему завис? хп и резервы полные». Раньше при НЕИЗВЕСТНОМ
      // меню ферма всё равно стояла - а меню пусто после каждого перезапуска и при сбое чтения
      // («Q menu parse returned empty list»). Так «Галерея искусств» держала ферму при полных HP и резерве.
      // Не знаем, есть ли квест в меню - значит не держим: сам квест от этого не пропадает, его
      // запускает runGuideQuestsIfDue отдельно, а стоять без дела хуже, чем фармить.
      if (!fresh) continue;
      if (!(S.lastQMenuNames || []).some((n) => n === q.name)) continue;
    }
    if (qs.part !== undefined) return q.name;
    if (!qs.lastDone) return q.name;
    if (q.resetAtMidnight) {
      const day = (t) => new Date(t).toLocaleDateString('ru-RU');
      if (day(qs.lastDone) !== day(now)) return q.name;
    } else if (now - qs.lastDone >= q.periodDays * 86400000) return q.name;
  }
  return null;
}
function guideQuestInProgress() {
  const st = activeGuideState();
  for (const [name, qs] of Object.entries(st)) {
    if (dayPartDoneToday(qs)) continue;
    if (qs && qs.part !== undefined && !(qs.suppressedUntil && Date.now() < qs.suppressedUntil)) return name;
  }
  return null;
}

function guideQuestWaitsForReserve() {
  const st = activeGuideState();
  // Только если квест реально близко к старту: не дальше 10 минут от своего порога. Иначе фарм
  // стоял бы весь день впустую - при резерве -3 и пороге 20 виноват не фарм, а общая нагрузка
  // цикла, и часть этого резерва всё равно набежит только к утру.
  const fresh = Object.entries(st)
    .filter(([, qs]) => qs && qs.reserveWaitAt && Date.now() - qs.reserveWaitAt < 40 * 60000
      && typeof qs.reserveHave === 'number' && (qs.reserveNeed - qs.reserveHave) <= 10)
    .sort((a, b) => (b[1].reserveNeed || 0) - (a[1].reserveNeed || 0));
  if (!fresh.length) return null;
  const [name, qs] = fresh[0];
  const others = fresh.length > 1 ? ` (в очереди ещё ${fresh.length - 1})` : '';
  return `${name} ждёт резерв: ${qs.reserveHave} из ${qs.reserveNeed} мин${others}`;
}

async function runCycleStep(page, label, fn) {
  beat(); // пульс главного цикла для внешнего сторожа: чат его не поддерживает
  const fightMode = getFightMode();
  // 23.09.2026, Паша: в режиме без боёв, кроме бизона, разрешён кабан («харчевня... потом кабана»).
  // Тихое окно перед големом. 18.10.2026: мало прервать фарм - нельзя и НАЧИНАТЬ новый бой за две
  // минуты до названной секунды, иначе один ход в бою (до 70 секунд) съест всё время. Квестовые бои
  // и дейлики тоже ждут: просьба Паши точна до секунды, а они - нет.
  if ((CHAIN_FIGHT_STEPS.has(label) || SINGLE_FIGHT_STEPS.has(label)) && golemDueWithinMs(2 * 60_000)) {
    console.log(`Шаг "${label}" пропускаю: до голема по просьбе меньше двух минут, в это время нужно быть свободным.`);
    return { didAnything: false, ko: false };
  }
  const blocked = fightMode === 'none' ? ((CHAIN_FIGHT_STEPS.has(label) || SINGLE_FIGHT_STEPS.has(label)) && !NONE_MODE_ALLOWED_STEPS.has(label))
    : fightMode === 'single' ? CHAIN_FIGHT_STEPS.has(label) : false;
  if (blocked) {
    if (!noFightLoggedSteps.has(label)) {
      noFightLoggedSteps.add(label);
      console.log(fightMode === 'none'
        ? `Режим ожидания снаряжения: шаг "${label}" пропускаю (из боёв только дейлики, бизон, кабан и Харчевня, и с ${Math.round(fightHpFraction() * 100)}% HP).`
        : `Режим только одиночных боёв: шаг "${label}" - цепочка боёв, пропускаю.`);
    }
    return { didAnything: false, ko: false };
  }
  const didAnything = await fn().catch((e) => {
    console.log(`${label} error:`, e.message);
    return false;
  });
  // 17.09.2026, живой инцидент: HP проверялось ТОЛЬКО когда шаг вернул true. Гаунтлет
  // асассинов увёл HP в минус и вернул false -> проверка не выполнилась, и драйвер ещё
  // несколько минут водил мёртвого персонажа по локациям, пока игра отвечала
  // "Восстановите здоровье". Урон возможен и в шаге, который "ничего не сделал"
  // (входящая атака, проигранный бой внутри гаунтлета), поэтому HP читаем ВСЕГДА.
  // Явно возвращаемся на location.php: шаг мог оставить страницу на доске квестов, где
  // шапка со статами не рендерится и parseStats молча вернул бы null (та же ловушка уже
  // описана ниже, в проверке после runDailyQuests).
  await page.goto('http://lbast.ru/location.php', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  let afterStats = parseStats(await getBodyText(page));
  // 17.09.2026, живой случай: null/null ПОСЛЕ явного перехода на location.php означает, что
  // сама локация отдаёт не локацию, а залипшую сцену - шаг увёл персонажа внутрь и не вывел.
  // Дальше весь остаток цикла работает вслепую: "не найдено open quests menu", меню дейликов
  // не читается, ферма пропускается, и так до конца цикла. Так отравил цикл шаг
  // "кораблекрушение". escapeStuckSceneIfAny вызывался ТОЛЬКО в начале цикла, то есть
  // проверял ровно то место, где проблемы ещё нет. Пробуем выбраться там, где симптом виден.
  if (typeof afterStats.hpCurrent !== 'number') {
    // Сначала висящий бой: escapeStuckSceneIfAny боевые экраны обходит намеренно.
    const fought = await resolvePendingFightIfAny(page).catch((e) => {
      console.log(`${label}: разбор висящего боя упал: ${e.message}`);
      return false;
    });
    if (fought) {
      await page.goto('http://lbast.ru/location.php', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      afterStats = parseStats(await getBodyText(page));
      console.log(`${label}: висящий бой разобран -> HP ${afterStats.hpCurrent}/${afterStats.hpMax}`);
    }
  }
  if (typeof afterStats.hpCurrent !== 'number') {
    const escaped = await escapeStuckSceneIfAny(page).catch(() => false);
    if (escaped) {
      await page.goto('http://lbast.ru/location.php', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      afterStats = parseStats(await getBodyText(page));
      console.log(`${label}: выбрался из залипшей сцены -> HP ${afterStats.hpCurrent}/${afterStats.hpMax}`);
    }
  }
  console.log(`HP after ${label}:`, afterStats.hpCurrent, '/', afterStats.hpMax);
  if (typeof afterStats.hpCurrent === 'number' && afterStats.hpCurrent <= 0) {
    await waitForHeal(page);
    return { didAnything: Boolean(didAnything), ko: true };
  }
  return { didAnything: Boolean(didAnything), ko: false };
}

async function waitForHeal(page) {
  for (;;) {
    await page.goto('http://lbast.ru/location.php', { waitUntil: 'domcontentloaded', timeout: 60000 });
    const text = await getBodyText(page);
    const stats = parseStats(text);
    if (typeof stats.hpCurrent !== 'number' || typeof stats.hpMax !== 'number') {
      console.log('Не смог прочитать HP для расчёта восстановления, жду 1 минуту и пробую снова.');
      await new Promise((r) => setTimeout(r, 60_000));
      continue;
    }
    if (stats.hpCurrent > 0) {
      console.log(`HP восстановилось: ${stats.hpCurrent}/${stats.hpMax} -> продолжаю.`);
      return stats;
    }
    const needed = stats.hpMax - stats.hpCurrent;
    const waitMinutes = Math.ceil(needed / healRate()) + 1;
    const eta = new Date(Date.now() + waitMinutes * 60_000);
    console.log(
      `HP=${stats.hpCurrent}/${stats.hpMax} -> персонаж выбыл из строя. Жду восстановления ~${waitMinutes} мин (до ${eta.toLocaleTimeString('ru-RU')}), браузер остаётся открытым.`
    );
    // Пока восстанавливаемся - домой в Кулак и жарить рыбу, если хватает резерва (Паша, 19.09.2026:
    // «рыбу пожарь пока восстанавливаешься»). Попытка раз в 5 минут; кухня под пределом времени.
    const until = Date.now() + waitMinutes * 60_000;
    let first = true;
    while (Date.now() < until) {
      // Приказ «не мешай» мог прийти посреди ожидания: оно само ходит по игре (location.php, дом,
      // рыбалка) и этим выбивает Пашу из квестовой сцены. Выходим сразу, гейт главного цикла ждёт.
      if (pauseOrder().active) {
        console.log('Пауза: приказ «не мешай» пришёл во время ожидания восстановления - выхожу, игру не трогаю.');
        return null;
      }
      // 01.10.2026: персонаж лежал в минусе (HP -1475), цикл честно досиживал 128 минут - а внешний
      // сторож в 14:01 увидел пульс 157-минутной давности и перезапустил рабочий драйвер. Лежать в
      // минусе два часа - это законное ожидание, и оно обязано ставить пульс: каждый проход (5 мин).
      beat();
      const cur = await readLocationStats(page);
      // 24.09.2026: Паша поднял персонажа мясом краба, а внутренний цикл досиживал свои 200 минут
      // по расчёту регена и не перечитывал HP - живой персонаж простоял бы до вечера. Подняли
      // (краб, эликсир, чужая помощь) - выходим сразу, внешний for перечитает статы честно.
      if (typeof cur.hpCurrent === 'number' && cur.hpCurrent > 0) {
        console.log(`Восстановление: HP уже ${cur.hpCurrent}/${cur.hpMax} - выхожу из ожидания раньше срока.`);
        break;
      }
      if (first && !/Кулак Хаоса/i.test(await getBodyText(page).catch(() => ''))) {
        await page.goto('http://lbast.ru/location.php?mod=fastway&lway=4', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 8000));
      }
      // Скорость регена читаем в Кулаке, где и лежим: оценка «ждать N минут» считается по ней.
      if (first) await readHealRateHere(page).catch(() => 0);
      first = false;
      // Паша, 24.09.2026 (после смерти от yasnovidec): «можешь пока пользоватся домом» «и рыбачить».
      // Лежать после смерти долго - минус глубокий, восстановление 16 hp/мин, - и всё это время
      // цикл пропускался целиком. Рыбалка боёв не требует и от отрицательного HP не зависит, а
      // караси нужны кухне. Она сама уходит в Кулак на отсчёт поклёва и возвращается домой после
      // улова, так что лечение не теряем. Лимит (6 в день) и кулдаун - внутри runFishingIfDue.
      await withHangGuard(page, 'рыбалка (восстановление)', 12 * 60_000,
        () => runFishingIfDue(page).catch((e) => console.log('Восстановление: рыбалка:', e.message)));
      // Резерв мог измениться за рыбалку - перечитываем перед кухней.
      const beforeKitchen = await readLocationStats(page).catch(() => cur);
      await withHangGuard(page, 'кухня', 5 * 60_000, () => fryFishWhileHealing(page, beforeKitchen).catch(() => {}));
      await new Promise((r) => setTimeout(r, Math.min(5 * 60_000, Math.max(0, until - Date.now()))));
    }
  }
}

async function loginIfNeeded(page) {
  // 18.09.2026: один прерванный переход (net::ERR_ABORTED - те же прерывистые сбои, что и в
  // циклах) ронял драйвер ещё на старте. Три попытки с паузой, потом уже честная ошибка.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await page.goto('http://lbast.ru/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      break;
    } catch (e) {
      // 27.09.2026: DNS не разрешил lbast.ru, три попытки по 10 секунд кончились - процесс вышел, и
      // драйвер простоял десять минут. Проблема известная и всегда временная (через минуту curl
      // отвечал 200), поэтому терпения теперь на четверть часа: 30 попыток по 30 секунд.
      if (attempt >= 30) throw e;
      console.log(`Старт: переход на lbast.ru не удался (${e.message.split('\n')[0]}), попытка ${attempt}/30 - повторю через 30 с.`);
      await new Promise((r) => setTimeout(r, 30_000));
    }
  }
  const loginInput = page.locator('input[name="login"]');
  if ((await loginInput.count().catch(() => 0)) > 0) {
    if (!LOGIN || !PASS) {
      console.error(
        'Нет сохранённой сессии и не заданы AI_LOGIN/AI_PASS (переменные окружения или .env в корне репо) — учётные данные не хранятся в коде.'
      );
      process.exit(1);
    }
    await loginInput.fill(LOGIN);
    await page.locator('input[name="pass"]').fill(PASS);
    await Promise.all([
      page.waitForLoadState('domcontentloaded'),
      page.locator('input[type=submit]').first().click(),
    ]);
    const igruLink = page.locator('a', { hasText: 'В игру' });
    if ((await igruLink.count().catch(() => 0)) > 0) {
      await Promise.all([
        page.waitForLoadState('domcontentloaded'),
        igruLink.first().click(),
      ]);
    }
    console.log('Logged in as', LOGIN, '-> URL:', page.url());
  }
}

(async () => {
  const userDataDir = path.join(__dirname, 'chrome-profile-ai-char');
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false, // локально можно смотреть на экран; для сервера/без монитора поставь true
    viewport: null,
  });
  let page = context.pages()[0] || (await context.newPage());
  // Паша 03.12.2026: окно бота открывается свёрнутым. Клики, таймеры и скриншоты в свёрнутом окне работают (проверено).
  // Новая вкладка (монитор чата, временные вкладки) разворачивает окно, поэтому сворачиваем и после каждой.
  const minimizeWindow = async (p) => { try { const cdp = await p.context().newCDPSession(p); const { windowId } = await cdp.send('Browser.getWindowForTarget'); await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } }); await cdp.detach(); } catch (e) { console.log('Не удалось свернуть окно:', e.message); } };
  await minimizeWindow(page);
  page.context().on('page', minimizeWindow);
  let tabRecreatedAt = 0; // когда в последний раз пересоздавали вкладку из-за зависания
  let gotoFails = 0; // подряд идущие зависания вкладки (см. обработку Cycle error ниже)

  // 18.09.2026, Паша: "у тебя автобан часто выходит, сделай задержку между кликами".
  // Паузы были разбросаны по шагам вручную, а многие переходы (page.goto, замеры HP во
  // второй вкладке, вкладка чата) шли вообще без них. Поэтому ограничитель стоит на уровне
  // браузера: КАЖДАЯ загрузка страницы lbast.ru - клик, переход, любая вкладка - встаёт в
  // общую очередь и уходит не раньше чем через MIN_GAP (+ случайные 0-0.5 с) после предыдущей: 0.5-1 с, Паша: "много, сделай 0.5-1 секунду".
  // Картинки/стили не трогаем - это не действия игрока.
  const MIN_GAP_MS = Number(process.env.AI_MIN_REQUEST_GAP_MS || 500);
  let nextDocSlot = 0;
  await context.route(/lbast\.ru/, async (route) => {
    if (route.request().resourceType() !== 'document') return route.continue().catch(() => {});
    const now = Date.now();
    const at = Math.max(now, nextDocSlot);
    nextDocSlot = at + MIN_GAP_MS + Math.floor(Math.random() * 500);
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
    return route.continue().catch(() => {});
  });

  await loginIfNeeded(page);

  // 16.09.2026, Паша: "можешь в одном окне фармить а в другом держать чат открытым... нужна
  // будет активность на нескольких [комнатах]". Playwright's launchPersistentContext даёт
  // несколько вкладок в одном контексте (общая сессия/куки) - вторая вкладка крутит чат
  // независимо от основного фарм-цикла на `page`, не блокируя и не блокируясь им.
  // Сама эта вкладка только ЗАМЕЧАЕТ изменения (см. runChatMonitorCycle в module.js) и
  // печатает их в лог - реальный ответ в духе персонажа AI__ (нужно прочитать текст, узнать
  // расу/фракцию через getPlayerRaceAndFaction и придумать реплику) остаётся отдельным шагом,
  // который сейчас требует Пашу/Клода в цикле - не пытаемся угадывать шутки автоматически.
  const chatPage = await context.newPage();
  const chatRoomState = {};
  // 16.09.2026, Паша: сначала "уменьши скорость" (было 45с на все 9 комнат без пауз - слишком
  // по-бот-ски), затем "обновляй чаще, если в комнате пошло общение можешь ее обновлять раз в
  // 30 сек" - теперь runChatMonitorCycle сама решает по каждой комнате отдельно (активная -
  // раз в 30с, тихая - раз в 3 мин, см. CHAT_ACTIVE_POLL_MS/CHAT_IDLE_POLL_MS в module.js).
  // Внешний тик просто должен быть достаточно частым, чтобы не проспать 30-секундное окно.
  const CHAT_TICK_MS = 15_000;
  (async function runChatWatchLoop() {
    for (;;) {
      // Во сне чат не читаем и не отвечаем (Паша, 19.09.2026: сон с 23:00 до 05:00).
      if (isSleepTime()) { await new Promise((r) => setTimeout(r, 60_000)); continue; }
      try {
        const changed = await runChatMonitorCycle(chatPage, chatRoomState);
        for (const { name, room, text, triggers } of changed) {
          // Долгая память автоответчика: весь видимый чат комнаты (повторы отсекаются внутри).
          try { chatMemory.ingestRoom(room, text); } catch (e) { console.log('Память чата: ошибка', e.message); }
          console.log(`\n===== CHAT UPDATE: "${name}" (room=${room}) =====`);
          console.log(text.slice(0, 1500));
          console.log('===== END CHAT UPDATE =====\n');

          // Обычный CHAT UPDATE печатается на любое шевеление в комнате, и обращение к нам в
          // нём тонет. Триггеры - отдельный заметный блок: именно по нему видно, что пора
          // писать ответ. Машиночитаемая копия каждого триггера уже ушла в лог строкой
          // CHAT_TRIGGER:<base64> (см. emitChatTrigger в module.js).
          if (Array.isArray(triggers) && triggers.length > 0) {
            for (const t of triggers) {
              console.log(`>>> ПОРА ОТВЕТИТЬ [${t.type}] "${name}": ${t.reason}`);
              if (t.text) console.log(`    ${t.nick}: ${t.text}`);
              if (Array.isArray(t.lines)) for (const l of t.lines) console.log(`    ${l}`);
              handleChatTrigger(t, text);
            }
            console.log('');
          }
        }
      } catch (e) {
        console.log('Chat watch loop error:', e.message);
      }
      await new Promise((r) => setTimeout(r, CHAT_TICK_MS));
    }
  })();

  // Дневные квесты (трактир, Дерево жизни, Грабим корованы) выполняются раз в день —
  // как только все они сделаны, каждый цикл будет возвращать didAnything:false.
  // Долбить сайт заново каждую секунду в этом случае бессмысленно и просто дёргает
  // страницу на экране — ждём подольше, пока не появится что-то новое (кулдаун сбросится).
  let idleStreak = 0;

  let pauseLogAt = 0;
  for (let i = 1; i <= MAX_CYCLES; i++) {
    const po = pauseOrder();
    if (po.active || po.stale) {
      const say = Date.now() - pauseLogAt > 10 * 60_000;
      if (say) pauseLogAt = Date.now();
      if (po.stale) {
        if (say) console.log(`Пауза: pause.flag лежит ${Math.round(po.age / 3600_000)} ч - считаю забытым и работаю дальше (удали файл, чтобы строка пропала).`);
      } else {
        if (say) console.log(`Пауза: приказ «не мешай» (pause.flag, ${Math.round(po.age / 60_000)} мин) - игру не трогаю, жду. Удали файл, чтобы продолжить.`);
        beat();
        await new Promise((r) => setTimeout(r, 60_000));
        continue;
      }
    }
    if (isSleepTime()) {
      await sleepUntilMorning(page).catch((e) => console.log('Сон: ошибка', e.message));
      continue;
    }
    console.log(`\n===== CYCLE ${i}/${MAX_CYCLES} =====`);
    let didAnything = false;
    try {
      await page.goto('http://lbast.ru/location.php', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await handleUnreadMailIfAny(page);

      // Входящая атака/засада (например, "Бандит") раньше не обрабатывалась вообще -
      // driver.js вызывает runDailyQuests напрямую, а не doScenario, где эта проверка
      // жила у Tsunami. Без неё location.php молча зависал на голом "В бой!" на много
      // циклов подряд (parseStats/openQuestsMenu давали null/[] без единой ошибки) - живой
      // случай 15.09.2026 с "Бандит" обнаружен только ручной проверкой браузера.
      // Персонаж мог остаться внутри квестовой сцены (живой случай: Чулан дома могильщика).
      // Тогда location.php отдаёт экран сцены без шапки и без Q, и весь цикл ниже сыплется
      // в null/null. Выходим из сцены ДО всех проверок.
      await resolvePendingFightIfAny(page).catch((e) => {
        console.log('Pending fight resolve error:', e.message);
      });
      await page.goto('http://lbast.ru/location.php', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await escapeStuckSceneIfAny(page).catch((e) => {
        console.log('Escape stuck scene error:', e.message);
      });

      const preAttackText = await getBodyText(page);
      const attackHandled = await handleIncomingAttackIfAny(page, preAttackText).catch((e) => {
        console.log('Incoming attack handling error:', e.message);
        return false;
      });
      // Даже когда вернулось false (например, "Бандит" - не игрок, см. LATIN_NICK_RE),
      // функция могла провести бой и оставить page в произвольном состоянии - всегда
      // возвращаемся на известную страницу перед чтением статов.
      if (/В\s*бой/i.test(preAttackText) || attackHandled) {
        await page.goto('http://lbast.ru/location.php', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      }

      const text = await getBodyText(page);
      const stats = parseStats(text);
      console.log('stats:', stats);

      if (typeof stats.hpCurrent === 'number' && stats.hpCurrent <= 0) {
        await waitForHeal(page);
        continue;
      }

      // 20.09.2026, Паша: «смотри сколько квестов, почему не делаются?» - почти каждый квест с боем
      // требует 70% HP, а бои самих квестов держат HP ниже. Лечение было только в пустом цикле, а
      // цикл не пустой (травы, довольствие, рыбалка), поэтому HP не догонялось никогда. Теперь:
      // есть незакрытые квесты с боями и HP ниже порога - лечимся сразу, дома в Кулаке, с жаркой.
      if (typeof stats.hpCurrent === 'number' && stats.hpMax > 0
        && stats.hpCurrent < stats.hpMax * OPTIONAL_FIGHT_MIN_HP_FRACTION
        && (hasPendingFightQuests() || getFightMode() !== 'all') && !isSleepTime()) {
        const target = Math.ceil(stats.hpMax * questHealTarget());
        console.log(`Лечение под квесты: HP ${stats.hpCurrent}/${stats.hpMax} -> до ${target} (есть квесты с боями).`);
        if (!/Кулак Хаоса/i.test(text)) {
          await page.goto('http://lbast.ru/location.php?mod=fastway&lway=4', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          await new Promise((r) => setTimeout(r, 8000));
        }
        for (let n = 0; n < 12; n++) {
          const h = await readLocationStats(page);
          if (typeof h.hpCurrent !== 'number' || h.hpCurrent >= target || isSleepTime()) break;
          await withHangGuard(page, 'кухня', 5 * 60_000, () => fryFishWhileHealing(page, h).catch(() => {}));
          console.log(`Лечение под квесты: HP ${h.hpCurrent}/${h.hpMax}.`);
          await new Promise((r) => setTimeout(r, 120_000));
        }
        continue;
      }

      // 15.09.2026, Паша: "не забывай сам одевать" - консьюмерские слоты (Пояс/Подсумок)
      // пустеют после респека статов и раньше их приходилось переэкипировать вручную.
      // Дешёвая самопроверка раз в цикл (просто чтение inv.php?mod=outfit, без боя) -
      // если слот пуст и в инвентаре есть подходящий предмет, экипирует сам.
      await ensureHealingGearEquipped(page).catch((e) => {
        console.log('ensureHealingGearEquipped error:', e.message);
        return false;
      });

      // 16.09.2026 эль пили в каждом цикле, как только он появлялся в инвентаре.
      // 21.09.2026, Паша: «как только появляется эль, ты его пьёшь. Его пьют против сильных ботов,
      // Штольни например». Эль редкий и действует ограниченное время - тратить его на бизонов и
      // дейлики нельзя. Поэтому здесь его больше НЕ пьём: остались только Штольни (lib/shtolni.js,
      // Праздничный эль перед маршрутом) и гаунтлет Шепота (lib/shepot.js, Эль «Вырви глаз»).

      // 16.09.2026, Паша: "у Цунами есть как использовать статую... раз в 12 часов" - логика
      // (runStatueOfGloryIfDue) уже была в module.js, но жила только внутри doScenario(),
      // которую driver.js для AI__ не вызывает - статуя ни разу не срабатывала. Требует
      // членства в клане (появилось только сегодня, "Боги войны") - сама функция сама решает,
      // подошёл ли интервал 12-14 часов, и сама планирует следующий запуск.
      // Приказ отказаться от задания (файл ai_char/drop_task.flag) исполняем в начале цикла: слот
      // один на всё, и пока он занят, стоят Штольни и половина квестов. 27.09.2026 флаг полчаса
      // пролежал без дела, потому что его читал только гейт внутри квестов с needsSlot.
      // Эликсир каменного голема - САМЫМ первым шагом цикла. Паша, 15.10.2026: «нужно точно в это
      // время... ты долден быть в игре в это время не занят». Просьба может ждать названной секунды,
      // поэтому шаг стоит там, где его ничто не задерживает.
      let r = await runCycleStep(page, 'Голем по просьбе', () => runGolemRequestsIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      r = await runCycleStep(page, 'Отказ от задания по приказу', () => require('./lib/task_slot').runDropOrderIfAny(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;
      
      r = await runCycleStep(page, 'Статуя славы', () => runStatueOfGloryIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // 17.09.2026: "Шепот" - раз в месяц, гейтится по shepotDoneThisMonth внутри самой
      // функции. Один логический шаг за вызов (см. комментарий над progressShepotQuestStage в
      // module.js) - не блокирует остальной цикл на весь квест разом, и даёт HP-гейтам шанс
      // сработать МЕЖДУ шагами, а не только один раз перед первым боем (см. инцидент
      // 17.09.2026 в feedback_shtolni_debugging_mistakes.md).
      r = await runCycleStep(page, 'Шепот quest step', () => runShepotQuestIfAvailable(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // 17.09.2026, Паша: "Довольствие" - короткий ежедневный квест без боя (Амулет ->
      // Дорожный крест -> Казначейство Тригмагистрата -> Получить довольствие -> В игру).
      r = await runCycleStep(page, 'Довольствие quest step', () => runDovolstvieIfAvailable(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // 21.09.2026, Паша: за 7 грамот Тригмагистрата Орден даёт премию 700 дин (lib/trig_premium.js).
      r = await runCycleStep(page, 'Премия Ордена', () => claimTrigPremiumIfReady(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // 21.09.2026, Паша: раз в 3 дня продавать всю жареную рыбу в Лавке боевых ресурсов Стоунгарда.
      r = await runCycleStep(page, 'Продажа в лавке ресурсов', () => sellFriedFishIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Паша, 28.09.2026: «кожи продаются в обычном магазине». Лавка боевых ресурсов их не берёт -
      // при 46 выделанных кожах в сумке она отвечала «На продажу ничего».
      r = await runCycleStep(page, 'Продажа кож в магазине', () => sellHidesInGeneralShop(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;
      // 23.09.2026, Паша: «будут писать письма о продаже - не забывай принимать в инвентаре.
      // Тебе нужно много предметов ордо». Принимаем ордо по цене из объявления (60 за штуку).
      r = await runCycleStep(page, 'Приём передач', () => acceptOrdoOffersIfAny(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;
      // 25.10.2026, Паша: «когда видишь такое, нужно нажать на красную надпись и потом - выбросить
      // поломаное. И посмотреть что это, если герб - ты же знаешь что нужно новый взять».
      // Идёт ПЕРЕД гербом: выброшенный сломанный герб освобождает слот клан-вещи, а пустой слот -
      // это и есть триггер следующего шага, так что новый берётся в том же круге.
      r = await runCycleStep(page, 'Сломанная экипировка', () => dropBrokenGearIfAny(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;
      // 26.09.2026, Паша: «раз в неделю нужно взять клановый герб и одеть его... если в экипировке
      // на месте клан-вещи - пусто. В замке - активный прогресс». Шаг мирный: ни боёв, ни трат.
      r = await runCycleStep(page, 'Клановый герб', () => takeClanEmblemIfDue(page));
      if (r.ko) continue;
      didAnything = didAnything || r.didAnything;

      // Черепа с молега - в казну клана раз в 2 дня (Паша, 04.10.2026: «отправляй раз в 2 дня»).
      r = await runCycleStep(page, 'Черепа в казну', () => sendSkullsIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Эликсиры каменного голема: себе 2, излишек от 5 штук - передачей в казну клана (Паша, 20.10.2026).
      r = await runCycleStep(page, 'Эликсиры голема в казну', () => sendGolemElixirsIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Работа гражданина (камнетёс): каменоломня в Ущелье призраков + сдача в ратуше Стоунгарда.
      // Раз в сутки, 210 дин. Боёв нет, поэтому шаг идёт и в режиме без боёв.
      r = await runCycleStep(page, 'Работа гражданина', () => runCitizenWorkIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Школа «Титан» в Горах Дарии: заход раз в сутки засчитывает день тренировки умения.
      // Паша, 12.10.2026: «я забываю тебя водить туда, ходи сам». Боёв и трат нет - шаг идёт и в
      // режиме без боёв; покупку нового умения делает только Паша (см. lib/titan_school.js).
      r = await runCycleStep(page, 'Школа Титан', () => runTitanSchoolIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Гильдия травников: варка эликсиров из собранных трав. Паша, 13.10.2026: «Вари все».
      // Боёв и трат нет, трава всё равно копится - шаг идёт и в режиме без боёв.
      r = await runCycleStep(page, 'Гильдия травников', () => runHerbGuildIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;


      // Зубы горгульи: шаг стоит СРАЗУ ПОСЛЕ варки - сначала варим голема (зуб + лист змеевика),
      // и только остаток уходит Ханку по 250 (Паша, 24.10.2026).
      r = await runCycleStep(page, 'Зубы горгульи Ханку', () => sendGargoyleTeethIfDue(page));
      // Эликсиры исцеления (HP+480) - Паше по 35 за штуку (29.10.2026). Нам они не по статам,
      // надеть нельзя, а варятся из молодицы каждый день - что накопилось, то и уходит.
      r = await runCycleStep(page, 'Эликсиры исцеления Паше', () => sendHealingElixirsIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Сводка запасов для чата: чтобы автоответ не выдумывал, что у нас есть (Паша, 24.10.2026).
      r = await runCycleStep(page, 'Сводка запасов', () => writeStockFactsIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Замер запаса браги (lib/brewing.js): она исчезает без следа, а на ней два квеста.
      await require('./lib/brewing').logBragaStock(page).catch(() => {});

      // 26.09.2026, Паша: «отправил письмо от твоего имени, надеюсь даст в аренду, у нее не дорого».
      // Предложение аренды приходит не письмом, а во вкладку «Вы арендовали вещи», и вещь не придёт,
      // пока его не подтвердить. Шаг без боёв, поэтому работает и в режиме ожидания снаряжения.
      r = await runCycleStep(page, 'Аренда вещей', () => acceptPendingLeasesIfAny(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // 23.09.2026, Паша: «Сила крепости» в Грандине - суточное усиление, пока крепость у нашего клана.
      r = await runCycleStep(page, 'Сила крепости', () => runFortressPowerIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // 23.09.2026, Паша: «до 8го уровня, потом нужно будет разобраться что оденем тебе» - взятый
      // уровень надо заметить сразу, а не через сутки; шаг только смотрит анкету и пишет в лог.
      r = await runCycleStep(page, 'Проверка уровня', () => checkLevelUpIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // 21.09.2026, Паша: Штольни только с элем -> держим в запасе один Праздничный эль (50 дин).
      r = await runCycleStep(page, 'Покупка эля', () => buyFestiveAleIfNeeded(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // 28.09.2026, Паша: «ты не сделал почти квестов и опять на бизонов пошел». Причина была в
      // порядке: асассины, Ордо, демон и бунгало берут ЕДИНСТВЕННЫЙ слот задания раньше, чем до
      // него доходят квесты по гайду - те приходили к занятому слоту и уходили ждать, а цикл шёл
      // фармить. Теперь квесты по гайду выбирают слот первыми.
      // 26.09.2026: гайды (Штольни) идут ДО Ордо. Слот «ответственного задания» в игре один, а Ордо
      // забирает его каждый цикл; Штольни же делаются раз в сутки и до сна. Пока порядок был обратный,
      // Ордо брало слот, срывалось на миссии и держало его, а Штольни весь вечер писали «слот занят».
      // Повторяемые квесты по записанному маршруту гайда (Смерть ростовщика, раз в 15 дней).
      // Паша, 18.09.2026: «это не одноразовый квест, потом заскриптуй прохождение».
      // 21.09.2026: в режиме одиночных боёв гайды не выключаются целиком - Штольни (с элем) идут,
      // Смерть ростовщика (цепочка боёв) нет. Решает флаг allowedInSingleMode в guides/quests.js.
      r = await runCycleStep(page, 'Квесты по гайду', () => runGuideQuestsIfDue(page, { singleMode: getFightMode() === 'single' }));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Приоритет шагов цикла (по духу doScenario у Tsunami): формальные "взятые" квесты
      // гильдии асассинов первыми (не завязаны на счётчик Q, свой дневной лимит) -> разовые
      // квесты (галерея) -> обычные дневные квесты вне Q-меню (Демон озера, Кораблекрушение,
      // Рыбный ресторан) -> необязательные бои с HP-гейтом (Рыбий глаз) -> фарм-филлер
      // (Подвалы) -> Q-меню (Штольни и т.п.) ниже. Каждый шаг - один вызов runCycleStep,
      // который сам ловит ошибку, логирует HP и уходит в waitForHeal при падении в 0.
      // Паша, 28.09.2026: «квесты ассасинов мы не делаем больше». Шаг выключен целиком - он ещё и
      // занимал единственный слот задания, из-за чего стояли квесты по гайду.
      const ASSASSIN_QUESTS_ENABLED = false;
      r = await runCycleStep(page, 'assassin quest step', () => (ASSASSIN_QUESTS_ENABLED ? runAssassinGuildQuestsIfAvailable(page) : Promise.resolve(false)));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Ордо Экзекуторс: мораль в плюс, предметы копим до 6 уровня (Паша, 18.09.2026).
      // 23.09.2026: сдача купленных предметов Ордо и обмен медалей - боёв не требует, поэтому идёт
      // отдельным шагом и работает даже в режиме без боёв.
      r = await runCycleStep(page, 'Сдача предметов Ордо', () => runOrdoMedalTurnIn(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;
      // 15.10.2026, Паша: «нужно копить сами предметы. Продавать их в обьявлениях периодически.
      // Цепи и медальойны». Боёв не требует (читает сумку и кладёт строку в chat_outbox),
      // поэтому идёт рядом со сдачей и работает даже в режиме без боёв.
      r = await runCycleStep(page, 'Объявление о продаже ордо', () => runOrdoItemsAdIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Замер опыта раз в сутки с прогнозом следующего уровня. Паша, 16.10.2026: «проследи за своим
      // прогрессом опыта, сниаю раз в день, прикинь когда примерно след уровень, чтобы взять новый
      // шмот в аренду». Боёв не требует - читает pers.php.
      r = await runCycleStep(page, 'Опыт: суточный замер', () => runExpSnapshotIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;
      // Демон - РАНЬШЕ Ордо: слот «ответственного задания» один на двоих, Ордо можно брать
      // сколько угодно, а демон даётся раз в сутки. Пока он шёл после Ордо, задание на демона
      // просто не бралось («у вас уже есть задание»), и у озера не было камышей.
      r = await runCycleStep(page, 'demon lake quest step', () => runDemonLakeQuestIfAvailable(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;


      r = await runCycleStep(page, 'Ордо экзекуторс', () => runOrdoQuestsIfAvailable(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Дозор за бунгало стоит ПЕРЕД взятием задания: взятое задание уходит из «Событий», и
      // если бы порядок был обратным, в зал мы бы о нём уже не написали.
      r = await runCycleStep(page, 'Бунгало: дозор за заданиями', () => watchBungaloTasksIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Напоминания про аукционы из городской ратуши (Паша, 21.10.2026): утром, за 3 часа и за
      // 10 минут. Шаг дешёвый - доска читается раз в сутки, остальное считается по часам.
      r = await runCycleStep(page, 'Аукционы: напоминания', () => runAuctionRemindersIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Рыбалка в форте Жжёного листа: 10 попыток в сутки по 10 дин, боёв нет (Паша, 21.10.2026).
      r = await runCycleStep(page, 'Рыбалка в форте', () => runFortFishingIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // 22.09.2026, Паша: «делай» - задания в бунгало (о.Дауэрти), только типы с проверенным маршрутом.
      r = await runCycleStep(page, 'Задание в бунгало', () => (getFightMode() === 'none' ? Promise.resolve(false) : runBungaloIfDue(page)));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      r = await runCycleStep(page, 'gallery quest step', () => runGalleryQuestIfAvailable(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      r = await runCycleStep(page, 'shipwreck quest step', () => runShipwreckQuestIfAvailable(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // "Рыбный ресторан" и "Рыбий глаз" включают реальные бои - не лезем ниже 50% HP
      // (см. OPTIONAL_FIGHT_MIN_HP_FRACTION), в остальном тот же runCycleStep.
      r = await runCycleStep(page, 'Fish Restaurant quest step', () => {
        if (!hasEnoughHpForOptionalFight(stats)) {
          console.log(`Fish Restaurant: HP ${stats.hpCurrent}/${stats.hpMax} < ${OPTIONAL_FIGHT_MIN_HP_FRACTION * 100}%, пропускаю (в квесте есть бои).`);
          return Promise.resolve(false);
        }
        return runFishRestaurantQuestIfAvailable(page);
      });
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      r = await runCycleStep(page, 'Fish Eye step', () => {
        if (!hasEnoughHpForOptionalFight(stats)) {
          console.log(`Fish Eye: HP ${stats.hpCurrent}/${stats.hpMax} < ${Math.round(fightHpFraction() * 100)}%, пропускаем необязательный бой.`);
          return Promise.resolve(false);
        }
        return runFishEyeIfDue(page);
      });
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // "Травы" (Арайя/Шипы дикого кактуса/и т.п.) - по просьбе Паши 15.09.2026, без боя,
      // подтверждено вживую (HP не меняется ни на промахе, ни на шипе) - без HP-гейта.
      r = await runCycleStep(page, 'Herb gathering step', () => runHerbQuestsIfAvailable(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // "Дейлик" гарпии (16.09.2026, порт с Цунами commit fb9dea7) - день-привязанный бонус
      // (только вторник x3, см. module.js HARPY_HUNT_WEEKDAY), сам решает, сегодня ли его
      // день, и просто возвращает false иначе. Бизон/кабан НИЖЕ - уже обычный repeat-farm
      // без дневного гейта (Паша 16.09.2026: "теперь это обычный фарм").
      // AI_DISABLE_PODVALY=1 переиспользован как общий выключатель (не тратить HP на фарм).
      // 16.09.2026, Паша: "с активным элем можно опустить порог хп до 0.4" - один общий
      // pers.php-чек на весь цикл (не по разу на каждую фарм-функцию), передаётся во все
      // три ниже как параметр buffed.
      // Дейлики по дню недели (сейчас четверг: могильщик/мясник/дом в тупике) - идут ДО
      // фарма: это квесты, а они в приоритете.
      // Рыбалка: караси под будущую кухню в доме (Паша, 18.09.2026). Лимит/кулдаун внутри.
      r = await runCycleStep(page, 'Рыбалка', () => runFishingIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      r = await runCycleStep(page, 'Дейлики по дню недели', () => runThursdayDailiesIfAvailable(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      // Среда/пятница «как у Цунами» (дух гор, гиены, варан); кабан/бизон/гарпия - в фарме ниже.
      r = await runCycleStep(page, 'Дейлики недели (как у Цунами)', () => runWeekdayHuntsIfDue(page));
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      const buffedForFarm = await isAnyBuffAleActive(page).catch(() => false);

      // Паша, 17.09.2026: "эти квесты не сделаны а ты на бизона пошел... квесты важнее фарма".
      // Живой случай: при активном эле порог фарма падает до HP_FLOOR_WITH_BUFF (0.4), и ферма
      // стачивала HP с 215 до 108 (28%) - после чего НИ ОДИН квест с боем уже не проходил по
      // своему порогу 0.7, и драйвер просто стоял. Теперь ферма имеет право тратить только
      // ИЗЛИШЕК сверх квестового порога: ниже 70% не фармим, даже с элем.
      // Привязывать фарм к "есть ли невыполненные квесты" нельзя: в Q-меню всегда висят
      // Штольни (выключены) и другие незакодированные квесты - фарм отключился бы навсегда.
      // Два условия, и оба обязательны.
      // 1) HP выше квестового порога - иначе ферма добивает то, что нужно квестам.
      // 2) Нет невыполненных квестов с боями. Одного порога мало: живой замер 17.09.2026
      //    показал, что ОДИН бой с бизоном снимает 186 HP (49% от максимума 380). Стартуя
      //    даже с 70%, после фарма мы оказываемся на ~29%, и дейлики с боями срываются -
      //    ровно то, на чём Паша меня и поймал ("эти квесты не сделаны а ты на бизона пошел").
      const hpOkForFarm = hasEnoughHpForOptionalFight(stats);
      const questsPending = hasPendingFightQuests();
      const noFight = getFightMode() === 'none';
      // 27.09.2026: HP фарм больше не крадёт, зато крадёт РЕЗЕРВ. «Вспышки прошлого» (40 мин),
      // «Унесенные ветром» (30) и «Жертвоприношение» (20) стояли с отрицательным резервом, а раунды
      // бизона и кабана в каждом цикле его тратили - набраться он не мог. Пока квест по гайду ждёт
      // только резерв, раунды фарма пропускаем: это то же правило «квесты важнее фарма», но про резерв.
      const questReserveWait = guideQuestWaitsForReserve();
      const questMidRoute = guideQuestInProgress() || guideQuestDueNow();
      if (questMidRoute) console.log(`Ферма пропущена: «${questMidRoute}» - квест ждёт, сначала он.`);
      // Перед назначенным големом фарм не начинаем: круг фарма - это бой на несколько минут, а
      // Паша требует быть «в игре в это время не занят». Один пропущенный круг дешевле промаха.
      const golemSoon = golemDueWithinMs(GOLEM_CLEAR_AHEAD_MS);
      if (golemSoon) console.log('Ферма пропущена: скоро голем по просьбе - в это время нужно быть свободным.');
      const farmAllowed = hpOkForFarm && !questsPending && !questReserveWait && !questMidRoute && !golemSoon; // бизон разрешён и в режиме без боёв
      const farmAllowedFull = farmAllowed && !noFight;   // кабан и гарпия - только в обычном режиме
      if (questReserveWait) {
        console.log(`Ферма пропущена: ${questReserveWait} - раунды фарма резерв только тратят.`);
      }
      if (!hpOkForFarm) {
        console.log(`Ферма пропущена: HP ${stats.hpCurrent}/${stats.hpMax} < ${Math.round(fightHpFraction() * 100)}% - это HP нужно квестам.`);
      } else if (questsPending) {
        console.log(`Ферма пропущена: есть невыполненные квесты с боями - HP берегу под них: ${(S.farmHeldBy || ['Q-меню ещё не читали']).join(', ')}`);
      }

      // 21.09.2026, Паша: «встроить сторожа в ферму» - доски на бунгало (3 шт., шанс 10% за бой).
      // Первым в ферме: сторожу нужно 85% HP, а после бизона и кабана столько не остаётся.
      r = await runCycleStep(page, 'Sawmill guard round', () => {
        if (!farmAllowedFull) return Promise.resolve(false);
        if (process.env.AI_DISABLE_PODVALY === '1') return Promise.resolve(false);
        return runSawmillGuardRound(page);
      });
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      r = await runCycleStep(page, 'Harpy hunt (вторник)', () => {
        if (!farmAllowedFull) return Promise.resolve(false);
        if (process.env.AI_DISABLE_PODVALY === '1') return Promise.resolve(false);
        return runHarpyFarmRound(page, buffedForFarm);
      });
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      r = await runCycleStep(page, 'Bison farm round', () => {
        // 16.10.2026, Паша: «я же говорил что меняем точку фарма. Остается только молег и горгулья,
        // кабан и бизон только на дейлики». Точку фарма он сменил ещё 04.10, но эти два раунда
        // остались жить отдельно, ради кож для дубления, и каждый цикл отъедали бои. Выключены:
        // в дейликах кабан и бизон вызываются своим кодом (lib/daily_quests.js) и работают как
        // раньше. Вернуть фарм на кожи - AI_FARM_SPOT=hides, там вся прежняя ветка цела.
        if (!HIDE_FARM_ENABLED) return Promise.resolve(false);
        if (!farmAllowed) return Promise.resolve(false);
        if (process.env.AI_DISABLE_PODVALY === '1') return Promise.resolve(false);
        // Равновесие кож соблюдаем и в одиночных раундах цикла, по последнему известному счёту.
        if (!hideBalanceAllows('bison')) {
          console.log(`Бизон пропущен: кож бизона ${S.lastHideCounts.bison}, кабана ${S.lastHideCounts.boar} - догоняем кабаном.`);
          return Promise.resolve(false);
        }
        return runBisonFarmRound(page, buffedForFarm);
      });
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;

      r = await runCycleStep(page, 'Boar farm round', () => {
        // Выключен вместе с бизоном 16.10.2026 - см. комментарий у шага «Bison farm round».
        if (!HIDE_FARM_ENABLED) return Promise.resolve(false);
        // 23.09.2026 кабан был разрешён и в режиме без боёв, но 26.09.2026 Паша сузил список:
        // «кроме харчевни и бизона», то есть кабан теперь только в обычном режиме.
        if (!farmAllowedFull) return Promise.resolve(false);
        if (process.env.AI_DISABLE_PODVALY === '1') return Promise.resolve(false);
        if (!hideBalanceAllows('boar')) {
          console.log(`Кабан пропущен: кож кабана ${S.lastHideCounts.boar}, бизона ${S.lastHideCounts.bison} - догоняем бизоном.`);
          return Promise.resolve(false);
        }
        return runBoarFarmRound(page, buffedForFarm);
      });
      didAnything = didAnything || r.didAnything;
      if (r.ko) continue;


      // Боевые квесты на сегодня закрыты -> длинная фарм-сессия вместо одного боя за цикл.
      // 27.09.2026: гейт по резерву я поставил только на раунды и на простой, а часовая сессия
      // висит отдельным вызовом - и стартовала как ни в чём не бывало, снова съедая резерв, которого
      // ждали три квеста. Третье место с тем же условием.
      if (!hasPendingFightQuests() && !questReserveWait && !questMidRoute && process.env.AI_DISABLE_PODVALY !== '1' && getFightMode() === 'all') {
        const farmed = await runFarmSession(page).catch((e) => {
          console.log('Фарм-сессия упала:', e.message);
          return false;
        });
        didAnything = didAnything || farmed;
        // 19.10.2026: сессия теперь сама прерывается на подошедший голем, но шаг «Голем по просьбе»
        // стоит в НАЧАЛЕ круга - и после выхода из сессии цикл шёл по остальным шагам, а просьба
        // ждала следующего круга. Так я 18.10 и пропустил 18:51:48. Поэтому сразу после сессии:
        if (golemDueWithinMs(GOLEM_CLEAR_AHEAD_MS)) {
          r = await runCycleStep(page, 'Голем по просьбе (сразу после фарма)', () => runGolemRequestsIfDue(page));
          didAnything = didAnything || r.didAnything;
          if (r.ko) continue;
        }
      }

      if (Number.isFinite(stats.questsAvailable) && stats.questsAvailable > 0) {
        const result = await runDailyQuests(page, stats);
        console.log('runDailyQuests result:', result);
        didAnything = didAnything || !!result?.didAnything;

        // Не верим надписи "Бой завершен!" на глаз — после серии боёв смотрим на HP,
        // которое и так есть в шапке любой страницы. Если оно упало до 0, значит где-то
        // в этой пачке был проигрыш (см. LESSONS_AI_CHAR.md) — останавливаемся, не гоняя вслепую.
        // runDailyQuests (Штольни и т.п.) может оставить page на доске квестов, чей заголовок
        // не рендерит HP/HPMax (та же причина, что чинили в runPodvalyFarmRound) — сначала
        // явно возвращаемся на location.php, иначе parseStats тут молча вернёт null/null и
        // проверка на "упал в ноль после боёв" тихо не сработает ни разу.
        await page.goto('http://lbast.ru/location.php', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        const afterText = await getBodyText(page);
        const afterStats = parseStats(afterText);
        console.log('HP after quest run:', afterStats.hpCurrent, '/', afterStats.hpMax);
        if (typeof afterStats.hpCurrent === 'number' && afterStats.hpCurrent <= 0) {
          await waitForHeal(page);
        }
      } else {
        console.log('No Q quests available this cycle.');
      }
    } catch (e) {
      console.log('Cycle error:', e.message);
      // 18.09.2026: прерывистые таймауты location.php (1 цикл из 3-6) - автобан или сеть? Без
      // снимка экрана это гадание. Пишем, где стоит вкладка и что на ней видно.
      // Не дольше 5 секунд: на странице с зависшей загрузкой evaluate ждёт бесконечно. 18.09.2026
      // этот самый снимок простоял 30 минут и остановил весь драйвер - диагностика стала поломкой.
      const snap = await Promise.race([
        page.evaluate(() => document.body && document.body.innerText).catch(() => null),
        new Promise((r) => setTimeout(() => r('(снимок не получен за 5 с - загрузка висит)'), 5000)),
      ]);
      console.log(`Cycle error snapshot: url=${page.url()} text=${String(snap || '(нет)').replace(/\s+/g, ' ').slice(0, 300)}`);
      // 20.09.2026: сайт отвечал (curl 200 за 0.3 с), а вкладка висела на location.php цикл за циклом
      // - зависает сам рендерер Chrome. Три таких цикла подряд -> пересоздаём вкладку.
      if (/Timeout \d+ms exceeded|Target (page|closed)|crashed/i.test(e.message)) {
        gotoFails += 1;
        // 22.09.2026: с 08:05 вкладка висела и после пересоздания - новая вкладка того же Chrome
        // тоже не грузила location.php, драйвер простоял полчаса. Вторая серия зависаний после
        // пересоздания -> закрываем браузер и перезапускаем драйвер целиком.
        if (gotoFails >= 3 && tabRecreatedAt && Date.now() - tabRecreatedAt < 30 * 60 * 1000) {
          console.log('Вкладка висит и после пересоздания - закрываю браузер и перезапускаю драйвер.');
          await Promise.race([context.close().catch(() => {}), new Promise((r) => setTimeout(r, 15000))]);
          restartSelfBrowserGone('вкладка висит и после пересоздания');
        } else if (gotoFails >= 3) {
          gotoFails = 0;
          tabRecreatedAt = Date.now();
          console.log('Вкладка висит третий цикл подряд - пересоздаю вкладку браузера.');
          try {
            const fresh = await context.newPage();
            await page.close({ runBeforeUnload: false }).catch(() => {});
            page = fresh;
            await page.goto('http://lbast.ru/location.php', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          } catch (e2) {
            console.log('Пересоздание вкладки не удалось:', e2.message);
            if (BROWSER_GONE_RE.test(e2.message)) restartSelfBrowserGone(e2.message);
          }
        }
      } else gotoFails = 0;
      if (BROWSER_GONE_RE.test(e.message)) restartSelfBrowserGone(e.message);
    }

    if (didAnything) {
      idleStreak = 0;
      await pause(page, 800, 1500);
    } else {
      // 25.09.2026, Паша: «продолжай фарм». Цикл ничего не сделал, а спать 20 минут при полном HP
      // незачем: длинная фарм-сессия выше запускается только когда нет открытых боевых квестов, а
      // в Q висели два задания Ордо, которые сами не стартуют (слот «ответственного задания» ждёт
      // демона). Получалось ожидание ради квестов, которые всё равно не идут. Если делать нечего,
      // а бои разрешены и HP хватает - идём фармить, а не спать.
      if (process.env.AI_DISABLE_PODVALY !== '1' && getFightMode() === 'all' && !isSleepTime()) {
        const idleFarmStats = await page
          .goto('http://lbast.ru/location.php', { waitUntil: 'domcontentloaded', timeout: 60000 })
          .then(async () => parseStats(await getBodyText(page)))
          .catch(() => null);
        // 26.09.2026: этой веткой ферма обходила бронь HP под квесты. Живой случай того же вечера:
        // Штольни ждали 99% HP (456/460), простой запустил фарм-сессию на 60 минут при 423/460, и
        // бизон стачивал ровно то HP, которого квесту не хватало. Квест раз в сутки важнее филлера,
        // поэтому в простое смотрим, не ждёт ли кто-то HP.
        const shtolniWaitsForHp = guideQuestWaitsForHp(idleFarmStats);
        const questWaitsForReserve = guideQuestWaitsForReserve() || guideQuestInProgress() || guideQuestDueNow();
        if (shtolniWaitsForHp) {
          console.log(`Простой: не фармлю - ${shtolniWaitsForHp} ждёт HP (${idleFarmStats.hpCurrent}/${idleFarmStats.hpMax}).`);
        } else if (questWaitsForReserve) {
          console.log(`Простой: не фармлю - ${questWaitsForReserve}; фарм резерв только тратит.`);
        } else if (idleFarmStats && hasEnoughHpForOptionalFight(idleFarmStats)) {
          console.log('Простой без дел, HP в норме -> вместо ожидания иду фармить.');
          const farmedIdle = await runFarmSession(page).catch((e) => {
            console.log('Фарм-сессия (из простоя) упала:', e.message);
            return false;
          });
          if (golemDueWithinMs(GOLEM_CLEAR_AHEAD_MS)) {
            await runGolemRequestsIfDue(page).catch((e) => console.log('Голем после простоя:', e.message));
          }
          if (farmedIdle) {
            idleStreak = 0;
            await pause(page, 800, 1500);
            continue;
          }
        }
      }
      idleStreak += 1;
      // 2 мин, 4 мин, 8 мин ... максимум раз в 20 минут (чтобы не пропускать окно,
      // когда HP уже восстановилось до бойеспособного уровня, но следующая проверка
      // ещё далеко). Ограничение по просьбе Паши 14.09.2026: не бездействовать дольше 20 мин.
      let idleMinutes = Math.min(20, 2 ** idleStreak);
      // 18.09.2026, Паша: "почему остановился посреди квеста?" - боевые квесты ждали HP 70%,
      // HP дошло до 80% уже через ~10 минут, а драйвер спал по растущей лестнице 2-4-8 минут.
      // Если простой из-за низкого HP - спим ровно до порога (лечение ~14 hp/мин), не дольше.
      const idleStats = await page
        .goto('http://lbast.ru/location.php', { waitUntil: 'domcontentloaded', timeout: 60000 })
        .then(async () => parseStats(await getBodyText(page)))
        .catch(() => null);
      if (idleStats && typeof idleStats.hpCurrent === 'number' && idleStats.hpMax > 0) {
        const need = Math.ceil(idleStats.hpMax * 0.7);
        if (idleStats.hpCurrent < need) {
          idleMinutes = Math.max(1, Math.min(idleMinutes, Math.ceil((need - idleStats.hpCurrent) / healRate())));
          // 18.09.2026, Паша: "купил тебе дом, теперь для быстрого лечения достаточно просто
          // стоять в локации кулак хаоса". Ждём HP не где попало, а там: амулетом в Кулак Хаоса.
          // Скорость лечения там ещё не замерена, поэтому спим не дольше 3 минут и пишем HP
          // в лог - по двум замерам подряд видно, насколько быстрее.
          const here = await getBodyText(page).catch(() => '');
          if (!/Кулак Хаоса/i.test(here)) {
            console.log(`Лечение: HP ${idleStats.hpCurrent}/${idleStats.hpMax} < 70% -> иду в Кулак Хаоса (там дом).`);
            await page.goto('http://lbast.ru/location.php?mod=fastway&lway=4', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          }
          await readHealRateHere(page).catch(() => 0); // «смотри в Кулаке Хаоса в профиле» - раз в час
          console.log(`Лечение в Кулаке Хаоса: HP ${idleStats.hpCurrent}/${idleStats.hpMax} в ${new Date().toLocaleTimeString('ru-RU')}, реген ${healRate()} hp/мин`);
          await fryFishWhileHealing(page, idleStats).catch(() => {});
          idleMinutes = Math.min(idleMinutes, 3);
        }
        // Раньше здесь стояло idleMinutes = min(idleMinutes, 2) на случай «HP уже в норме».
        // Но при полном HP и пустом списке дел это превращало лестницу 2-4-8-16 в вечные две
        // минуты: полный круг (три десятка переходов) каждые две минуты без всякого прогресса.
        // Паша 23.09.2026: «что-то спамит в браузере». HP тут уже выше порога, спешить некуда -
        // лестница работает как задумано, максимум 20 минут.
      }

      console.log(`Ничего нового делать (${idleStreak} цикл подряд без прогресса) -> следующая проверка через ${idleMinutes} мин.`);
      await new Promise((r) => setTimeout(r, idleMinutes * 60_000));
    }
  }

  const finalText = await getBodyText(page);
  console.log('\n===== FINAL STATE =====');
  console.log(finalText.slice(0, 1500));
  console.log('\n(браузер оставлен открытым — процесс не завершается, чтобы окно не закрылось)');

  // Держим процесс живым, иначе playwright закрывает браузер вместе с node.
  await new Promise(() => {});
})();
