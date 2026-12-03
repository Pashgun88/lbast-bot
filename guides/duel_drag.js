// Кулачный поединок с орком Драгом («Пиратский рейд, ч.3», трактир «Рыбий глаз»).
// Вся серия раундов -- за ОДНО открытие сцены: каждое новое «Продолжить квест» само двигает раунд
// (18.11.2026 экраны чередовались между открытиями). Выбор по совету Джессиель перед боем:
// «не лезь в размены и ближний бой, не перекрывайся, не принимай на блок, держи его на дистанции,
// двигайся на ногах. Упадешь, не вставай». Незнакомый выбор -- стоп и печать экрана.
const { chromium } = require('playwright');
const path = require('path');
const { getBodyText, links, sceneLinks, goto, browserLaunchArgs } = require('./lib');

const PREFER = [
  /^Не вставать/i,
  /уклон|отступ|отскоч|сместит|в сторону|дистанц|на ногах|двигат|отойти|кружить|разорвать/i,
  /^Ждать атаки/i,
  /^Далее$/i,
];
const AVOID = /блок|клинч|размен|сблизит|обмен|Встать/i;

(async () => {
  const ctx = await chromium.launchPersistentContext(path.join(__dirname, '..', 'chrome-profile'), { headless: false, viewport: null, args: await browserLaunchArgs() });
  const page = ctx.pages()[0] || (await ctx.newPage());
  try {
    await goto(page, 'location.php');
    let l = await links(page);
    const cont = l.find((x) => /^Продолжить квест$/i.test(x.t));
    if (cont) await goto(page, cont.h);
    for (let n = 0; n < 40; n++) {
      const t = (await getBodyText(page)).replace(/\n\s*\n+/g, '\n');
      l = await links(page);
      const scene = sceneLinks(l);
      console.log(`\n== РАУНД ${n} ==\n${t.slice(0, 900)}\nSCENE: ${scene.map((x) => x.t).join(' | ')}`);
      if (/Задание (завершено|провалено)/i.test(t) || scene.some((x) => /^(Амулет|Конь)$/i.test(x.t))) break;
      if (scene.some((x) => /^В бой!?$/i.test(x.t))) { console.log('СТОП: обычный бой'); break; }
      let pick = null;
      for (const re of PREFER) {
        pick = scene.find((x) => re.test(x.t.replace(/^[-\s]+/, '')) && !AVOID.test(x.t));
        if (pick) break;
      }
      if (!pick && scene.length === 1 && !AVOID.test(scene[0].t)) pick = scene[0];
      if (!pick) { console.log('СТОП: незнакомый выбор'); break; }
      console.log(`выбор: ${pick.t}`);
      await goto(page, pick.h);
    }
  } finally {
    await ctx.close();
  }
})();
