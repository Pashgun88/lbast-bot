// Самописец сцены для записи .steps: node guides/walk_scene.js [вход] [клик ...]
// Открывает location.php, жмёт «вход» (если задан и виден), потом заданные клики по порядку, а дальше
// сам жмёт ЕДИНСТВЕННУЮ ссылку сцены, печатая каждый экран. Останавливается на выборе (2+ ссылки
// сцены, кроме «Уйти»), на кнопке боя, на «Уйти» как единственной ссылке и через 25 экранов.
// В бой НЕ вступает и «Уйти» сам не жмёт. Профиль Chrome один: сценарий должен стоять.
const { chromium } = require('playwright');
const path = require('path');
const { getBodyText, links, sceneLinks, norm, goto, browserLaunchArgs } = require('./lib');

const PROFILE = path.join(__dirname, '..', 'chrome-profile');
const FIGHT = /^(В бой!?|Принять бой!?|Напасть.*|Ударить)$/i;

async function show(page, n) {
  const t = (await getBodyText(page)).replace(/\n\s*\n+/g, '\n');
  const l = await links(page);
  console.log(`\n== ЭКРАН ${n} ==\n${t.slice(0, 1500)}\nSCENE: ${sceneLinks(l).map((x) => x.t).join(' | ')}`);
  return l;
}

(async () => {
  const [entry, ...clicks] = process.argv.slice(2);
  const ctx = await chromium.launchPersistentContext(PROFILE, { headless: false, viewport: null, args: await browserLaunchArgs() });
  const page = ctx.pages()[0] || (await ctx.newPage());
  try {
    await goto(page, 'location.php');
    let l = await links(page);
    const cont = l.find((x) => /^Продолжить квест$/i.test(x.t));
    const ent = entry && l.find((x) => norm(x.t) === norm(entry));
    if (cont) await goto(page, cont.h);
    else if (ent) await goto(page, ent.h);
    let n = 0;
    l = await show(page, n++);
    for (const c of clicks) {
      const hit = l.find((x) => norm(x.t).replace(/^-\s*/, '').startsWith(norm(c)));
      if (!hit) { console.log(`НЕТ ССЫЛКИ: ${c}`); return; }
      console.log(`клик: ${hit.t}`);
      await goto(page, hit.h);
      l = await show(page, n++);
    }
    // WALK_MAX -- предел автонажатий. 17.11.2026 самописец нажал «Далее», за которым сразу висел бой с
    // солдатом, при 771/2960 HP -- а при висящем бое HP не растёт. Перед боями ходим по одному экрану.
    const maxAuto = Number(process.env.WALK_MAX || 25);
    for (let auto = 0; n < 25 && auto < maxAuto; n++, auto++) {
      const scene = sceneLinks(l);
      if (scene.some((x) => FIGHT.test(x.t))) { console.log('\nСТОП: кнопка боя'); return; }
      const real = scene.filter((x) => !/^Уйти$/i.test(x.t));
      if (real.length !== 1) { console.log(`\nСТОП: выбор (${scene.map((x) => x.t).join(' | ')})`); return; }
      console.log(`авто: ${real[0].t}`);
      await goto(page, real[0].h);
      l = await show(page, n);
    }
  } finally {
    await ctx.close();
  }
})();
