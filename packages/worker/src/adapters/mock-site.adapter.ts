import type { BrowserContext, CDPSession, Frame, Page } from 'playwright';
import type { DecryptedBatchPayload, SiteConfig } from '@autobook/shared';
import {
  armDomUnlockObserver,
  waitForHumanCaptcha2Entry,
  type ArmedContinueHandle,
} from '../cdp/fast-paths.js';
import type { FocusHelper, PaymentMilestone, SiteAdapter } from './types.js';

function isLocalhostUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

export class MockSiteAdapter implements SiteAdapter {
  readonly name = 'mock' as const;

  async login(
    page: Page,
    targetUrl: string,
    batch: DecryptedBatchPayload,
    siteConfig: SiteConfig,
    focus: FocusHelper
  ): Promise<void> {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
    await page.locator('#username').fill(batch.username);
    await page.locator('#password').fill(batch.password);

    // Localhost-only automated hardware stress benchmark mode (never active on live sites)
    if (siteConfig.mockFastBenchmark && isLocalhostUrl(targetUrl)) {
      await page.locator('#login-captcha').fill('MOCK1');
      await Promise.all([
        page.waitForURL('**/step-1**', { timeout: 15_000 }),
        page.locator('#login-submit').click(),
      ]);
      return;
    }

    await focus.withFocus('CAPTCHA_1', async () => {
      await page.locator('#login-captcha').focus();
      await page.waitForURL('**/step-1**', { timeout: 300_000 });
    });
  }

  async navigateIntermediateSteps(
    page: Page,
    _batch: DecryptedBatchPayload,
    _siteConfig: SiteConfig,
    _customerCount?: number
  ): Promise<void> {
    await page.locator('#accept-terms').check();
    await Promise.all([
      page.waitForURL('**/step-2**', { timeout: 15_000 }),
      page.locator('#step1-next').click(),
    ]);

    await page.locator('#item-general-quota').click();
    await Promise.all([
      page.waitForURL('**/booking-form**', { timeout: 15_000 }),
      page.locator('#step2-continue').click(),
    ]);
  }

  async fillCustomerForm(
    page: Page,
    batch: DecryptedBatchPayload,
    siteConfig: SiteConfig,
    focus: FocusHelper
  ): Promise<void> {
    await page.waitForSelector('[data-slot="1"]', { timeout: 15_000 });

    for (let i = 0; i < batch.customers.length; i += 1) {
      const c = batch.customers[i];
      const slot = page.locator(`[data-slot="${i + 1}"]`);
      await slot.locator('[data-field="fullName"]').fill(c.fullName);
      await slot.locator('[data-field="age"]').fill(String(c.age));
      await slot.locator('[data-field="gender"]').selectOption(c.gender).catch(() => {});
      await slot.locator('[data-field="idType"]').selectOption(c.idType).catch(() => {});
      await slot.locator('[data-field="idNumber"]').fill(c.idNumber);
      if (c.phone) {
        await slot.locator('[data-field="phone"]').fill(c.phone);
      }
    }

    if (siteConfig.mockFastBenchmark && isLocalhostUrl(page.url())) {
      await page.locator('#form-captcha').fill('MOCK2');
      return;
    }

    await focus.withFocus('CAPTCHA_2', async () => {
      await waitForHumanCaptcha2Entry(page, '#form-captcha', batch.label);
    });
  }

  async armContinueTrigger(
    page: Page,
    cdp: CDPSession,
    onUnlock: () => void
  ): Promise<ArmedContinueHandle> {
    return armDomUnlockObserver(page, cdp, '#btn-continue', onUnlock);
  }

