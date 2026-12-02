import type { CDPSession, Page } from 'playwright';
import type { WindowParkMode } from '@autobook/shared';

export const CHROMIUM_PERF_ARGS: string[] = [
  '--start-maximized',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-features=CalculateNativeWinOcclusion,BackForwardCache,Translate,MediaRouter,OptimizationHints',
  '--disable-extensions',
  '--disable-sync',
  '--disable-default-apps',
  '--no-first-run',
  '--mute-audio',
  '--disable-dev-shm-usage',
];

export async function enableNativeAssetBlocking(
  cdp: CDPSession,
  urlPatterns: string[]
): Promise<void> {
  if (urlPatterns.length === 0) return;
  await cdp.send('Network.enable');
  await cdp.send('Network.setBlockedURLs', { urls: urlPatterns });
}

export async function injectPreconnectLinks(page: Page, origins: string[]): Promise<void> {
  const validOrigins = origins.map((o) => o.trim()).filter((o) => /^https?:\/\//i.test(o));
  if (validOrigins.length === 0) return;
  await page.evaluate((urls: string[]) => {
    for (const href of urls) {
      if (document.querySelector(`link[rel="preconnect"][href="${href}"]`)) continue;
      const link = document.createElement('link');
      link.rel = 'preconnect';
      link.href = href;
      link.crossOrigin = 'anonymous';
      document.head.appendChild(link);
    }
  }, validOrigins);
}

export async function setWindowPresentation(
  page: Page,
  cdp: CDPSession,
  mode: 'front' | WindowParkMode
): Promise<void> {
  try {
    const { windowId } = (await cdp.send('Browser.getWindowForTarget')) as { windowId: number };
    if (mode === 'front') {
      const { bounds } = (await cdp.send('Browser.getWindowBounds', { windowId })) as {
        bounds?: { windowState?: string };
      };
      if (bounds?.windowState === 'minimized') {
        await cdp.send('Browser.setWindowBounds', {
          windowId,
          bounds: { windowState: 'normal' },
        });
      }
      if (bounds?.windowState !== 'maximized') {
        await cdp.send('Browser.setWindowBounds', {
          windowId,
          bounds: { windowState: 'maximized' },
        });
      }
      await page.bringToFront();
    } else if (mode === 'minimized') {
      await cdp.send('Browser.setWindowBounds', {
        windowId,
        bounds: { windowState: 'minimized' },
      });
    } else {
      // 'parked-normal': normal OS state kept small in background corner (avoids any minimize throttling)
      await cdp.send('Browser.setWindowBounds', {
        windowId,
        bounds: { windowState: 'normal', left: 20, top: 20, width: 800, height: 600 },
      });
    }
  } catch {
    // Headless mode or unsupported target window — safely ignore
  }
}

export interface ArmedContinueHandle {
  dispatchContinueClick: () => Promise<void>;
}

/**
 * Arms a lightweight page-side MutationObserver watching `buttonSelector` unlock (`disabled` removed).
 * Pre-measures button coordinates so the T=0 click fires as a single isTrusted CDP mouse event (<5ms).
 */
export async function armDomUnlockObserver(
  page: Page,
  cdp: CDPSession,
  buttonSelector: string,
  onUnlock: () => void
): Promise<ArmedContinueHandle> {
  const locator = page.locator(buttonSelector).first();
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  const cx = box ? Math.round(box.x + box.width / 2) : null;
  const cy = box ? Math.round(box.y + box.height / 2) : null;

  let fired = false;
  const triggerOnce = () => {
    if (fired) return;
    fired = true;
    onUnlock();
  };

  try {
    await page.exposeBinding('__autobookOnTimerUnlock', () => {
      triggerOnce();
    });
  } catch {
    // Binding may already be exposed on retry of same page
  }

  await page.evaluate(`(() => {
    const selector = ${JSON.stringify(buttonSelector)};
    if (window.__autobookObserver) {
      window.__autobookObserver.disconnect();
    }
    const btn = document.querySelector(selector);
    if (!btn) return;

    function isUnlocked() {
      const style = window.getComputedStyle(btn);
      return (
        !btn.disabled &&
        !btn.hasAttribute('disabled') &&
        style.display !== 'none' &&
        style.visibility !== 'hidden'
      );
    }

    if (isUnlocked()) {
      window.__autobookOnTimerUnlock && window.__autobookOnTimerUnlock();
      return;
    }

    const observer = new MutationObserver(() => {
      if (isUnlocked()) {
        observer.disconnect();
        window.__autobookOnTimerUnlock && window.__autobookOnTimerUnlock();
      }
    });
    observer.observe(btn, {
      attributes: true,
      attributeFilter: ['disabled', 'class', 'style', 'hidden'],
    });
    window.__autobookObserver = observer;
  })()`);

  const dispatchContinueClick = async () => {
    if (cx !== null && cy !== null) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy });
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: cx,
        y: cy,
        button: 'left',
        clickCount: 1,
      });
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: cx,
        y: cy,
        button: 'left',
        clickCount: 1,
      });
      return;
    }
    await locator.click({ force: true, noWaitAfter: true });
  };

  return { dispatchContinueClick };
}

/**
 * Displays a temporary non-intrusive banner while the operator enters CAPTCHA #2 on the disabled timer page.
 * Pressing Enter inside the CAPTCHA input validates non-empty entry, removes the overlay, and advances the queue.
 */
export async function waitForHumanCaptcha2Entry(
  page: Page,
  captchaInputSelector: string,
  sessionLabel: string
): Promise<void> {
  await page.locator(captchaInputSelector).first().focus();
  await page.evaluate(`new Promise((resolve) => {
    const selector = ${JSON.stringify(captchaInputSelector)};
    const label = ${JSON.stringify(sessionLabel)};
    const input = document.querySelector(selector);
    if (!input) {
      resolve();
      return;
    }
    input.focus();

    const banner = document.createElement('div');
    banner.id = '__autobook_captcha2_banner';
    banner.textContent = 'AutoBook [' + label + '] — Type CAPTCHA #2 and press ENTER to mark READY & open next window';
    Object.assign(banner.style, {
      position: 'fixed',
      top: '0',
      left: '0',
      right: '0',
      zIndex: '2147483647',
      background: '#059669',
      color: '#ffffff',
      fontFamily: 'system-ui, sans-serif',
      fontSize: '14px',
      fontWeight: '700',
      textAlign: 'center',
      padding: '10px 16px',
      boxShadow: '0 2px 10px rgba(0,0,0,0.4)',
    });
    document.body.appendChild(banner);

    function onKeyDown(e) {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      e.stopPropagation();
      if (input.value.trim().length === 0) {
        banner.style.background = '#d97706';
        banner.textContent = 'AutoBook [' + label + '] — CAPTCHA #2 is empty! Enter the code first, then press ENTER.';
        return;
      }
      input.removeEventListener('keydown', onKeyDown, true);
      banner.remove();
      resolve();
    }

    input.addEventListener('keydown', onKeyDown, true);
  })`);
}
