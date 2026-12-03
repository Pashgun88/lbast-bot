// Поручение «Водка» (Паша, 27.11.2026): маршрут guides/vodka.steps до Театра в Столице, а дальше
// спектакль по кругу: «Купить билет» -> «Далее» до «Уйти» -> «Уйти» -> «Войти в театр».
// Паша: «квест выполняется столько раз, пока хватит резервов» и «только с 13:00 по 13:20 и с 19:00
// по 19:20» (так и написано в театре: «Театр работает дважды в день ... Цена билета: 10 дин»).
// Запускает кнопка «Водка» в Telegram (manager_bot.js): менеджер гасит сценарий (профиль Chrome
// один), запускает это, потом поднимает сценарий обратно.
//   node guides/vodka_run.js
// Код выхода: 0 -- был хотя бы один спектакль, 2 -- маршрут встал или театр не открылся.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { browserLaunchArgs, getBodyText, links, goto, sleep, norm } = require('./lib');
const { runGuide } = require('./guide_run');
const { fightLoop } = require('./fight_standalone');
const { resetToQuestMenu, clickInfoForQuest } = require('./qmenu_standalone');

const FILE = path.join(__dirname, 'vodka.steps');
// Окна театра по местному времени, минуты от полуночи [начало, конец).
const WINDOWS = [[13 * 60, 13 * 60 + 20], [19 * 60, 19 * 60 + 20]];

function minutesNow() {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
}
function inWindow() {
  const m = minutesNow();
  return WINDOWS.some(([a, b]) => m >= a && m < b);
}
// Сколько мс до открытия ближайшего окна (0 -- уже открыто).
function msUntilWindow() {
  const m = minutesNow();
  if (inWindow()) return 0;
  const next = WINDOWS.map(([a]) => (a > m ? a - m : a + 1440 - m)).sort((x, y) => x - y)[0];
  return Math.round(next * 60000);
}

async function readReserve(page) {
  const t = await getBodyText(page);
  const m = t.match(/\(\s*-?\d+\s*\/\s*\d+\s*\)\s*\((-?\d+)\)/);
  return m ? Number(m[1]) : null;
}

const find = (l, re) => l.find((x) => re.test(norm(x.t)));

async function show(page, tag) {
  const t = await getBodyText(page);
  const l = await links(page);
  console.log(`\n== ${tag} [${new Date().toLocaleTimeString('ru-RU')}] ==\n`
    + t.replace(/\n\s*\n+/g, '\n').slice(0, 600) + '\nLINKS: ' + l.map((x) => x.t).join(' | '));
  return { t, l };
}

// Один спектакль. Начинается на экране театра с «Купить билет». -> true, если досмотрели.
async function watchPlay(page) {
  let { t, l } = await show(page, 'ТЕАТР');
  const buy = find(l, /^купить билет/);
  if (!buy) return { ok: false, why: 'нет «Купить билет»', t };
  await goto(page, buy.h);
  for (let k = 0; k < 25; k++) {
    ({ t, l } = await show(page, `СПЕКТАКЛЬ ${k}`));
    if (/отдохнуть\s+еще\s+\d+/i.test(t)) return { ok: false, why: 'резерв кончился', t };
    const next = find(l, /^далее$/);
    if (next) { await goto(page, next.h); continue; }
    const leave = find(l, /^уйти$/);
    if (leave) {
      // Водка выпадает не каждый раз: на выходе «пьяный гоблин ... вручает вам бутылку театральной
      // водки» (27.11.2026: 1 бутылка за 6 спектаклей).
      const vodka = /вручает вам бутылку/i.test(t);
      await goto(page, leave.h);
      return { ok: true, vodka, t };
    }
    return { ok: false, why: 'ни «Далее», ни «Уйти»', t };
  }
  return { ok: false, why: 'спектакль не кончился за 25 экранов', t };
}

(async () => {
  let plays = 0;
  let bottles = 0;
  let why = '';
  const ctx = await chromium.launchPersistentContext(path.join(__dirname, '..', 'chrome-profile'), {
    headless: false,
    viewport: null,
    args: await browserLaunchArgs(),
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  try {
    await goto(page, 'location.php');
    let l = await links(page);
    // Уже у театра (или внутри) -- дорогу не проходим.
    const atTheatre = find(l, /^войти в театр/) || find(l, /^купить билет/);
    if (!atTheatre) {
      try { fs.unlinkSync(FILE + '.progress'); } catch (e) { /* нет */ }
      const r = await runGuide(page, FILE, 0, { fightLoop, resetToQuestMenu, clickInfoForQuest });
      console.log('VODKA ROUTE', JSON.stringify(r));
      try { fs.unlinkSync(FILE + '.progress'); } catch (e) { /* нет */ }
      if (r.status !== 'done') throw new Error(`маршрут встал: ${r.status} на шаге ${r.index}`);
    } else {
      console.log('VODKA: уже у театра, дорогу пропускаю.');
      const enter = find(l, /^войти в театр/);
      if (enter) await goto(page, enter.h);
    }

    // Пришли раньше открытия -- ждём окна (менеджер запускает за несколько минут до него).
    const wait = msUntilWindow();
    if (wait > 0) {
      if (wait > 20 * 60000) throw new Error(`театр закрыт, до открытия ${Math.round(wait / 60000)} мин`);
      console.log(`VODKA: театр откроется через ${Math.round(wait / 60000)} мин, жду.`);
      await sleep(wait + 5000);
      await goto(page, 'location.php');
      l = await links(page);
      const enter = find(l, /^войти в театр/);
      if (enter) await goto(page, enter.h);
    }

    for (let n = 0; n < 200; n++) {
      if (!inWindow()) { why = 'окно театра закрылось'; break; }
      const res = await watchPlay(page);
      if (!res.ok) { why = res.why; break; }
      plays++;
      if (res.vodka) bottles++;
      await sleep(1000);
      await goto(page, 'location.php');
      const reserve = await readReserve(page);
      console.log(`VODKA: спектакль ${plays} досмотрен${res.vodka ? ' -- ВОДКА!' : ''}, резерв ${reserve ?? '?'}`);
      if (reserve !== null && reserve <= 0) { why = 'резерв 0'; break; }
      l = await links(page);
      const enter = find(l, /^войти в театр/);
      if (!enter) { why = 'нет «Войти в театр» после выхода'; break; }
      await goto(page, enter.h);
    }
  } catch (e) {
    why = String(e.message).split('\n')[0];
  } finally {
    console.log(`VODKA RESULT спектаклей ${plays}, водки ${bottles}, стоп: ${why}`);
    await ctx.close().catch(() => {});
  }
  process.exit(plays > 0 ? 0 : 2);
})();
