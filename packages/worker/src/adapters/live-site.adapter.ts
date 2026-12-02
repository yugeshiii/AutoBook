import type { BrowserContext, CDPSession, Page } from 'playwright';
import {
  AutoBookError,
  type DecryptedBatchPayload,
  type SiteConfig,
} from '@autobook/shared';
import {
  armDomUnlockObserver,
  waitForHumanCaptcha2Entry,
  type ArmedContinueHandle,
} from '../cdp/fast-paths.js';
import type { FocusHelper, PaymentMilestone, SiteAdapter } from './types.js';

/**
 * Live Site Adapter — Step 1 (Login) wired with pinpoint AutoBookError diagnostics:
 *   - Login URL: targetUrl or process.env.LIVE_LOGIN_URL
 *   - Username input: #loginInput (filled from batch.username)
 *   - Password input: input[type="password"] (filled from batch.password)
 *   - CAPTCHA input:  #txtInput (human-in-the-loop in visible window via Focus Queue)
 *   - Post-login URL: ends with "#/welcome" (SPA hash route)
 */
export class LiveSiteAdapter implements SiteAdapter {
  readonly name = 'live' as const;

  async login(
    page: Page,
    targetUrl: string,
    batch: DecryptedBatchPayload,
    _siteConfig: SiteConfig,
    focus: FocusHelper
  ): Promise<void> {
    const loginUrl = targetUrl.trim() || (process.env.LIVE_LOGIN_URL ?? '').trim();
    if (!loginUrl) {
      throw new AutoBookError({
        code: 'LIVE_LOGIN_URL_MISSING',
        stage: 'LOGIN',
        source: 'LiveSiteAdapter.login',
        message: 'LIVE_LOGIN_URL is not configured. Set LIVE_LOGIN_URL in .env or enter Target URL in Runs & Config.',
      });
    }

    try {
      await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    } catch (err) {
      throw new AutoBookError({
        code: 'LOGIN_NAVIGATION_FAILED',
        stage: 'LOGIN',
        source: 'LiveSiteAdapter.login',
        url: loginUrl,
        message: `Could not open login page ${loginUrl}`,
        cause: err,
      });
    }

    // Verify each required login selector individually so errors pinpoint the exact missing element
    const requiredSelectors = [
      { key: 'username', selector: '#loginInput' },
      { key: 'password', selector: 'input[type="password"]' },
      { key: 'captcha', selector: '#txtInput' },
    ] as const;

    for (const item of requiredSelectors) {
      try {
        await page.locator(item.selector).first().waitFor({ state: 'visible', timeout: 20_000 });
      } catch (err) {
        throw new AutoBookError({
          code: 'LOGIN_SELECTOR_NOT_FOUND',
          stage: 'LOGIN',
          source: 'LiveSiteAdapter.login',
          url: page.url(),
          selector: item.selector,
          message: `Could not find ${item.key} input (${item.selector}) on login page`,
          cause: err,
        });
      }
    }

    const usernameInput = page.locator('#loginInput').first();
    const passwordInput = page.locator('input[type="password"]').first();
    const captchaInput = page.locator('#txtInput').first();

    try {
      await usernameInput.fill(batch.username);
    } catch (err) {
      throw new AutoBookError({
        code: 'LOGIN_FILL_FAILED',
        stage: 'LOGIN',
        source: 'LiveSiteAdapter.login',
        url: page.url(),
        selector: '#loginInput',
        message: `Failed to fill username for ${batch.username}`,
        cause: err,
      });
    }

    try {
      await passwordInput.fill(batch.password);
    } catch (err) {
      throw new AutoBookError({
        code: 'LOGIN_FILL_FAILED',
        stage: 'LOGIN',
        source: 'LiveSiteAdapter.login',
        url: page.url(),
        selector: 'input[type="password"]',
        message: `Failed to fill password for ${batch.username}`,
        cause: err,
      });
    }

    await captchaInput.scrollIntoViewIfNeeded();

    const isWelcomeUrl = (url: URL) =>
      url.href.endsWith('#/welcome') || url.hash.endsWith('#/welcome');

    await focus.withFocus('CAPTCHA_1', async () => {
      await captchaInput.focus();
      try {
        await page.waitForURL(isWelcomeUrl, { timeout: 300_000 });
      } catch (err) {
        throw new AutoBookError({
          code: 'LOGIN_WELCOME_TIMEOUT',
          stage: 'LOGIN',
          source: 'LiveSiteAdapter.login',
          url: page.url(),
          selector: '#txtInput',
          message: `Did not reach "#/welcome" after login submission (stuck on ${page.url()})`,
          cause: err,
        });
      }
    });
  }

