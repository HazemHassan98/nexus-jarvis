// UX behaviour tests: each core job is performed with the interaction count claimed in UX_REVIEW.md.
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { reset, start, pool } = require('../test/helpers');

test('daily-use flows: interaction counts, undo, autosave, validation, keyboard, mobile', async () => {
  await reset();
  const app = await start();
  const url = app.base.replace(/\/api$/, '');
  const proj = (await app.call('POST', '/projects', { name: 'MarkeTrax', description: 'Real estate data' })).body;
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } , ...(process.env.TZ ? { timezoneId: process.env.TZ } : {}) });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const q = (s, v = []) => pool.query(s, v).then(r => r.rows);
  try {
    await page.goto(url + '/#/'); await page.locator('.card').first().waitFor();

    // Job 1 — task with project, priority and due date: 1 shortcut + typing + Enter (was: capture, open inbox, convert, pick project, date, priority, save = 8+)
    await page.keyboard.press('c');
    await page.locator('.capture textarea').fill('task: Send the matching spec to the client by Friday @marketrax !1');
    await page.locator('#cap-hint', { hasText: 'MarkeTrax' }).waitFor();
    await page.keyboard.press('Enter');
    await page.getByText(/Task created in MarkeTrax · due/).waitFor();
    const [t] = await q(`SELECT * FROM task WHERE title LIKE 'Send the matching spec%'`);
    assert.equal(t.project_id, proj.id); assert.equal(t.priority, 1); assert.ok(t.due_date, 'due parsed from "by Friday"');
    assert.ok(!/@marketrax|!1/.test(t.title), 'syntax tokens stripped from title');

    // Plain capture still lands in the Inbox (no accidental conversion), with Undo
    await page.keyboard.press('c');
    await page.locator('.capture textarea').fill('Idea: price-drop alerts per district');
    await page.keyboard.press('Enter');
    await page.getByText('Captured to Inbox').waitFor();
    assert.equal((await q(`SELECT count(*)::int n FROM inbox_item WHERE content LIKE 'Idea: price-drop%' AND status='new'`))[0].n, 1);

    // Empty capture gives feedback instead of silently doing nothing
    await page.keyboard.press('c'); await page.keyboard.press('Enter');
    await page.getByText('Type something to capture').waitFor();
    await page.keyboard.press('Escape');

    // Job 2 — complete a task: 1 click, with Undo
    await page.goto(url + '/#/tasks');
    await page.locator('.item', { hasText: 'Send the matching spec' }).locator('[data-toggle]').click();
    await page.getByText('Done ✓').waitFor();
    assert.equal((await q('SELECT status FROM task WHERE id=$1', [t.id]))[0].status, 'done');
    await page.locator('.toast button', { hasText: 'Undo' }).click();
    await page.waitForFunction(async id => (await (await fetch('/api/tasks/' + id)).json()).status === 'todo', t.id);

    // Job 3 — change priority: open + 1 change, autosaved (no Save click)
    await page.goto(url + '/#/tasks');
    await page.locator('.item', { hasText: 'Send the matching spec' }).click();
    await page.locator('#drawer select[name=priority]').selectOption('3');
    await page.locator('#save-state', { hasText: 'Synced' }).waitFor();
    assert.equal((await q('SELECT priority FROM task WHERE id=$1', [t.id]))[0].priority, 3);
    assert.equal((await q('SELECT due_date::text d FROM task WHERE id=$1', [t.id]))[0].d, t.due_date, 'autosave did not shift the due date (timezone regression)');
    // Title edit saves on blur
    await page.locator('#drawer .title-input').fill('Send the matching spec v2 to the client');
    await page.locator('#drawer textarea[name=description]').click();
    await page.locator('#save-state', { hasText: 'Synced' }).waitFor();
    assert.equal((await q('SELECT title FROM task WHERE id=$1', [t.id]))[0].title, 'Send the matching spec v2 to the client');
    // Navigating away closes the drawer (no stale context)
    await page.goto(url + '/#/notes'); await page.waitForTimeout(200);
    assert.equal(await page.locator('#drawer').isHidden(), true);

    // Validation — decided without outcome is blocked in the form; nothing written
    await page.goto(url + '/#/decisions');
    await page.keyboard.press('n');
    await page.locator('.modal input[name=title]').fill('Use exact-address matching first');
    await page.locator('.modal select[name=status]').selectOption('decided');
    await page.locator('.modal').getByRole('button', { name: 'Create', exact: true }).click();
    assert.equal(await page.locator('.modal textarea[name=outcome]').evaluate(e => e.validity.valueMissing), true);
    assert.equal((await q('SELECT count(*)::int n FROM decision'))[0].n, 0);
    await page.locator('.modal textarea[name=outcome]').fill('Exact address first, fuzzy later.');
    // Double click must not create duplicates
    await page.locator('.modal').getByRole('button', { name: 'Create', exact: true }).dblclick();
    await page.locator('#drawer h2', { hasText: 'Use exact-address' }).waitFor();
    assert.equal((await q('SELECT count(*)::int n FROM decision'))[0].n, 1);
    await page.keyboard.press('Escape');

    // Keyboard — j moves selection, x completes the selected task
    await page.goto(url + '/#/tasks'); await page.locator('.item').first().waitFor();
    await page.keyboard.press('j');
    await page.locator('.item.kb').waitFor();
    await page.keyboard.press('x');
    await page.getByText('Done ✓').waitFor();

    // Recommendation — inline dismiss reason (no browser prompt), with Undo
    await app.call('PATCH', `/tasks/${t.id}`, { status: 'todo', due_date: '2020-01-01' });
    await app.call('POST', '/recommendations/run');
    await page.goto(url + '/#/radar');
    const rec = page.locator('.rec', { hasText: 'Overdue' }).first();
    await rec.getByRole('button', { name: 'Open task' }).or(rec.getByRole('button', { name: /^Open/ })).first().waitFor();
    await rec.getByRole('button', { name: 'Dismiss' }).click();
    await rec.getByRole('button', { name: 'Already handled' }).click();
    await page.getByText('Marked dismissed').waitFor();
    const [r] = await q(`SELECT status, feedback_reason FROM recommendation WHERE rule_id='OVERDUE_TASKS_v1'`);
    assert.deepEqual([r.status, r.feedback_reason], ['dismissed', 'Already handled']);

    // Search filter chips
    await page.goto(url + '/#/search?q=matching');
    await page.locator('.chip', { hasText: 'Decisions' }).click();
    await page.locator('.chip.on', { hasText: 'Decisions' }).waitFor();
    const pills = await page.locator('.view .item .pill').allInnerTexts();
    assert.ok(pills.length && pills.every(p => p === 'Decision'), pills.join(','));

    assert.deepEqual(errors, []);

    // Mobile — capture is one tap away (FAB), no horizontal overflow
    const m = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await m.goto(url + '/#/');
    await m.locator('.fab').tap();
    await m.locator('.capture textarea').waitFor();
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally {
    await browser.close(); await app.close(); await reset(); await pool.end();
  }
});
