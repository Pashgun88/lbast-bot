// Разведка карточки квеста из каталога «Все квесты»: node guides/qinfo_look.js "Имя квеста" [go]
// Печатает текст карточки ([с N ур.] -> описание, условия). С аргументом go ещё жмёт
// «К месту выполнения» и показывает, куда привело. Профиль Chrome один: сценарий должен стоять.
const { chromium } = require('playwright');
const path = require('path');
const { getBodyText, links, goto, sleep, browserLaunchArgs } = require('./lib');

const PROFILE = path.join(__dirname, '..', 'chrome-profile');

(async () => {
  const [name, go] = process.argv.slice(2);
  const ctx = await chromium.launchPersistentContext(PROFILE, { headless: false, viewport: null, args: await browserLaunchArgs() });
  const page = ctx.pages()[0] || (await ctx.newPage());
  try {
    await goto(page, 'location.php');
    const q = (await links(page)).find((x) => /^Q\d+$/i.test(x.t));
    await goto(page, q.h);
    const all = (await links(page)).find((x) => /Все квесты/i.test(x.t));
    await goto(page, all.h);
    // Ссылка-уровень стоит сразу за названием квеста в том же узле-родителе.
    const href = await page.evaluate((want) => {
      const as = [...document.querySelectorAll('a')];
      for (const a of as) {
        let prev = a.previousSibling;
        let txt = '';
        while (prev && txt.length < 200) {
          txt = (prev.textContent || '') + txt;
          if (/\n|•/.test(prev.textContent || '') || prev.nodeName === 'BR') break;
          prev = prev.previousSibling;
        }
        if (txt.replace(/\{[^}]*\}/g, '').replace(/\[\s*$/, '').trim().endsWith(want)) return a.href;
      }
      return null;
    }, name);
    if (!href) { console.log(`НЕТ КАРТОЧКИ: ${name}`); return; }
    await goto(page, href);
    console.log((await getBodyText(page)).replace(/\n\s*\n+/g, '\n').slice(0, 3000));
    console.log('LINKS: ' + (await links(page)).map((x) => x.t).join(' | '));
    if (go === 'go') {
      const k = (await links(page)).find((x) => /^К месту выполнения$/i.test(x.t));
      if (!k) { console.log('нет «К месту выполнения»'); return; }
      await goto(page, k.h);
      await sleep(7000);
      await goto(page, 'location.php');
      console.log('\n== ПОСЛЕ «К месту выполнения» ==');
      console.log((await getBodyText(page)).replace(/\n\s*\n+/g, '\n').slice(0, 2000));
      console.log('LINKS: ' + (await links(page)).map((x) => x.t).join(' | '));
    }
  } finally {
    await ctx.close();
  }
})();