  private async scrollToCenter(locator: ReturnType<Page['locator']>): Promise<void> {
    // TTD uses a 130px position:fixed header (#hdrDirective, z-index: 99999).
    // Aligning elements to the viewport center avoids clicking underneath the fixed header.
    await locator.evaluate((el) => {
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    });
  }

  async navigateIntermediateSteps(
    page: Page,
    batch: DecryptedBatchPayload,
    siteConfig: SiteConfig,
    customerCountOverride?: number
  ): Promise<void> {
    const customerCount = Math.min(4, Math.max(1, customerCountOverride ?? (batch.customers.length || 1)));
    const donationAmount = String(customerCount * 10_000);
    // Step 0: Wait for AngularJS ng-view (#container) to finish tearing down loginPage (#loginInput)
    // before interacting with welcome.html (both loginPage and welcome.html contain .service-list
    // links to #/srivaniedonations, so clicking before ng-view finishes swapping hits the dying DOM node).
    try {
      await page.locator('#loginInput').waitFor({ state: 'detached', timeout: 20_000 });
    } catch (err) {
      throw new AutoBookError({
        code: 'NAVIGATE_VIEW_SWAP_TIMEOUT',
        stage: 'NAVIGATE',
        source: 'LiveSiteAdapter.navigateIntermediateSteps',
        url: page.url(),
        selector: '#loginInput',
        message: 'Login view (#loginInput) did not unmount after reaching #/welcome',
        cause: err,
      });
    }

    // Step 1: Click "Srivani Trust Donations" inside #container (never the hidden #hdrDirective dropdown)
    const donationsLinkSelector = '#container .welcome_nav .service-list a[href="#/srivaniedonations"]';
    const donationsLink = page.locator(`${donationsLinkSelector}:visible`).first();
    try {
      await donationsLink.waitFor({ state: 'visible', timeout: 20_000 });
      await this.scrollToCenter(donationsLink);
      await donationsLink.click({ timeout: 15_000 });
    } catch (err) {
      throw new AutoBookError({
        code: 'NAVIGATE_STEP_FAILED',
        stage: 'NAVIGATE',
        source: 'LiveSiteAdapter.navigateIntermediateSteps',
        url: page.url(),
        selector: donationsLinkSelector,
        message: `Failed to click "Srivani Trust Donations" link (${donationsLinkSelector})`,
        cause: err,
      });
    }

    // Verify route transitioned to #/srivaniedonations (srivanitrustlist.html)
    try {
      await page.waitForURL(
        (url) => url.href.includes('#/srivaniedonations') || url.hash.includes('#/srivaniedonations'),
        { timeout: 20_000 }
      );
    } catch (err) {
      throw new AutoBookError({
        code: 'NAVIGATE_ROUTE_TIMEOUT',
        stage: 'NAVIGATE',
        source: 'LiveSiteAdapter.navigateIntermediateSteps',
        url: page.url(),
        selector: donationsLinkSelector,
        message: `Did not navigate to #/srivaniedonations after clicking Srivani Trust Donations (stuck on ${page.url()})`,
        cause: err,
      });
    }

    // Step 2: Click button "Continue to Donate" (#container button#smp in srivanitrustlist.html)
    const donateBtnSelector = '#container button:has-text("Continue to Donate")';
    const donateBtn = page.locator('#container button:visible', { hasText: /Continue to Donate/i }).first();
    try {
      await donateBtn.waitFor({ state: 'visible', timeout: 20_000 });
      await this.scrollToCenter(donateBtn);
      await donateBtn.click({ timeout: 15_000 });
    } catch (err) {
      throw new AutoBookError({
        code: 'NAVIGATE_STEP_FAILED',
        stage: 'NAVIGATE',
        source: 'LiveSiteAdapter.navigateIntermediateSteps',
        url: page.url(),
        selector: donateBtnSelector,
        message: 'Failed to click "Continue to Donate" button',
        cause: err,
      });
    }

    // Verify route transitioned to #/SrivaniDonationConfirm (SrivaniDonationConfirm.html)
    try {
      await page.waitForURL(
        (url) =>
          url.href.includes('#/SrivaniDonationConfirm') ||
          url.hash.includes('#/SrivaniDonationConfirm'),
        { timeout: 20_000 }
      );
    } catch (err) {
      throw new AutoBookError({
        code: 'NAVIGATE_ROUTE_TIMEOUT',
        stage: 'NAVIGATE',
        source: 'LiveSiteAdapter.navigateIntermediateSteps',
        url: page.url(),
        selector: donateBtnSelector,
        message: `Did not navigate to #/SrivaniDonationConfirm after clicking "Continue to Donate" (stuck on ${page.url()})`,
        cause: err,
      });
    }

    // Step 3a: Fill donation amount input #amountD with 10000 × assigned customer count (10k–40k)
    // and trigger ng-blur convertCurrency()
    const amountSelector = '#container #amountD';
    const amountInput = page.locator(`${amountSelector}:visible`).first();
    try {
      await amountInput.waitFor({ state: 'visible', timeout: 20_000 });
      await this.scrollToCenter(amountInput);
      await amountInput.fill(donationAmount);
      await amountInput.blur();
    } catch (err) {
      throw new AutoBookError({
        code: 'NAVIGATE_STEP_FAILED',
        stage: 'NAVIGATE',
        source: 'LiveSiteAdapter.navigateIntermediateSteps',
        url: page.url(),
        selector: amountSelector,
        message: `Failed to enter ${donationAmount} (${customerCount} customer(s) × 10000) in amount input (${amountSelector})`,
        cause: err,
      });
    }

    // Step 3b: Check both checkboxes: input[type="checkbox"][name="indian"]
    const indianCheckboxSelector = '#container input[type="checkbox"][name="indian"]';
    const indianCheckboxes = page.locator(indianCheckboxSelector);
    try {
      await indianCheckboxes.nth(1).waitFor({ state: 'attached', timeout: 20_000 });
    } catch (err) {
      const found = await indianCheckboxes.count().catch(() => 0);
      throw new AutoBookError({
        code: 'NAVIGATE_SELECTOR_NOT_FOUND',
        stage: 'NAVIGATE',
        source: 'LiveSiteAdapter.navigateIntermediateSteps',
        url: page.url(),
        selector: indianCheckboxSelector,
        message: `Expected at least 2 checkboxes (${indianCheckboxSelector}), found ${found}`,
        cause: err,
      });
    }

    const checkboxCount = await indianCheckboxes.count();
    for (let i = 0; i < checkboxCount; i += 1) {
      const cb = indianCheckboxes.nth(i);
      try {
        await this.scrollToCenter(cb).catch(() => {});
        try {
          await cb.check({ timeout: 10_000 });
        } catch (checkErr) {
          const msg = checkErr instanceof Error ? checkErr.message : String(checkErr);
          if (msg.includes('intercepts pointer events') && (await cb.isEnabled())) {
            await cb.check({ force: true, timeout: 5_000 });
          } else {
            throw checkErr;
          }
        }
        if (!(await cb.isChecked())) {
          throw new Error(`Checkbox #${i + 1} remained unchecked after check()`);
        }
      } catch (err) {
        throw new AutoBookError({
          code: 'NAVIGATE_STEP_FAILED',
          stage: 'NAVIGATE',
          source: 'LiveSiteAdapter.navigateIntermediateSteps',
          url: page.url(),
          selector: `${indianCheckboxSelector}:nth(${i})`,
          message: `Failed to check checkbox #${i + 1} (${indianCheckboxSelector})`,
          cause: err,
        });
      }
    }

    // Step 4: Click <button id="smp"> with exact text "Continue" in SrivaniDonationConfirm.html
    const continueBtnSelector = '#container button#smp:has-text("Continue")';
    const continueBtn = page
      .locator('#container button:visible', { hasText: /^\s*Continue\s*$/i })
      .first();
    try {
      await continueBtn.waitFor({ state: 'visible', timeout: 20_000 });
      await this.scrollToCenter(continueBtn);
      await continueBtn.click({ timeout: 15_000 });
    } catch (err) {
      throw new AutoBookError({
        code: 'NAVIGATE_STEP_FAILED',
        stage: 'NAVIGATE',
        source: 'LiveSiteAdapter.navigateIntermediateSteps',
        url: page.url(),
        selector: continueBtnSelector,
        message: 'Failed to click "Continue" button after entering donation amount and checkboxes',
        cause: err,
      });
    }

    // Step 5: Wait for #srivaniPop .modal-dialog popup and click button#curr ("Current Booking")
    const currentBookingSelector = '#srivaniPop .modal-dialog button#curr, .modal-dialog button:has-text("Current Booking")';
    const currentBookingBtn = page
      .locator('#srivaniPop:visible .modal-dialog button#curr:visible, .modal-dialog:visible button:visible', {
        hasText: /Current Booking/i,
      })
      .first();
    try {
      await currentBookingBtn.waitFor({ state: 'visible', timeout: 20_000 });
      await this.scrollToCenter(currentBookingBtn);
      await currentBookingBtn.click({ timeout: 15_000 });
    } catch (err) {
      throw new AutoBookError({
        code: 'NAVIGATE_STEP_FAILED',
        stage: 'NAVIGATE',
        source: 'LiveSiteAdapter.navigateIntermediateSteps',
        url: page.url(),
        selector: currentBookingSelector,
        message: 'Failed to click "Current Booking" button inside .modal-dialog popup',
        cause: err,
      });
    }

    // Step 6: Wait for route #/edonationConfirmCurrentSrivani, then click "Yes" (#generalInstructions button#cok)
    const expectedRoute = '#/edonationConfirmCurrentSrivani';
    try {
      await page.waitForURL(
        (url) => url.href.includes(expectedRoute) || url.hash.includes(expectedRoute),
        { timeout: 20_000 }
      );
    } catch (err) {
      throw new AutoBookError({
        code: 'NAVIGATE_DESTINATION_TIMEOUT',
        stage: 'NAVIGATE',
        source: 'LiveSiteAdapter.navigateIntermediateSteps',
        url: page.url(),
        selector: currentBookingSelector,
        message: `Did not reach customer details page (${expectedRoute}) after clicking "Current Booking" (currently on ${page.url()})`,
        cause: err,
      });
    }

    const confirmYesSelector = '#generalInstructions button#cok, .modal-dialog button:has-text("Yes")';
    const yesBtn = page
      .locator('#generalInstructions:visible button#cok:visible, .modal-dialog:visible button:visible', {
        hasText: /^\s*Yes\s*$/i,
      })
      .first();
    try {
      await yesBtn.waitFor({ state: 'visible', timeout: 20_000 });
      await this.scrollToCenter(yesBtn);
      await yesBtn.click({ timeout: 15_000 });
      await page.locator('#generalInstructions').waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
    } catch (err) {
      throw new AutoBookError({
        code: 'NAVIGATE_STEP_FAILED',
        stage: 'NAVIGATE',
        source: 'LiveSiteAdapter.navigateIntermediateSteps',
        url: page.url(),
        selector: confirmYesSelector,
        message: 'Failed to click "Yes" button inside #generalInstructions confirmation modal',
        cause: err,
      });
    }

    // Optional extra selectors from Run config (if any)
    for (const selector of siteConfig.intermediateStepSelectors) {
      try {
        await page.locator(selector).first().click({ timeout: 15_000 });
      } catch (err) {
        throw new AutoBookError({
          code: 'NAVIGATE_STEP_FAILED',
          stage: 'NAVIGATE',
          source: 'LiveSiteAdapter.navigateIntermediateSteps',
          url: page.url(),
          selector,
          message: `Intermediate click failed on selector ${selector}`,
          cause: err,
        });
      }
    }
  }

