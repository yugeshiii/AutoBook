import type { BrowserContext, CDPSession, Page } from 'playwright';
import type {
  DecryptedBatchPayload,
  SiteConfig,
} from '@autobook/shared';
import type { ArmedContinueHandle } from '../cdp/fast-paths.js';

export interface FocusHelper {
  withFocus<T>(
    stage: 'CAPTCHA_1' | 'CAPTCHA_2',
    fn: () => Promise<T>
  ): Promise<T>;
}

export type PaymentMilestone = 'PAYMENT_PAGE' | 'PAYMENT_PROVIDER' | 'UPI_SENT';

export interface SiteAdapter {
  readonly name: 'mock' | 'live';
  login(
    page: Page,
    targetUrl: string,
    batch: DecryptedBatchPayload,
    siteConfig: SiteConfig,
    focus: FocusHelper
  ): Promise<void>;
  navigateIntermediateSteps(
    page: Page,
    batch: DecryptedBatchPayload,
    siteConfig: SiteConfig,
    customerCount?: number
  ): Promise<void>;
  fillCustomerForm(
    page: Page,
    batch: DecryptedBatchPayload,
    siteConfig: SiteConfig,
    focus: FocusHelper
  ): Promise<void>;
  armContinueTrigger(
    page: Page,
    cdp: CDPSession,
    onUnlock: () => void
  ): Promise<ArmedContinueHandle>;
  executePaymentFlow(
    context: BrowserContext,
    page: Page,
    batch: DecryptedBatchPayload,
    siteConfig: SiteConfig,
    onMilestone: (stage: PaymentMilestone) => void,
    markUpiSubmitted: () => void
  ): Promise<void>;
}