  async executePaymentFlow(
    context: BrowserContext,
    page: Page,
    batch: DecryptedBatchPayload,
    siteConfig: SiteConfig,
    onMilestone: (stage: PaymentMilestone) => void,
    markUpiSubmitted: () => void
  ): Promise<void> {
    // 1. Wait for Payment Page (or detect immediate SOLD_OUT / error banner)
    await Promise.race([
      page.waitForURL('**/payment**', { timeout: 30_000 }),
      page
        .locator('#err')
        .filter({ hasText: /SOLD_OUT|HTTP_429|INVALID_FORM_CAPTCHA|BOOKING_NOT_OPEN/i })
        .waitFor({ timeout: 30_000 })
        .then(async () => {
          const text = (await page.locator('#err').textContent())?.trim() || 'BOOKING_SUBMIT_FAILED';
          throw new Error(text);
        }),
    ]);

    onMilestone('PAYMENT_PAGE');

    await page.locator('#pay-method-upi').check();

    // 2. Support redirect, iframe, AND popup payment provider delivery cleanly
    const mode = siteConfig.paymentProviderMode;
    const providerTarget = await this.openProviderTarget(context, page, mode);
    onMilestone('PAYMENT_PROVIDER');

    // 3. Enter UPI ID & optional Verify VPA
    await providerTarget.locator('#upi-vpa-input').fill(batch.upiId);

    const verifyBtn = providerTarget.locator('#btn-verify-vpa');
    if (siteConfig.requiresVerifyVpa || (await verifyBtn.count()) > 0) {
      await verifyBtn.click();
      await providerTarget.locator('#btn-pay-upi:not([disabled])').waitFor({ timeout: 10_000 });
    }

    // 4. Hard idempotency latch immediately prior to Pay submission
    markUpiSubmitted();
    await providerTarget.locator('#btn-pay-upi').click();

    await Promise.race([
      providerTarget.locator('#upi-collect-sent-banner').waitFor({ state: 'visible', timeout: 20_000 }),
      providerTarget
        .locator('#err')
        .filter({ hasText: /SOLD_OUT|INVALID_UPI/i })
        .waitFor({ timeout: 20_000 })
        .then(async () => {
          const msg = (await providerTarget.locator('#err').textContent())?.trim() || 'PAYMENT_FAILED';
          throw new Error(msg);
        }),
    ]);

    onMilestone('UPI_SENT');
  }

  private async openProviderTarget(
    context: BrowserContext,
    page: Page,
    mode: SiteConfig['paymentProviderMode']
  ): Promise<Page | Frame> {
    if (mode === 'popup') {
      const [popup] = await Promise.all([
        context.waitForEvent('page', { timeout: 20_000 }),
        page.locator('#btn-proceed-payment').click(),
      ]);
      await popup.waitForSelector('#upi-vpa-input', { timeout: 20_000 });
      return popup;
    }

    if (mode === 'iframe') {
      await page.locator('#btn-proceed-payment').click();
      const frameHandle = await page.waitForSelector('iframe#provider-frame', { timeout: 20_000 });
      const frame = await frameHandle.contentFrame();
      if (!frame) throw new Error('PROVIDER_IFRAME_DETACHED');
      await frame.waitForSelector('#upi-vpa-input', { timeout: 20_000 });
      return frame;
    }

    if (mode === 'redirect') {
      await Promise.all([
        page.waitForURL('**/provider**', { timeout: 20_000 }),
        page.locator('#btn-proceed-payment').click(),
      ]);
      await page.waitForSelector('#upi-vpa-input', { timeout: 20_000 });
      return page;
    }

    // 'auto' mode: races popup, iframe, and same-page redirect simultaneously
    const popupPromise = context
      .waitForEvent('page', { timeout: 20_000 })
      .then(async (p) => {
        await p.waitForSelector('#upi-vpa-input', { timeout: 20_000 });
        return p as Page | Frame;
      });

    const iframePromise = page
      .waitForSelector('iframe#provider-frame', { timeout: 20_000 })
      .then(async (handle) => {
        const frame = await handle.contentFrame();
        if (!frame) throw new Error('PROVIDER_IFRAME_DETACHED');
        await frame.waitForSelector('#upi-vpa-input', { timeout: 20_000 });
        return frame as Page | Frame;
      });

    const redirectPromise = page
      .waitForURL('**/provider**', { timeout: 20_000 })
      .then(async () => {
        await page.waitForSelector('#upi-vpa-input', { timeout: 20_000 });
        return page as Page | Frame;
      });

    // Prevent unhandled rejections on losing race branches
    popupPromise.catch(() => {});
    iframePromise.catch(() => {});
    redirectPromise.catch(() => {});

    await page.locator('#btn-proceed-payment').click();
    return Promise.any([popupPromise, iframePromise, redirectPromise]);
  }
}
