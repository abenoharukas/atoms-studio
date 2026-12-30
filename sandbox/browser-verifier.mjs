import fs from 'node:fs';
import { chromium } from 'playwright-core';

const CHROME_CANDIDATES = [
  process.env.CHROME_EXECUTABLE_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

function findChromeExecutable() {
  for (const p of CHROME_CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Open a generated preview URL inside an opaque-origin sandboxed iframe in headless Chrome
 * (matching the Studio preview sandbox) and verify render, console/page errors, API health,
 * and basic interactive form/button responsiveness without mutating user data (previewUrl uses scope=test).
 */
export async function verifyPreviewInBrowser({
  previewUrl,
  timeoutMs = 15_000,
  probeText = '沙箱自动校验任务',
}) {
  const executablePath = findChromeExecutable();
  if (!executablePath) {
    return {
      ok: true,
      executed: false,
      reason: 'Chrome/Chromium binary not available on host',
      steps: [],
      consoleErrors: [],
      pageErrors: [],
      apiErrors: [],
      interactiveCount: 0,
    };
  }

  const steps = [];
  const consoleErrors = [];
  const pageErrors = [];
  const apiErrors = [];
  let browser = null;

  try {
    browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    const page = await context.newPage();

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text().slice(0, 400));
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(String(err?.message || err).slice(0, 400));
    });
    let proxyApiResponses = 0;
    const parsedPreview = new URL(previewUrl);
    const isIndependentGateway = parsedPreview.searchParams.has('atoms_ticket');
    page.on('response', (res) => {
      const u = res.url();
      const isApiCall =
        u.includes('/sandbox/proxy/') ||
        (isIndependentGateway && u.startsWith(`${parsedPreview.origin}/api`));
      if (isApiCall) {
        proxyApiResponses += 1;
        if (res.status() >= 500) {
          apiErrors.push(`${res.request().method()} ${u} -> HTTP ${res.status()}`);
        }
      }
    });

    const hostOrigin = isIndependentGateway ? 'http://127.0.0.1:8787' : parsedPreview.origin;
    const hostUrl = `${hostOrigin}/__atoms_verify_host__`;
    const sandboxAttr = isIndependentGateway
      ? 'allow-scripts allow-forms allow-modals allow-popups allow-same-origin'
      : 'allow-scripts allow-forms allow-modals allow-popups';
    await page.route(hostUrl, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!DOCTYPE html><html><body style="margin:0"><iframe id="sbx-frame" sandbox="${sandboxAttr}" src="${previewUrl}" style="width:1280px;height:820px;border:0"></iframe></body></html>`,
      });
    });
    await page.goto(hostUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });

    const frameEl = await page.waitForSelector('#sbx-frame', { timeout: 5_000 });
    const frame = await frameEl.contentFrame();
    if (!frame) {
      return {
        ok: false,
        executed: true,
        failedStep: 'boot_frame',
        expected: 'Sandboxed preview iframe contentFrame mounted',
        actual: 'contentFrame is null',
        steps,
        consoleErrors,
        pageErrors,
        apiErrors,
        interactiveCount: 0,
      };
    }

    await frame.waitForLoadState('domcontentloaded', { timeout: timeoutMs });
    await page.waitForTimeout(isIndependentGateway ? 1_200 : 700);

    const bootInfo = await frame.evaluate(() => {
      const bodyText = (document.body?.innerText || '').trim();
      const allEls = document.body ? document.body.querySelectorAll('*').length : 0;
      const controls = document.body
        ? document.body.querySelectorAll('button, input, select, textarea, a[href], [role="button"]')
            .length
        : 0;
      return { bodyTextLen: bodyText.length, bodySnippet: bodyText.slice(0, 240), allEls, controls };
    });

    if (bootInfo.allEls === 0 || (bootInfo.bodyTextLen === 0 && bootInfo.controls === 0)) {
      steps.push({ name: 'boot_render', ok: false, detail: 'Blank screen in preview iframe' });
      return {
        ok: false,
        executed: true,
        failedStep: 'boot_render',
        expected: 'Visible UI content and interactive controls rendered inside preview iframe',
        actual: `Blank preview (elements=${bootInfo.allEls}, textLen=${bootInfo.bodyTextLen})`,
        steps,
        consoleErrors,
        pageErrors,
        apiErrors,
        interactiveCount: bootInfo.controls,
      };
    }
    steps.push({
      name: 'boot_render',
      ok: true,
      detail: `Rendered ${bootInfo.allEls} elements, ${bootInfo.controls} controls`,
    });

    if (pageErrors.length > 0 || apiErrors.length > 0) {
      return {
        ok: false,
        executed: true,
        failedStep: 'runtime_errors',
        expected: 'Zero uncaught runtime errors and zero HTTP 5xx API responses on boot',
        actual: [...pageErrors, ...apiErrors].join(' | ').slice(0, 600),
        steps,
        consoleErrors,
        pageErrors,
        apiErrors,
        interactiveCount: bootInfo.controls,
      };
    }

    // Safe interactive probe on isolated test scope: fill all visible fields in the primary form (or page) and submit
    const primaryForm = frame.locator('form').first();
    const scopeLoc = (await primaryForm.count()) > 0 ? primaryForm : frame;
    const textInputs = scopeLoc.locator(
      'input[type="text"], input:not([type]), input[type="search"], textarea'
    );
    const inputCount = await textInputs.count();
    if (inputCount > 0) {
      const beforeText = await frame.evaluate(() => (document.body?.innerText || '').trim());
      const beforeApiCount = proxyApiResponses;
      for (let i = 0; i < Math.min(inputCount, 4); i++) {
        const field = textInputs.nth(i);
        if (await field.isVisible().catch(() => false)) {
          await field.fill(i === 0 && inputCount > 1 ? '测试用户' : probeText).catch(() => {});
        }
      }
      const numInputs = scopeLoc.locator('input[type="number"]');
      const numCount = await numInputs.count();
      for (let i = 0; i < Math.min(numCount, 2); i++) {
        const nf = numInputs.nth(i);
        if (await nf.isVisible().catch(() => false)) {
          await nf.fill('1').catch(() => {});
        }
      }

      const submitBtn = scopeLoc
        .locator(
          'button[type="submit"], button:has-text("下单"), button:has-text("提交"), button:has-text("许愿"), button:has-text("添加"), button:has-text("新增"), button:has-text("Add"), button'
        )
        .first();
      if ((await submitBtn.count()) > 0) {
        await submitBtn.click().catch(() => {});
        await page.waitForTimeout(900);
        const afterText = await frame.evaluate(() => (document.body?.innerText || '').trim());
        const mutated =
          afterText !== beforeText ||
          afterText.includes(probeText) ||
          proxyApiResponses > beforeApiCount;
        steps.push({
          name: 'interactive_submit',
          ok: mutated && pageErrors.length === 0 && apiErrors.length === 0,
          detail: mutated
            ? `Form submit verified (apiCalls=${proxyApiResponses - beforeApiCount})`
            : 'Submitting form did not produce visible UI update or API call',
        });
        if (!mutated || pageErrors.length > 0 || apiErrors.length > 0) {
          return {
            ok: false,
            executed: true,
            failedStep: 'interactive_submit',
            expected: `Submitting form with "${probeText}" triggers UI update or non-5xx API response`,
            actual:
              pageErrors[0] ||
              apiErrors[0] ||
              consoleErrors[0] ||
              'DOM text did not change and no backend API call fired after filling form and clicking submit',
            steps,
            consoleErrors,
            pageErrors,
            apiErrors,
            interactiveCount: bootInfo.controls,
          };
        }
      }
    }

    return {
      ok: pageErrors.length === 0 && apiErrors.length === 0,
      executed: true,
      steps,
      consoleErrors,
      pageErrors,
      apiErrors,
      interactiveCount: bootInfo.controls,
    };
  } catch (err) {
    return {
      ok: false,
      executed: true,
      failedStep: 'browser_runner',
      expected: 'Headless browser verification completes cleanly',
      actual: err instanceof Error ? err.message : String(err),
      steps,
      consoleErrors,
      pageErrors,
      apiErrors,
      interactiveCount: 0,
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
