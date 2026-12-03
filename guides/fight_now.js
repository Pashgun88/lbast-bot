// Довести висящий/идущий бой автономным циклом: node guides/fight_now.js
// Открывает location.php (идущий бой игра показывает там же), жмёт «В бой!», если бой ещё
// предложен, и ведёт его fight_standalone. Профиль Chrome один: сценарий должен стоять.
const { chromium } = require('playwright');
const path = require('path');
const { getBodyText, links, goto, browserLaunchArgs } = require('./lib');
const { fightLoop } = require('./fight_standalone');

(async () => {
  const ctx = await chromium.launchPersistentContext(path.join(__dirname, '..', 'chrome-profile'), { headless: false, viewport: null, args: await browserLaunchArgs() });
  const page = ctx.pages()[0] || (await ctx.newPage());
  try {
    await goto(page, 'location.php');
    let l = await links(page);
    const cont = l.find((x) => /^Продолжить квест$/i.test(x.t));
    if (cont) { await goto(page, cont.h); l = await links(page); }
    const go = l.find((x) => /^В бой!?$/i.test(x.t));
    if (go) await goto(page, go.h);
    console.log((await getBodyText(page)).replace(/\n\s*\n+/g, '\n').slice(0, 600));
    const r = await fightLoop(page);
    console.log('fight result:', r);
    await goto(page, 'location.php');
    console.log((await getBodyText(page)).replace(/\n\s*\n+/g, '\n').slice(0, 400));
  } finally {
    await ctx.close();
  }
})();
