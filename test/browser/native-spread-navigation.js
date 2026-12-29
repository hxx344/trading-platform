// Run with playwright-cli run-code --filename against the logged-in scripts/dev-monitor.ts --seed-native fixture.
async page => {
  const origin = new URL(page.url()).origin;
  if (new URL(origin).hostname !== '127.0.0.1') throw new Error('Requires the loopback monitor fixture');
  const monitor = origin + '/?monitor=perpetual&keep=fixture#/monitor';
  const perpetual = origin + '/?keep=fixture#/perpetual';
  await page.goto(monitor);
  const link = page.getByRole('navigation', { name: '合约价差工作区' }).getByRole('link', { name: '原生跨所套利' });
  await link.waitFor();
  if (page.url() !== perpetual) throw new Error('Expected redirect to ' + perpetual + ', got ' + page.url());
  for (const [type, init] of [
    ['auxclick', { button: 1 }], ['click', { button: 1 }], ['click', { ctrlKey: true }],
    ['click', { metaKey: true }], ['click', { shiftKey: true }], ['click', { altKey: true }],
  ]) {
    // Inspect the real handler's decision after React's delegated listener and suppress the browser action in the fixture.
    await page.evaluate(type => document.addEventListener(type, event => {
      document.documentElement.dataset.nativePrevented = String(event.defaultPrevented);
      event.preventDefault();
    }, { once: true }), type);
    await link.dispatchEvent(type, { bubbles: true, cancelable: true, ...init });
    if (await page.locator('html').getAttribute('data-native-prevented') !== 'false' || page.url() !== perpetual)
      throw new Error('Modified or middle click consumed: ' + JSON.stringify(init));
  }
  await link.click();
  await page.waitForURL(origin + '/?keep=fixture#/native-spread');
  await page.goto(monitor);
  const button = page.locator('tr [data-native-spread-import] button:enabled').first();
  await button.waitFor();
  await page.evaluate(() => {
    window.addEventListener('popstate', () => {
      const paths = JSON.parse(sessionStorage.getItem('fixture-navigation') || '[]');
      paths.push(location.href);
      sessionStorage.setItem('fixture-navigation', JSON.stringify(paths));
    });
    sessionStorage.removeItem('fixture-navigation');
  });
  await button.click();
  await page.waitForURL(url => url.hash.startsWith('#/native-spread/') && !url.searchParams.has('monitor'));
  const visited = await page.evaluate(() => JSON.parse(sessionStorage.getItem('fixture-navigation') || '[]'));
  if (visited.length !== 1 || visited[0] !== page.url() || !page.url().includes('keep=fixture'))
    throw new Error('Row click opened a second destination: ' + JSON.stringify(visited));
  return 'six browser-default cases, left navigation and inline import passed';
}
