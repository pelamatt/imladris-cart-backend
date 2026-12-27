// Imladris Archives checkout server.
// Prices, stock and shipping always come from Airtable, never from the shopper's browser.
//
// Settings (Render > Environment):
//   AIRTABLE_API_KEY, AIRTABLE_BASE_ID            already set
//   PAYPAL_CLIENT_ID, PAYPAL_SECRET               from your PayPal business account. They turn on the "Pay with PayPal" button
//   PAYPAL_ENV                                    "live" or "sandbox" (for testing)
//   SITE_URL                                      https://www.imladrisarchives.com
// Optional:
//   SESSION_SECRET      any long random text; signs the "sign in" codes
//   AIRTABLE_EMAILS_TABLE   "Emails" turns the store's emails on (order confirmations, tracking, sign-in codes). Each email
//                       becomes a row in that table, and the Airtable automation "Store emails" sends it. Leave this out to turn them off
//   SHOP_EMAIL          gets a copy when something sells
//   STRIPE_KEY          the secret key from the store's Stripe account. Turns on the "Pay with card" button
//   EXTRA_ORIGINS       other addresses the store may run on, like the private preview, split by commas

import express from 'express';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const HOLD_MIN = 35;
const REC = /^rec[A-Za-z0-9]{14}$/;
const TOKEN = /^[a-f0-9]{40}$/;
const EMAIL = /^[^\s@'"\\<>()]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
const NO_SHIP = new Set(['BY', 'CU', 'IR', 'KP', 'RU', 'SY']);
const NEEDS_STATE = new Set(['US', 'CA', 'AU']);

// ---------- shipping math (the cart page uses the same rules) ----------
export function packageFor(p) {
  const tier = p.tier || '';
  if (tier === 'FlatPack') return 'Flat';
  if (tier === 'Tube-S') return 'Small tube';
  if (tier === 'Tube-M') return 'Medium tube';
  if (tier === 'Tube-L' || tier === 'Tube-XL') return 'Large tube';
  if (['Comic', 'Handbill', 'Other'].includes(p.type)) return 'Flat';
  const s = String(p.size || '').replace(/(\d+)\s+(\d)\/(\d)/g, (_, a, b, c) => +a + b / c);
  const m = s.match(/(\d+(?:\.\d+)?)["”'\s]*[x×]\s*(\d+(?:\.\d+)?)/i);
  if (!m) return 'Medium tube';
  const [a, b] = [+m[1], +m[2]].sort((x, y) => x - y);
  if (a <= 12 && b <= 17) return 'Flat';
  if (a <= 18) return 'Small tube';
  if (a <= 25) return 'Medium tube';
  return 'Large tube';
}
// Frames, canvas, mounted prints, bigger original art and the odd ball need a shipping quote. The store pages have the same rule.
export const needsQuote = (p) => !!p.framed || (!p.tier && (/canvas|gatorboard|basketball/i.test(`${p.medium || ''} ${p.name || ''}`) || (p.type === 'Original' && packageFor(p) !== 'Flat')));
export const regionFor = (c) => (c === 'US' ? 'US' : c === 'CA' ? 'Canada' : 'Everywhere else');
const TUBES = ['Small tube', 'Medium tube', 'Large tube'];

export function shippingFor(items, options, country) {
  const rows = options.filter((o) => o.region === regionFor(country));
  const row = (name) => rows.find((o) => o.pkg === name);
  const pk = items.map(packageFor);
  const tubes = pk.filter((x) => x !== 'Flat');
  const flats = pk.length - tubes.length;
  let ship = 0;
  if (tubes.length) {
    const r = row(TUBES[Math.max(...tubes.map((t) => TUBES.indexOf(t)))]);
    if (!r) return null;
    ship += r.first + r.extra * (tubes.length - 1);
  }
  if (flats) {
    const r = row('Flat');
    if (!r) return null;
    ship += r.first + r.extra * (flats - 1);
  }
  const subtotal = items.reduce((s, i) => s + i.price, 0);
  const ins = Math.max(0, ...rows.map((r) => r.insurance || 0)) * Math.ceil(Math.max(0, subtotal - 10000) / 10000);
  return { shipping: ship, insurance: ins };
}

// ---------- helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cents = (v) => Math.round(Number(v || 0) * 100);
const dollars = (c) => (c / 100).toFixed(2);
// Same clean-up as the store pages: no doubled spaces, no auction-house item codes.
export const title = (n) => String(n ?? '').replace(/\s+/g, ' ').trim().replace(/^\d\w\d{3,4}\s+/, '').replace(/[\s!]*Item#\s*\d+$/i, '');
const clean = (v, max = 120) => String(v ?? '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, max);
const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
class Oops extends Error {
  constructor(code, status = 400, extra = {}) { super(code); this.code = code; this.status = status; this.extra = extra; }
}

// ---------- Airtable ----------
function airtable(env) {
  const root = `${env.AIRTABLE_URL || 'https://api.airtable.com'}/v0/${env.AIRTABLE_BASE_ID}`;
  let last = Promise.resolve();
  const gap = Number(env.AIRTABLE_GAP_MS ?? 220); // Airtable allows 5 calls a second
  async function call(path, opt = {}) {
    const turn = last.then(() => sleep(gap));
    last = turn.catch(() => {});
    await turn;
    for (let i = 0; ; i++) {
      const res = await fetch(root + path, {
        ...opt,
        headers: { Authorization: `Bearer ${env.AIRTABLE_API_KEY}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) return res.json();
      if ((res.status === 429 || res.status >= 500) && i < 3) { await sleep(gap ? 1500 * (i + 1) : 5); continue; }
      throw new Error(`Airtable ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
  }
  const t = (name) => '/' + encodeURIComponent(name);
  return {
    async find(table, formula, max = 100) {
      const out = [];
      let offset;
      do {
        const q = new URLSearchParams({ filterByFormula: formula, pageSize: String(Math.min(100, max)) });
        if (offset) q.set('offset', offset);
        const d = await call(`${t(table)}?${q}`);
        out.push(...d.records);
        offset = d.offset;
      } while (offset && out.length < max);
      return out.slice(0, max);
    },
    async update(table, records) {
      for (let i = 0; i < records.length; i += 10)
        await call(t(table), { method: 'PATCH', body: JSON.stringify({ records: records.slice(i, i + 10), typecast: true }) });
    },
    async create(table, list) {
      const out = [];
      for (let i = 0; i < list.length; i += 10) {
        const d = await call(t(table), { method: 'POST', body: JSON.stringify({ records: list.slice(i, i + 10).map((fields) => ({ fields })), typecast: true }) });
        out.push(...d.records);
      }
      return out;
    },
  };
}

// ---------- payments ----------
function paypal(env) {
  const root = env.PAYPAL_URL || (env.PAYPAL_ENV === 'sandbox' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com');
  let tok, until = 0;
  async function auth() {
    if (tok && Date.now() < until) return tok;
    const res = await fetch(`${root}/v1/oauth2/token`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_SECRET}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`PayPal sign-in failed (${res.status}). Check PAYPAL_CLIENT_ID, PAYPAL_SECRET and PAYPAL_ENV.`);
    const d = await res.json();
    tok = d.access_token;
    until = Date.now() + (d.expires_in - 120) * 1000;
    return tok;
  }
  async function call(method, path, body, id) {
    const res = await fetch(root + path, {
      method,
      headers: { Authorization: `Bearer ${await auth()}`, 'Content-Type': 'application/json', Prefer: 'return=representation', ...(id && { 'PayPal-Request-Id': id }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(25000),
    });
    const d = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, d, issue: d?.details?.[0]?.issue || d?.name };
  }
  const usd = (c) => ({ currency_code: 'USD', value: dollars(c) });
  const link = (d) => (d.links || []).find((l) => l.rel === 'payer-action' || l.rel === 'approve')?.href;
  const read = (d) => {
    const cap = (d.purchase_units || []).flatMap((u) => u.payments?.captures || []).find((c) => ['COMPLETED', 'PENDING'].includes(c.status));
    if (cap) return { state: cap.status === 'COMPLETED' ? 'paid' : 'pending', amount: cents(cap.amount.value), ref: cap.id };
    if (d.status === 'APPROVED') return { state: 'approved' };
    if (d.status === 'VOIDED') return { state: 'dead' };
    return { state: 'open', url: link(d) };
  };
  return {
    name: 'paypal',
    // Tells PayPal where to report payments, so a sale still goes through if the buyer closes the tab.
    async listen(url) {
      const r = await call('GET', '/v1/notifications/webhooks');
      if (!r.ok) throw new Error(`Couldn't read PayPal webhooks: ${r.status}`);
      if ((r.d.webhooks || []).some((w) => w.url === url)) return;
      const m = await call('POST', '/v1/notifications/webhooks', { url, event_types: ['CHECKOUT.ORDER.APPROVED', 'PAYMENT.CAPTURE.COMPLETED'].map((name) => ({ name })) });
      if (!m.ok) throw new Error(`Couldn't set up the PayPal webhook: ${m.status} ${m.issue}`);
    },
    async start({ order, number, items, shipping, total, to, returnUrl, cancelUrl }) {
      const r = await call('POST', '/v2/checkout/orders', {
        intent: 'CAPTURE',
        purchase_units: [{
          custom_id: order, invoice_id: number, description: `Imladris Archives order ${number}`,
          amount: { ...usd(total), breakdown: { item_total: usd(total - shipping), shipping: usd(shipping) } },
          items: items.map((i) => ({ name: i.name.slice(0, 120), quantity: '1', unit_amount: usd(i.price), category: 'PHYSICAL_GOODS' })),
          shipping: {
            name: { full_name: to.name },
            address: { address_line_1: to.line1, ...(to.line2 && { address_line_2: to.line2 }), admin_area_2: to.city, ...(to.state && { admin_area_1: to.state }), ...(to.postal && { postal_code: to.postal }), country_code: to.country },
          },
        }],
        payment_source: { paypal: { experience_context: { brand_name: 'Imladris Archives', shipping_preference: 'SET_PROVIDED_ADDRESS', user_action: 'PAY_NOW', return_url: returnUrl, cancel_url: cancelUrl } } },
      }, `new-${order}`);
      if (!r.ok) {
        const bad = JSON.stringify(r.d.details || '');
        if (/address|postal|state|city|country/i.test(bad)) throw new Oops('bad_address', 422);
        throw new Error(`PayPal wouldn't start the payment: ${r.status} ${r.issue} ${bad.slice(0, 300)}`);
      }
      return { id: r.d.id, url: link(r.d) };
    },
    async status(id) {
      const r = await call('GET', `/v2/checkout/orders/${encodeURIComponent(id)}`);
      if (r.status === 404) return { state: 'dead' };
      if (!r.ok) throw new Error(`PayPal lookup failed: ${r.status}`);
      return read(r.d);
    },
    async capture(id, order) {
      const r = await call('POST', `/v2/checkout/orders/${encodeURIComponent(id)}/capture`, {}, `take-${order}`);
      if (r.ok) return read(r.d);
      if (r.issue === 'ORDER_ALREADY_CAPTURED') return this.status(id);
      if (r.issue === 'INSTRUMENT_DECLINED') return { state: 'declined', url: link(r.d) };
      if (r.issue === 'ORDER_NOT_APPROVED') return { state: 'open' };
      throw new Error(`PayPal wouldn't take the payment: ${r.status} ${r.issue}`);
    },
  };
}

function stripe(env) {
  const root = env.STRIPE_URL || 'https://api.stripe.com';
  const flat = (o, pre = '', out = new URLSearchParams()) => {
    for (const [k, v] of Object.entries(o)) {
      const key = pre ? `${pre}[${k}]` : k;
      if (v && typeof v === 'object') flat(v, key, out);
      else if (v !== undefined && v !== '') out.set(key, String(v));
    }
    return out;
  };
  // The version is spelled out so a change on Stripe's side can't change how this works.
  async function call(method, path, body, id) {
    const res = await fetch(root + path, {
      method,
      headers: { Authorization: `Bearer ${env.STRIPE_KEY}`, 'Stripe-Version': '2026-12-16.endive', 'Content-Type': 'application/x-www-form-urlencoded', ...(id && { 'Idempotency-Key': id }) },
      body: body && flat(body).toString(),
      signal: AbortSignal.timeout(25000),
    });
    const d = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, d, why: `${res.status} ${d?.error?.message || ''}` };
  }
  const page = (id) => `/v1/checkout/sessions/${encodeURIComponent(id)}`;
  async function status(id) {
    const r = await call('GET', `${page(id)}?expand%5B%5D=payment_intent`);
    if (r.status === 404) return { state: 'dead' };
    if (!r.ok) throw new Error(`Stripe lookup failed: ${r.why}`);
    const { status: at, url, payment_intent: p } = r.d;
    if (at === 'open') return { state: 'open', url };
    const state = (at === 'complete' && { requires_capture: 'approved', succeeded: 'paid', processing: 'pending' }[p?.status]) || 'dead';
    return { state, amount: p?.amount_received, ref: p?.id };
  }
  return {
    name: 'stripe',
    status,
    // Tells Stripe where to report payments, so a sale still goes through if the buyer closes the tab.
    async listen(url) {
      const r = await call('GET', '/v1/webhook_endpoints?limit=100');
      if (!r.ok) throw new Error(`Couldn't read Stripe webhooks: ${r.why}`);
      if (r.d.data.some((w) => w.url === url && w.status === 'enabled')) return;
      const m = await call('POST', '/v1/webhook_endpoints', { url, enabled_events: ['checkout.session.completed'] });
      if (!m.ok) throw new Error(`Couldn't set up the Stripe webhook: ${m.why}`);
    },
    async start({ order, number, items, shipping, email, to, returnUrl, cancelUrl }) {
      const line = (name, amount) => ({ quantity: 1, price_data: { currency: 'usd', unit_amount: amount, product_data: { name } } });
      const r = await call('POST', '/v1/checkout/sessions', {
        mode: 'payment', customer_email: email, client_reference_id: order,
        // Cards, Apple Pay and Google Pay, which all cost 2.9% + 30 cents. Link's left out because it adds pay-later and bank choices of its own.
        allowed_payment_method_types: ['card'], wallet_options: { link: { display: 'never' } },
        branding_settings: { display_name: 'Imladris Archives', background_color: '#a9bfae', button_color: '#000000', border_style: 'rectangular', font_family: 'lora' }, // the cart page's colors
        adaptive_pricing: { enabled: false }, // everyone pays in US dollars
        line_items: [...items.map((i) => line(i.name.slice(0, 200), i.price)), ...(shipping ? [line('Shipping and insurance', shipping)] : [])],
        payment_intent_data: {
          capture_method: 'manual', // only holds the money at first. capture() takes it once we know the posters are still here
          description: `Imladris Archives order ${number}`, metadata: { store: 'imladris', order, number },
          shipping: { name: to.name, address: { line1: to.line1, line2: to.line2, city: to.city, state: to.state, postal_code: to.postal, country: to.country } },
        },
        expires_at: Math.floor(Date.now() / 1000) + 31 * 60, // Stripe's shortest is 30 minutes. We hold the posters for 35
        success_url: returnUrl, cancel_url: cancelUrl,
      }, `new-${order}`);
      if (!r.ok) throw new Error(`Stripe wouldn't start the payment: ${r.why}`);
      return { id: r.d.id, url: r.d.url };
    },
    async capture(id) {
      const { ref } = await status(id);
      const r = await call('POST', `/v1/payment_intents/${ref}/capture`, {});
      if (r.ok && r.d.status === 'succeeded') return { state: 'paid', amount: r.d.amount_received, ref };
      const now = await status(id);
      if (now.state === 'approved') throw new Error(`Stripe wouldn't take the payment: ${r.why}`);
      return now;
    },
    // Lets go of the money when a poster turns out to be gone, so the buyer's never charged.
    async drop(id) {
      const { state, ref } = await status(id);
      if (state !== 'approved') return;
      const r = await call('POST', `/v1/payment_intents/${ref}/cancel`, {});
      if (!r.ok) throw new Error(`Stripe wouldn't let go of the payment: ${r.why}`);
    },
    // Closes a payment page that's still open, so nobody can pay for a poster after it's back on the shelf.
    async close(id) {
      const r = await call('POST', `${page(id)}/expire`, {});
      return r.ok ? { state: 'dead' } : status(id);
    },
  };
}

// ---------- the store ----------
export function createStore(env = process.env) {
  const db = airtable(env);
  const site = (env.SITE_URL || 'https://www.imladrisarchives.com').replace(/\/$/, '');
  const secret = env.SESSION_SECRET || crypto.createHash('sha256').update(`imladris:${env.AIRTABLE_API_KEY || ''}`).digest('hex');
  const T = {
    products: env.AIRTABLE_PRODUCTS_TABLE || 'Products', orders: env.AIRTABLE_ORDERS_TABLE || 'Orders',
    items: env.AIRTABLE_ORDER_ITEMS_TABLE || 'OrderItems', options: 'Shipping Options', emails: env.AIRTABLE_EMAILS_TABLE,
  };
  const S = env.STRIPE_KEY ? stripe(env) : null, P = env.PAYPAL_CLIENT_ID && env.PAYPAL_SECRET ? paypal(env) : null;
  const ways = [S, P].filter(Boolean), pay = ways[0] || null; // buyers pick one in the cart. Card comes first
  const payOf = (o) => (/^cs_/.test(o.fields.PaymentId) ? S : o.fields.PaymentId ? P : null); // whoever started that order finishes it
  const canEmail = !!T.emails;

  // One thing at a time, so two people can't grab the same poster.
  let chain = Promise.resolve();
  const oneAtATime = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };

  const product = (r) => {
    const f = r.fields;
    return {
      id: r.id, name: clean(title(f.Name), 250), price: cents(f.Price), status: f.Status || '', hold: f.HoldUntil ? Date.parse(f.HoldUntil) : 0,
      qty: f.Quantity ?? 1, size: f.Size, type: [].concat(f.Type || [])[0], tier: f['Shipping Tier'], medium: clean(f.Medium, 120),
      framed: String(f['Framed/Unframed'] || '').trim().toLowerCase() === 'framed',
      artist: clean(f.Artist, 80), image: f.Cover?.[0]?.thumbnails?.large?.url || null,
    };
  };
  const free = (p, now = Date.now()) => p.qty > 0 && (p.status === 'Available' || (p.status === 'On Hold' && p.hold && p.hold < now));
  const products = async (ids) => {
    if (!ids.length) return [];
    const rows = await db.find(T.products, `OR(${ids.map((i) => `RECORD_ID()='${i}'`).join(',')})`, ids.length);
    return ids.map((i) => rows.find((r) => r.id === i)).filter(Boolean).map(product);
  };
  let optCache, optAt = 0;
  const options = async () => {
    if (optCache && Date.now() - optAt < 5 * 60000) return optCache;
    optCache = (await db.find(T.options, 'TRUE()')).map(({ fields: f }) => ({ pkg: f.Package, region: f.Region, first: cents(f['First item']), extra: cents(f['Each extra item']), insurance: cents(f['Insurance per $100']) }));
    optAt = Date.now();
    return optCache;
  };

  async function quote(ids, country) {
    ids = [...new Set(ids)];
    if (!ids.length || ids.length > 25 || !ids.every((i) => REC.test(i))) throw new Oops('bad_cart');
    if (!/^[A-Z]{2}$/.test(country) || NO_SHIP.has(country)) throw new Oops('cant_ship_there', 422);
    const list = await products(ids);
    const gone = ids.filter((i) => !list.some((p) => p.id === i)).concat(list.filter((p) => !free(p)).map((p) => p.id));
    if (gone.length) throw new Oops('not_available', 409, { items: gone });
    const ask = list.filter((p) => needsQuote(p) || p.price < 50).map((p) => p.id);
    if (ask.length) throw new Oops('needs_quote', 409, { items: ask });
    const s = shippingFor(list, await options(), country);
    if (!s) throw new Oops('cant_ship_there', 422);
    const subtotal = list.reduce((n, p) => n + p.price, 0);
    return { list, subtotal, ...s, total: subtotal + s.shipping + s.insurance };
  }

  function address(c = {}) {
    const to = {
      name: clean(c.name, 100), email: clean(c.email, 254).toLowerCase(), phone: clean(c.phone, 30),
      line1: clean(c.line1), line2: clean(c.line2), city: clean(c.city, 80), state: clean(c.state, 60), postal: clean(c.postal, 20), country: clean(c.country, 2).toUpperCase(),
    };
    const miss = ['name', 'line1', 'city', 'country'].filter((k) => !to[k]);
    if (!EMAIL.test(to.email)) miss.push('email');
    if (NEEDS_STATE.has(to.country) && !to.state) miss.push('state');
    if (['US', 'CA', 'GB', 'AU', 'DE', 'FR'].includes(to.country) && !to.postal) miss.push('postal');
    if (miss.length) throw new Oops('missing', 422, { fields: miss });
    return to;
  }

  const hold = (list, until) => db.update(T.products, list.map((p) => ({ id: p.id, fields: { Status: 'On Hold', HoldUntil: until } })));
  // Only lets go of posters this order is still holding.
  async function release(order) {
    const until = Date.parse(order.fields.HoldUntil || '');
    const list = (await products(orderIds(order))).filter((p) => p.status === 'On Hold' && p.hold === until);
    if (list.length) await db.update(T.products, list.map((p) => ({ id: p.id, fields: { Status: 'Available', HoldUntil: null } })));
  }
  const orderIds = (o) => String(o.fields.CartIds || '').split(',').filter((i) => REC.test(i));
  const byToken = async (token) => {
    if (!TOKEN.test(token || '')) throw new Oops('not_found', 404);
    const [o] = await db.find(T.orders, `{Token}='${token}'`, 1);
    if (!o) throw new Oops('not_found', 404);
    return o;
  };

  const TRACK = {
    USPS: (n) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}`, UPS: (n) => `https://www.ups.com/track?tracknum=${n}`,
    FedEx: (n) => `https://www.fedex.com/fedextrack/?trknbr=${n}`, DHL: (n) => `https://www.dhl.com/us-en/home/tracking.html?tracking-id=${n}`,
  };
  function view(o) {
    const f = o.fields, n = clean(f.TrackingNumber, 60).replace(/\s/g, '');
    const s = f.Status;
    const stage = s === 'Refunded' || s === 'Canceled' || s === 'Expired' ? s.toLowerCase()
      : n || s === 'Fulfilled' ? 'shipped' : s === 'Paid' ? 'packing' : s === 'Hold' ? 'pending' : 'unpaid';
    return {
      number: f.OrderNumber, stage, placed: f.PaidAt || o.createdTime, items: String(f.ItemsSummary || '').split('\n').filter(Boolean),
      total: f.AmountTotal || 0, shipping: f.ShippingAmount || 0, to: [f.ShippingName, f.ShippingCity, f.ShippingState, f.ShippingCountry].filter(Boolean).join(', '),
      carrier: f.Carrier || '', tracking: n, trackUrl: n && TRACK[f.Carrier] ? TRACK[f.Carrier](encodeURIComponent(n)) : '', shipped: f.ShippedDate || '',
    };
  }

  // Emails are written in Markdown, which Airtable's email step turns into a tidy layout. In there every new line starts a new
  // paragraph, so lines that belong together are split with <br>. md() keeps names and addresses as plain text, so a star or
  // bracket in one can't change the layout or add a link.
  const BR = '<br>';
  const md = (t) => String(t ?? '').replace(/[*~<>\\`]+/g, ' ').replace(/\[/g, '(').replace(/\]/g, ')').replace(/ {2,}/g, ' ').trim().replace(/_/g, '\\_');
  const money = (v) => [
    ...v.items.map((i) => md(i.replace(/ \| (\$[\d.]+)$/, ', $1'))),
    ...(v.shipping ? [`${v.total - v.shipping > 10000 ? 'Shipping and insurance' : 'Shipping'}, $${dollars(v.shipping)}`] : []),
    `**Total paid: $${dollars(v.total)}**`,
  ].join(BR);
  const links = `[See your order](${site}/my-orders) or [ask us a question](${site}/contact-us)`;
  async function email(to, subject, parts) {
    if (!canEmail || !to) return false;
    try {
      await db.create(T.emails, [{ Subject: subject, To: to, Message: parts.filter(Boolean).join('\n\n'), Status: 'To send', Written: new Date().toISOString() }]);
      return true;
    } catch (e) { console.error('Email failed:', e.message); return false; }
  }

  // "from" is the store address the shopper is on, so the payment page sends them back to the same one (their cart lives there).
  async function start({ items, customer, expected, previous, using }, from = '') {
    const by = using ? ways.find((p) => p.name === using) : pay;
    if (!by) throw new Oops('payments_off', 503);
    const to = address(customer);
    if (previous) {
      const was = await cancel(previous).catch(() => null);
      if (was && ['packing', 'pending', 'shipped'].includes(was.stage)) return { already: previous };
    }
    return oneAtATime(async () => {
      const q = await quote(items || [], to.country);
      if (expected !== undefined && Number(expected) !== q.total)
        throw new Oops('price_changed', 409, { subtotal: q.subtotal, shipping: q.shipping, insurance: q.insurance, total: q.total });
      const token = crypto.randomBytes(20).toString('hex');
      const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
      const number = 'IA-' + Array.from(crypto.randomBytes(6), (b) => abc[b % abc.length]).join('');
      const until = new Date(Math.floor(Date.now() / 1000) * 1000 + HOLD_MIN * 60000).toISOString();
      const shipping = q.shipping + q.insurance;
      const [order] = await db.create(T.orders, [{
        Name: `${number} ${to.name}`, OrderNumber: number, Token: token, Status: 'Created', Email: to.email, Currency: 'USD', AmountTotal: q.total, ShippingAmount: shipping,
        ShippingName: to.name, ShippingLine1: to.line1, ShippingLine2: to.line2, ShippingCity: to.city, ShippingState: to.state, ShippingPostal: to.postal, ShippingCountry: to.country,
        ...(to.phone && { ShippingPhone: to.phone }), HoldUntil: until, CartIds: q.list.map((p) => p.id).join(','),
        ItemsSummary: q.list.map((p) => `${p.name} | $${dollars(p.price)}`).join('\n'),
      }]);
      try {
        await hold(q.list, until);
        const p = await by.start({
          order: order.id, number, items: q.list, shipping, total: q.total, email: to.email, to,
          returnUrl: `${from || site}/order-complete?o=${token}`, cancelUrl: `${from || site}/cart?canceled=${token}`,
        });
        if (!p.url) throw new Error('No payment link came back');
        await db.update(T.orders, [{ id: order.id, fields: { PaymentId: p.id } }]);
        return { number, token, url: p.url, total: q.total };
      } catch (e) {
        await release(order).catch((x) => console.error('Release failed:', x.message));
        await db.update(T.orders, [{ id: order.id, fields: { Status: 'Failed' } }]).catch(() => {});
        throw e;
      }
    });
  }

  // Safe to call as often as you like. It only takes the money once and only makes one sale.
  const finish = (token) => oneAtATime(async () => settle(await byToken(token)));
  async function settle(o) {
    const f = o.fields;
    if (!['Created', 'Hold', 'Expired'].includes(f.Status)) return view(o);
    const by = payOf(o);
    if (!by) return view(o);
    let p = await by.status(f.PaymentId);
    if (p.state === 'approved') {
      const until = Date.parse(f.HoldUntil || '');
      const list = await products(orderIds(o));
      const ok = list.length === orderIds(o).length && list.every((x) => free(x) || (x.status === 'On Hold' && x.hold === until));
      if (!ok) {
        await by.drop?.(f.PaymentId);
        await release(o);
        await db.update(T.orders, [{ id: o.id, fields: { Status: 'Canceled' } }]);
        return { ...view(o), stage: 'canceled', reason: 'sold' };
      }
      p = await by.capture(f.PaymentId, o.id);
    }
    if (p.state === 'declined') return { ...view(o), stage: 'declined', url: p.url };
    if (p.state === 'pending') {
      const later = new Date(Math.floor(Date.now() / 1000) * 1000 + 10 * 86400000).toISOString();
      const list = await products(orderIds(o));
      await hold(list, later);
      o.fields = { ...f, Status: 'Hold', HoldUntil: later };
      await db.update(T.orders, [{ id: o.id, fields: { Status: 'Hold', HoldUntil: later } }]);
      return view(o);
    }
    if (p.state !== 'paid') return { ...view(o), ...(p.url && { url: p.url }) };

    const list = await products(orderIds(o));
    const paidAt = new Date().toISOString();
    const note = p.amount !== f.AmountTotal ? `\nCHECK THIS: the payment was $${dollars(p.amount)}, not $${dollars(f.AmountTotal)}` : '';
    o.fields = { ...f, Status: 'Paid', PaidAt: paidAt, AmountTotal: p.amount, ItemsSummary: f.ItemsSummary + note };
    await db.update(T.orders, [{ id: o.id, fields: { Status: 'Paid', PaidAt: paidAt, AmountTotal: p.amount, ItemsSummary: o.fields.ItemsSummary, HoldUntil: null } }]);
    await db.update(T.products, list.map((x) => ({ id: x.id, fields: { Status: 'Sold', Quantity: 0, HoldUntil: null, 'Sold for': x.price / 100 } })));
    if (!f.OrderItems?.length) await db.create(T.items, list.map((x) => ({ Name: x.name, Price: x.price, Qty: 1, Order: [o.id], Product: [x.id] })));
    const v = view(o);
    await email(f.Email, `We got your order ${v.number}`, ["Thanks for your order! We'll pack it up and send you tracking when it ships, usually in 5 to 7 days.", `**Order ${v.number}**`, money(v), `Shipping to: ${md(v.to)}`, links]);
    const place = [f.ShippingName, f.ShippingLine1, f.ShippingLine2, [f.ShippingCity, [f.ShippingState, f.ShippingPostal].filter(Boolean).join(' ')].filter(Boolean).join(', '), f.ShippingCountry, f.ShippingPhone];
    await email(env.SHOP_EMAIL, `You sold something: ${v.number}`, [`**${md(f.ShippingName)}** just bought from the shop.`, money(v), ['**Ship it to**', ...place.filter(Boolean).map(md)].join(BR), `Their email: ${md(f.Email)}`, "When it's on its way, add the carrier and tracking number to this order in Airtable (the Orders tab). The buyer gets an email with the tracking."]);
    return v;
  }

  const cancel = (token) => oneAtATime(async () => {
    const o = await byToken(token);
    if (o.fields.Status !== 'Created') return view(o);
    if (await paidFor(o)) return settle(o);
    await release(o);
    await db.update(T.orders, [{ id: o.id, fields: { Status: 'Expired' } }]);
    return { ...view(o), stage: 'expired' };
  });
  // True if they've paid. If they haven't, this also closes the payment page, so it's safe to put the posters back.
  async function paidFor(o) {
    const by = payOf(o), id = o.fields.PaymentId;
    if (!by) return false;
    let p = await by.status(id);
    if (p.state === 'open' && by.close) {
      p = await by.close(id);
      if (p.state === 'open') throw new Error("The payment page wouldn't close"); // keep holding the posters and try again later
    }
    return ['approved', 'paid', 'pending'].includes(p.state);
  }

  // Finishes payments people walked away from, and puts posters back when a hold runs out.
  let sweptAt = 0;
  async function sweep(force) {
    if (!force && Date.now() - sweptAt < 2 * 60000) return;
    sweptAt = Date.now();
    await oneAtATime(async () => {
      const old = await db.find(T.orders, `AND(OR({Status}='Created',{Status}='Hold'),{Token}!='',{HoldUntil}!='',IS_BEFORE({HoldUntil},NOW()))`);
      for (const o of old) {
        try {
          let v = await settle(o);
          if (v.stage === 'unpaid' && await paidFor(o)) v = await settle(o);
          if (['unpaid', 'pending', 'declined'].includes(v.stage)) {
            await release(o);
            await db.update(T.orders, [{ id: o.id, fields: { Status: 'Expired' } }]);
          }
        } catch (e) { console.error('Sweep:', o.id, e.message); }
      }
      const stuck = await db.find(T.products, `AND({Status}='On Hold',{HoldUntil}!='',IS_BEFORE({HoldUntil},DATEADD(NOW(),-5,'minutes')))`);
      if (stuck.length) await db.update(T.products, stuck.map((r) => ({ id: r.id, fields: { Status: 'Available', HoldUntil: null } })));
      await shipped();
    });
  }

  // Once you type a carrier and tracking number into an order, this marks it shipped and emails the buyer.
  async function shipped() {
    const list = await db.find(T.orders, `AND({Status}='Paid',{Token}!='',{TrackingNumber}!='',{Carrier}!='')`);
    for (const o of list) {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), when = o.fields.ShippedDate || today; // Matt's date, not London's
      o.fields = { ...o.fields, Status: 'Fulfilled', ShippedDate: when };
      await db.update(T.orders, [{ id: o.id, fields: { Status: 'Fulfilled', ShippedDate: when } }]);
      const v = view(o), by = v.carrier === 'Other' ? '' : ` with ${v.carrier}`;
      await email(o.fields.Email, `Your order ${v.number} is on its way`, [`Good news, your order shipped${by}.`, `**Tracking number:** ${v.trackUrl ? `[${md(v.tracking)}](${v.trackUrl})` : md(v.tracking)}`, [`**Order ${v.number}**`, ...v.items.map((x) => md(x.replace(/ \| \$[\d.]+$/, '')))].join(BR), links]);
    }
  }

  // Looks a payment up by its own number. The message itself is never trusted.
  async function nudge(paymentId) {
    if (!/^[A-Za-z0-9_-]{8,120}$/.test(paymentId || '')) return;
    const [o] = await db.find(T.orders, `{PaymentId}='${esc(paymentId)}'`, 1);
    if (o) await oneAtATime(async () => settle((await db.find(T.orders, `RECORD_ID()='${o.id}'`, 1))[0]));
  }

  async function track(number, mail) {
    number = String(number || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^IA/, '');
    mail = String(mail || '').trim().toLowerCase();
    if (!/^[A-Z0-9]{6}$/.test(number) || !EMAIL.test(mail)) throw new Oops('not_found', 404);
    const [o] = await db.find(T.orders, `AND({OrderNumber}='IA-${number}',LOWER({Email})='${esc(mail)}')`, 1);
    if (!o) throw new Oops('not_found', 404);
    return view(o);
  }

  // ---- sign in with an emailed code ----
  const mac = (s) => crypto.createHmac('sha256', secret).update(s).digest();
  const slot = () => Math.floor(Date.now() / 600000);
  const code = (mail, s) => String(mac(`code|${mail}|${s}`).readUInt32BE(0) % 1000000).padStart(6, '0');
  async function login(mail) {
    mail = String(mail || '').trim().toLowerCase();
    if (!canEmail) throw new Oops('login_off', 503);
    if (!EMAIL.test(mail)) throw new Oops('missing', 422, { fields: ['email'] });
    const ok = await email(mail, `Your sign-in code is ${code(mail, slot())}`, [`Your Imladris Archives sign-in code is **${code(mail, slot())}**.`, 'It works for 10 minutes. If you didn\'t ask for it, you can ignore this email.']);
    if (!ok) throw new Oops('email_failed', 502);
  }
  function verify(mail, given) {
    mail = String(mail || '').trim().toLowerCase();
    const g = Buffer.from(String(given || '').replace(/\D/g, '').padStart(6, 'x').slice(0, 12));
    const ok = [slot(), slot() - 1].some((s) => { const c = Buffer.from(code(mail, s)); return c.length === g.length && crypto.timingSafeEqual(c, g); });
    if (!ok || !EMAIL.test(mail)) throw new Oops('wrong_code', 401);
    const body = Buffer.from(JSON.stringify({ e: mail, x: Date.now() + 60 * 86400000 })).toString('base64url');
    return { session: `${body}.${mac('session|' + body).toString('base64url')}`, email: mail };
  }
  function who(session) {
    const [body, sig] = String(session || '').split('.');
    const want = mac('session|' + body), got = Buffer.from(sig || '', 'base64url');
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) throw new Oops('signed_out', 401);
    const d = JSON.parse(Buffer.from(body, 'base64url'));
    if (d.x < Date.now()) throw new Oops('signed_out', 401);
    return d.e;
  }
  async function mine(session) {
    const mail = who(session);
    const rows = await db.find(T.orders, `AND(LOWER({Email})='${esc(mail)}',{OrderNumber}!='',OR({Status}='Paid',{Status}='Fulfilled',{Status}='Refunded',{Status}='Hold'))`);
    return { email: mail, orders: rows.map(view).sort((a, b) => (a.placed < b.placed ? 1 : -1)) };
  }

  return { site, pay, ways, canEmail, quote, start, finish, cancel, sweep, nudge, track, login, verify, mine };
}

// ---------- web server ----------
export function createApp(env = process.env, store = createStore(env)) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  const okOrigin = (o) => {
    try { const h = new URL(o).hostname; return h === 'imladrisarchives.com' || h.endsWith('.imladrisarchives.com') || h === 'imladrisarchives.softr.app' || (env.EXTRA_ORIGINS || '').split(',').includes(o); } catch { return false; }
  };
  app.use((req, res, next) => {
    const o = req.headers.origin;
    if (o && okOrigin(o)) {
      res.set({ 'Access-Control-Allow-Origin': o, Vary: 'Origin', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Max-Age': '86400' });
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  app.use(express.json({ limit: '64kb' }));

  const hits = new Map();
  setInterval(() => hits.clear(), 10 * 60000).unref();
  // Counts by visitor, and by email address too, so nobody can hammer one person's inbox or code.
  const limit = (name, max) => (req, res, next) => {
    const keys = [`${name}|ip|${req.ip}`];
    if (['login', 'verify', 'track'].includes(name)) keys.push(`${name}|mail|${String(req.body?.email).trim().toLowerCase()}`);
    let over = false;
    for (const k of keys) { const n = (hits.get(k) || 0) + 1; hits.set(k, n); if (n > max) over = true; }
    if (over) return res.status(429).json({ error: 'slow_down' });
    next();
  };
  const go = (fn) => async (req, res) => {
    try { res.json((await fn(req)) ?? { ok: true }); } catch (e) {
      if (e instanceof Oops) return res.status(e.status).json({ error: e.code, ...e.extra });
      console.error(req.path, e.message);
      res.status(500).json({ error: 'server' });
    }
  };

  app.get('/api/health', (_q, res) => {
    res.json({ ok: true, payments: store.pay?.name || 'off', ways: store.ways.map((p) => p.name), login: store.canEmail });
    store.sweep().catch((e) => console.error('Sweep:', e.message));
  });
  app.post('/api/cart/quote', limit('quote', 60), go(async ({ body }) => { const q = await store.quote(body.items || [], String(body.country || 'US')); return { subtotal: q.subtotal, shipping: q.shipping, insurance: q.insurance, total: q.total }; }));
  app.post('/api/checkout/start', limit('start', 15), go(({ body, headers }) => store.start(body, okOrigin(headers.origin) ? headers.origin.replace(/^http:/, 'https:') : '')));
  app.post('/api/checkout/finish', limit('finish', 60), go(({ body }) => store.finish(body.token)));
  app.post('/api/checkout/cancel', limit('cancel', 30), go(({ body }) => store.cancel(body.token)));
  app.post('/api/orders/track', limit('track', 12), go(({ body }) => store.track(body.number, body.email)));
  app.post('/api/login/start', limit('login', 5), go(({ body }) => store.login(body.email)));
  app.post('/api/login/verify', limit('verify', 8), go(({ body }) => store.verify(body.email, body.code)));
  app.get('/api/orders/mine', limit('mine', 60), go((req) => store.mine(String(req.headers.authorization || '').replace(/^Bearer /, ''))));
  app.post('/api/paypal/webhook', limit('hook', 200), go(async ({ body }) => {
    const r = body?.resource || {};
    await store.nudge(r.supplementary_data?.related_ids?.order_id || r.id);
  }));
  app.post('/api/stripe/webhook', limit('hook', 200), go(({ body }) => store.nudge(body?.data?.object?.id)));
  // Old "Buy now" links go to the poster's page now.
  app.get('/api/checkout/link', (req, res) => res.redirect(302, REC.test(req.query.id) ? `${store.site}/item-detail?recordId=${req.query.id}` : store.site));
  app.get('/', (_q, res) => res.redirect(302, store.site));
  app.use((_q, res) => res.status(404).json({ error: 'not_found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((e, _q, res, _n) => res.status(e.status || 500).json({ error: 'bad_request' }));
  return app;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const store = createStore();
  createApp(process.env, store).listen(process.env.PORT || 8787, () => console.log('Checkout server is up. Payments:', store.ways.map((p) => p.name).join(' and ') || 'off'));
  store.sweep(true).catch((e) => console.error('Sweep:', e.message));
  if (process.env.RENDER_EXTERNAL_URL) for (const p of store.ways) p.listen(`${process.env.RENDER_EXTERNAL_URL}/api/${p.name}/webhook`).catch((e) => console.error(e.message));
  setInterval(() => store.sweep(true).catch((e) => console.error('Sweep:', e.message)), 5 * 60000).unref();
}
