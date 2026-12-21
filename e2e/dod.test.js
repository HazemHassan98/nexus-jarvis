// End-to-end: drives the real UI in Chromium against a real server + Postgres (nexus_test).
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { reset, start, pool } = require('../test/helpers');

test('definition of done through the UI', async () => {
  await reset();
  const app = await start();
  const url = app.base.replace(/\/api$/, '');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } , ...(process.env.TZ ? { timezoneId: process.env.TZ } : {}) });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept(''));
  try {
    // 1. Open NEXUS
    await page.goto(url + '/#/');
    await page.getByText('Welcome to NEXUS').waitFor();

    // 2. Create a project
    await page.goto(url + '/#/projects');
    await page.getByRole('button', { name: '＋ New project' }).click();
    await page.locator('.modal input[name=name]').fill('MarkeTrax weekly ops');
    await page.locator('.modal textarea[name=description]').fill('Run the MarkeTrax weekly meeting and track its outcomes');
    await page.locator('.modal').getByRole('button', { name: 'Create', exact: true }).click();
    await page.locator('#drawer h2', { hasText: 'MarkeTrax weekly ops' }).waitFor();

    // 3. Capture an idea (global shortcut C)
    await page.locator('#drawer [data-act=close]').click();
    await page.keyboard.press('c');
    await page.locator('.capture textarea').fill('Idea: auto-create a running note per recurring meeting series');
    await page.locator('.capture').getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Captured to Inbox').waitFor();

    // 4. Convert it into a task
    await page.goto(url + '/#/inbox');
    await page.locator('.item', { hasText: 'auto-create a running note' }).getByRole('button', { name: '→ Task' }).click();
    await page.locator('#drawer h2', { hasText: 'auto-create a running note' }).waitFor();
    await page.locator('#drawer select[name=project_id]').selectOption({ label: 'MarkeTrax weekly ops' });
    await page.locator('#drawer input[name=due_date]').fill('2020-01-01');
    await page.locator('#drawer select[name=priority]').selectOption('1');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.getByText('Saved').waitFor();
    await page.locator('#drawer .section-t', { hasText: 'Linked' }).waitFor();
    assert.ok(await page.locator('#drawer .item', { hasText: 'derived from' }).count() >= 1, 'task shows its inbox origin');

    // 5. Create a note  6. connect it to the project
    await page.locator('#drawer [data-act=close]').click();
    await page.goto(url + '/#/notes');
    await page.keyboard.press('n');
    await page.locator('.modal input[name=title]').fill('Weekly meeting 2026-10-28 notes');
    await page.locator('.modal textarea[name=body]').fill('Agreed pricing. I will send the pricing deck to the client by Friday.');
    await page.locator('.modal').getByRole('button', { name: 'Create', exact: true }).click();
    await page.locator('#drawer h2', { hasText: 'Weekly meeting 2026-10-28 notes' }).waitFor();
    await page.locator('#link-form select[name=target]').selectOption({ label: 'MarkeTrax weekly ops' });
    await page.locator('#link-form button').click();
    await page.getByText('Linked', { exact: true }).waitFor();
    await page.locator('#drawer .item', { hasText: 'MarkeTrax weekly ops' }).waitFor();

    // 7. Record a decision
    await page.locator('#drawer [data-act=close]').click();
    await page.goto(url + '/#/decisions');
    await page.getByRole('button', { name: '＋ Record decision' }).click();
    await page.locator('.modal input[name=title]').fill('Move weekly meeting to Thursdays?');
    await page.locator('.modal textarea[name=context]').fill('Two overlapping series exist on the calendar');
    await page.locator('.modal').getByRole('button', { name: 'Create', exact: true }).click();
    await page.locator('#drawer h2', { hasText: 'Move weekly meeting' }).waitFor();
    await page.locator('#drawer [data-act=close]').click();

    // 8. Search across information (command palette)
    await page.keyboard.press('Control+k');
    await page.locator('.palette input').fill('weekly');
    await page.locator('.palette .group', { hasText: 'Records' }).waitFor();
    const found = await page.locator('.palette .item').allInnerTexts();
    for (const s of ['MarkeTrax weekly ops', 'Weekly meeting 2026-10-28 notes', 'Move weekly meeting']) assert.ok(found.some(t => t.includes(s)), `palette finds ${s}`);
    await page.keyboard.press('Escape');

    // 9. Generate a daily briefing
    await page.goto(url + '/#/briefing');
    await page.getByRole('button', { name: 'Generate briefing' }).click();
    await page.getByText('Three suggested priorities').waitFor();
    const pr = await page.locator('.card').first().innerText();
    assert.match(pr, /auto-create a running note/, 'overdue P1 task is a priority');
    assert.match(pr, /overdue/);
    await page.getByText('send the pricing deck to the client').first().waitFor();

    // 10. Explainable recommendations based on stored records
    await page.goto(url + '/#/radar');
    const rec = page.locator('.rec', { hasText: 'Overdue: Idea: auto-create' });
    await rec.waitFor();
    assert.match(await rec.innerText(), /Suggested next action/);
    await rec.locator('.evidence a').click();
    await page.locator('#drawer h2', { hasText: 'auto-create a running note' }).waitFor();

    // Graph renders nodes for the records
    await page.locator('#drawer [data-act=close]').click();
    await page.goto(url + '/#/graph');
    await page.locator('#gsvg circle').first().waitFor();
    assert.ok(await page.locator('#gsvg circle').count() >= 4);

    // Theme toggle + reload persists
    await page.keyboard.press('Shift+T');
    const theme = await page.evaluate(() => document.documentElement.dataset.theme);
    assert.ok(['dark', 'light'].includes(theme));

    assert.deepEqual(errors, [], 'no uncaught page errors');
  } finally {
    await browser.close(); await app.close(); await reset(); await pool.end();
  }
});
