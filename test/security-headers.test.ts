import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { pageSecurityHeaders } from '../src/web/http.js';

/** A bare app behind the middleware: one response of each kind the hub sends. */
function app(hsts: boolean): Hono {
  const app = new Hono();
  app.use('*', pageSecurityHeaders({ hsts }));
  app.get('/page', (c) => c.html('<p>hi</p>'));
  app.get('/checkout', (c) => {
    c.header('Content-Security-Policy', "default-src 'none'; frame-src https://checkout.example");
    return c.html('<p>pay</p>');
  });
  app.get('/api', (c) => c.json({ ok: true }));
  app.get('/icon.svg', (c) => c.body('<svg/>', 200, { 'content-type': 'image/svg+xml' }));
  app.get('/go', (c) => c.redirect('/page', 302));
  return app;
}

describe('security headers', () => {
  it('locks down HTML pages', async () => {
    const res = await app(true).request('/page');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const permissions = res.headers.get('permissions-policy')!;
    for (const feature of ['camera', 'microphone', 'geolocation', 'usb', 'bluetooth', 'serial', 'hid']) {
      expect(permissions).toContain(`${feature}=()`);
    }
    // Needed by the payment provider's checkout, passkeys and copy buttons.
    for (const feature of ['payment', 'publickey-credentials', 'clipboard']) {
      expect(permissions).not.toContain(feature);
    }
    // AI apps read window.opener after the consent popup: COOP would cut it.
    expect(res.headers.get('cross-origin-opener-policy')).toBeNull();
  });

  it('keeps the wider policy a page sets for itself', async () => {
    const res = await app(true).request('/checkout');
    expect(res.headers.get('content-security-policy')).toContain('frame-src https://checkout.example');
  });

  it('gives every other response a policy that runs and embeds nothing', async () => {
    for (const path of ['/api', '/icon.svg', '/go']) {
      const res = await app(true).request(path);
      expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
      expect(res.headers.get('content-security-policy'), path).toBe(
        "default-src 'none'; frame-ancestors 'none'; sandbox",
      );
    }
  });

  it('sends HSTS on every response when the site is served over https', async () => {
    for (const path of ['/page', '/api', '/icon.svg', '/go']) {
      const res = await app(true).request(path);
      expect(res.headers.get('strict-transport-security'), path).toBe('max-age=31536000; includeSubDomains');
      expect((await app(false).request(path)).headers.get('strict-transport-security'), path).toBeNull();
    }
  });
});