  async fillCustomerForm(
    page: Page,
    batch: DecryptedBatchPayload,
    _siteConfig: SiteConfig,
    focus: FocusHelper
  ): Promise<void> {
    for (let i = 0; i < batch.customers.length; i += 1) {
      const c = batch.customers[i];
      const idx = i + 1;
      const fields = [
        { selector: `[data-customer-name="${idx}"]`, value: c.fullName },
        { selector: `[data-customer-age="${idx}"]`, value: String(c.age) },
        { selector: `[data-customer-id="${idx}"]`, value: c.idNumber },
      ];
      for (const f of fields) {
        try {
          await page.locator(f.selector).fill(f.value);
        } catch (err) {
          throw new AutoBookError({
            code: 'FORM_FILL_FAILED',
            stage: 'FORM',
            source: 'LiveSiteAdapter.fillCustomerForm',
            url: page.url(),
            selector: f.selector,
            message: `Failed filling customer slot #${idx} (${f.selector})`,
            cause: err,
          });
        }
      }
    }

    await focus.withFocus('CAPTCHA_2', async () => {
      await waitForHumanCaptcha2Entry(page, '#txtInput', batch.label);
    });
  }

  async armContinueTrigger(
    page: Page,
    cdp: CDPSession,
    onUnlock: () => void
  ): Promise<ArmedContinueHandle> {
    return armDomUnlockObserver(page, cdp, 'button[data-action="continue"]', onUnlock);
  }

  async executePaymentFlow(
    _context: BrowserContext,
    page: Page,
    _batch: DecryptedBatchPayload,
    _siteConfig: SiteConfig,
    _onMilestone: (stage: PaymentMilestone) => void,
    _markUpiSubmitted: () => void
  ): Promise<void> {
    throw new AutoBookError({
      code: 'LIVE_PAYMENT_NOT_CONFIGURED',
      stage: 'PAYMENT',
      source: 'LiveSiteAdapter.executePaymentFlow',
      url: page.url(),
      message: 'Payment page & provider selectors have not been configured in LiveSiteAdapter yet.',
    });
  }
}
