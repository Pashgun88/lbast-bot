// Первый вход в игру: открывает браузер с профилем бота (chrome-profile), где вход запоминается.
const { chromium } = require('playwright');
const path = require('path');

(async () => {
  const userDataDir = path.join(__dirname, 'chrome-profile');

  let context;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      viewport: null,
    });
  } catch (e) {
    console.log('\nНе удалось открыть браузер: ' + e.message.split('\n')[0]);
    console.log('Частая причина -- бот уже запущен и его браузер занимает профиль.');
    console.log('Остановите бота (Q два раза в его окне), закройте все окна Chromium и запустите снова.');
    console.log('Если браузер не установлен -- запустите install.bat.');
    process.exit(1);
  }

  // Своя вкладка у профиля уже есть -- открываем игру в ней, а не во второй, спрятанной за первой.
  const page = context.pages()[0] || (await context.newPage());
  try {
    await page.goto('http://lbast.ru', { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch (e) {
    console.log('\nСайт не открылся: ' + e.message.split('\n')[0]);
    console.log('Проверьте интернет и наберите адрес lbast.ru в браузере вручную.');
  }

  console.log('\nБраузер открыт. Войдите в игру, потом закройте браузер -- вход запомнится.');
  context.on('close', () => process.exit(0));
})();
