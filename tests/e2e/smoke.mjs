// 端到端冒烟测试：真实浏览器里加载页面、跑一次图片处理、检查无外链请求。
//
// 为什么是 .mjs 而不是 vitest：需要在真实的 Vite 产物上跑（含 worker + wasm），
// 而 vitest 的 jsdom 环境没有 Worker 与 wasm 流式编译。

import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.argv[2] ?? 'http://localhost:4173';
const fixture = process.argv[3] ?? 'tests/fixtures/gradient.png';

const browser = await chromium.launch();
const page = await browser.newPage();
await page.addInitScript(() => Object.defineProperty(window, 'showSaveFilePicker', { value: undefined }));

const consoleErrors = [];
const external = [];

page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
page.on('request', (r) => {
  const u = r.url();
  if (!u.startsWith(base) && !u.startsWith('data:') && !u.startsWith('blob:')) external.push(u);
});

// ---- 1. 打开图片页 ----
await page.goto(`${base}/#/image`, { waitUntil: 'networkidle' });
await page.waitForSelector('.dropzone', { timeout: 15_000 });

// 等能力探测完成（badge 出现「在线版」或「桌面版」）
await page.waitForFunction(
  () => Array.from(document.querySelectorAll('.badge')).some((b) => /在线版|桌面版/.test(b.textContent ?? '')),
  { timeout: 15_000 },
);

// ---- 2. 上传文件 ----
const fileInput = page.locator('input[type="file"]');
await fileInput.setInputFiles(fixture);
const imageDetails = page.locator('.source-details');
await imageDetails.waitFor({ timeout: 20_000 });

const metaText = await imageDetails.innerText();

// ---- 3. 开始处理 ----
const runBtn = page.getByRole('button', { name: '开始处理' });
await runBtn.click();

// ---- 4. 等完成 ----
await page.waitForSelector('.task.succeeded', { timeout: 40_000 });
const taskText = await page.locator('.task.succeeded').first().innerText();

const reloadPrompt = page.waitForEvent('dialog', { timeout: 5_000 });
await page.evaluate(() => { setTimeout(() => location.reload(), 0); });
const confirmation = await reloadPrompt;
assert.equal(confirmation.type(), 'beforeunload');
await confirmation.dismiss();
await page.locator('.task.succeeded').getByText(/待保存/).waitFor();

// ---- 5. 检查页面无外链 ----
await page.goto(`${base}/#/help`, { waitUntil: 'networkidle' });
const helpText = (await page.locator('main').innerText()).slice(0, 400);

await page.getByRole('link', { name: '任务中心', exact: true }).click();
await Promise.all([
  page.waitForEvent('download'),
  page.locator('.task.succeeded').getByRole('button', { name: '保存', exact: true }).click(),
]);
await page.locator('.task.succeeded').getByText(/已发起下载/).waitFor();
const unexpectedDialogs = [];
page.on('dialog', async (dialog) => {
  unexpectedDialogs.push(dialog.type());
  await dialog.accept();
});
await page.reload();
assert.deepEqual(unexpectedDialogs, []);

const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
await mobile.goto(`${base}/#/image/all`);
const imageGroup = mobile.getByRole('button', { name: '图片', exact: true });
const pdfGroup = mobile.getByRole('button', { name: 'PDF', exact: true });
const highlight = (group) => group.evaluate((button) => getComputedStyle(button).borderColor);
const activeBorder = await highlight(imageGroup);
const inactiveBorder = await highlight(pdfGroup);
assert.notEqual(activeBorder, inactiveBorder);
await pdfGroup.click();
await mobile.mouse.move(380, 400);
await mobile.getByRole('link', { name: '旋转', exact: true }).waitFor();
assert.equal(await pdfGroup.getAttribute('aria-expanded'), 'true');
assert.equal(await imageGroup.getAttribute('aria-expanded'), 'false');
assert.equal(await highlight(pdfGroup), activeBorder);
assert.equal(await highlight(imageGroup), inactiveBorder);
await mobile.getByRole('link', { name: '旋转', exact: true }).click();
await mobile.getByRole('heading', { name: '旋转', exact: true }).waitFor();
await mobile.goto(`${base}/#/pdf/render`);
const currentTool = mobile.getByRole('link', { name: '渲染图片', exact: true });
await currentTool.waitFor();
await currentTool.evaluate((link) => {
  const item = link.getBoundingClientRect();
  const strip = link.closest('ul').getBoundingClientRect();
  if (item.left < strip.left || item.right > strip.right) throw new Error('当前 PDF 工具未滚动到可见位置');
});
const menu = mobile.getByLabel('更多选项');
await menu.click();
await mobile.getByRole('link', { name: '设置', exact: true }).waitFor();
await menu.press('Escape');
assert.equal(await mobile.getByRole('link', { name: '设置', exact: true }).count(), 0);
await mobile.getByRole('link', { name: '任务中心' }).click();
assert.equal(await mobile.getByRole('link', { name: '返回工具' }).getAttribute('href'), '#/pdf/render');
await mobile.getByRole('link', { name: '返回工具' }).click();
await mobile.getByRole('heading', { name: '渲染图片' }).waitFor();
await mobile.goto(`${base}/#/image/all`);
await mobile.locator('input[type="file"]').setInputFiles(fixture);
await mobile.locator('.source-details').waitFor();
const mobileRun = mobile.getByRole('button', { name: '开始处理' });
assert.ok(await mobileRun.isEnabled());
await mobile.getByText('高级设置', { exact: true }).scrollIntoViewIfNeeded();
await mobileRun.evaluate((button) => {
  const bounds = button.getBoundingClientRect();
  const scroller = button.closest('main');
  if (scroller.scrollTop === 0 || bounds.top < scroller.getBoundingClientRect().top || bounds.bottom > innerHeight) {
    throw new Error('滚动图片参数时应保持处理按钮可见');
  }
});
await mobile.close();

const result = {
  meta: metaText.replace(/\n+/g, ' | '),
  task: taskText.replace(/\n+/g, ' | '),
  helpHead: helpText.replace(/\n+/g, ' | ').slice(0, 260),
  consoleErrors,
  external,
  // v0.2.5 起成功任务在保存前显示「待保存」，不再直接显示「完成」。
  pass: consoleErrors.length === 0 && external.length === 0 && /完成|待保存/.test(taskText),
};

console.log(JSON.stringify(result, null, 2));
await browser.close();
process.exit(result.pass ? 0 : 1);
