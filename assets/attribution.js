/*
 * YourOS acquisition attribution.
 *
 * Captures first-touch and last-touch acquisition context so that a lead that
 * arrives through a form can be credited to the channel that produced it.
 *
 * Privacy posture:
 * - First-party only. Nothing is written to a third-party domain by this file.
 * - No PII is read, stored, or derived here. Only campaign parameters, the
 *   referring host, and the landing path.
 * - No fingerprinting, no cross-site identifiers, no IP handling.
 * - Referrers are reduced to hostname + path. Query strings on the referrer are
 *   dropped because they can carry someone else's personal data.
 * - Storage is localStorage under one key with a 90-day expiry, which matches
 *   the longest sales cycle we actually attribute against.
 *
 * Loaded on every page by site-header.js.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.yourosAttribution = api;
    if (root.document) api.init();
  }
})(typeof globalThis !== 'undefined' ? globalThis : null, function () {
  'use strict';

  const STORAGE_KEY = 'youros.attribution.v1';
  const TTL_MS = 90 * 24 * 60 * 60 * 1000;

  // Fields we are willing to persist. Anything else in the query string is ignored.
  const CAMPAIGN_PARAMS = [
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
    'utm_id',
  ];
  const CLICK_ID_PARAMS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid', 'li_fat_id', 'ttclid'];
  const CAPTURED_PARAMS = CAMPAIGN_PARAMS.concat(CLICK_ID_PARAMS);

  const MAX_VALUE_CHARS = 200;

  /**
   * Explicit conversion-event taxonomy. These names are the contract between the
   * website, GA4, and The Grid. Adding a CTA does not add an event name; a new
   * event name is a deliberate change here and in docs/ACQUISITION-ATTRIBUTION.md.
   */
  const CONVERSION_EVENTS = {
    // Primary: a named human asked for work with enough context to follow up.
    LEAD_SUBMITTED: 'lead_submitted',
    // Secondary: intent signals that precede a lead but are not a lead.
    LEAD_FORM_STARTED: 'lead_form_started',
    // Qualified: the lead described the job, not just left contact details.
    QUALIFIED_LEAD_SUBMITTED: 'qualified_lead_submitted',
    // Primary contact intent: a visitor starts a call, text, or email to a BizTech.
    CONTACT_CLICKED: 'biztech_contact_click',
  };

  function clean(value) {
    if (typeof value !== 'string') return '';
    // Strip control characters, collapse whitespace, and cap length so a crafted
    // URL cannot push junk into the CRM.
    return value
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_VALUE_CHARS);
  }

  /** Reduce a referrer URL to host + path. Query and fragment are discarded. */
  function normalizeReferrer(referrer, currentHost) {
    const raw = clean(referrer);
    if (!raw) return { referrer: '', referrer_host: '' };
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return { referrer: '', referrer_host: '' };
    }
    if (!/^https?:$/.test(parsed.protocol)) return { referrer: '', referrer_host: '' };
    // Self-referrals are internal navigation, not an acquisition source.
    if (currentHost && parsed.host === currentHost) return { referrer: '', referrer_host: '' };
    const path = parsed.pathname === '/' ? '' : parsed.pathname;
    return {
      referrer: clean(parsed.host + path),
      referrer_host: clean(parsed.host),
    };
  }

  function parseParams(search) {
    const params = new URLSearchParams(search || '');
    const out = {};
    for (const key of CAPTURED_PARAMS) {
      const value = clean(params.get(key) || '');
      if (value) out[key] = value;
    }
    return out;
  }

  /**
   * Classify a touch into a channel so reporting does not depend on every
   * campaign being tagged correctly. Paid click IDs win over utm_medium because
   * a click ID is evidence of a paid click, while utm_medium is a hand-typed label.
   */
  function deriveChannel(touch) {
    if (touch.gclid || touch.gbraid || touch.wbraid) return 'paid_search_google';
    if (touch.msclkid) return 'paid_search_microsoft';
    if (touch.fbclid) return 'paid_social_meta';
    if (touch.li_fat_id) return 'paid_social_linkedin';
    if (touch.ttclid) return 'paid_social_tiktok';

    const medium = (touch.utm_medium || '').toLowerCase();
    if (/^(cpc|ppc|paid|paid_social|paidsocial|display|retargeting)$/.test(medium)) return 'paid_other';
    if (/^(email|newsletter)$/.test(medium)) return 'email';
    if (/^(social|organic_social)$/.test(medium)) return 'organic_social';
    if (/^(referral|partner|affiliate)$/.test(medium)) return 'referral';
    if (medium === 'organic') return 'organic_search';
    if (touch.utm_source) return 'campaign_other';

    const host = (touch.referrer_host || '').toLowerCase();
    if (!host) return 'direct';
    if (/(^|\.)(google|bing|duckduckgo|yahoo|ecosia|brave)\./.test(host)) return 'organic_search';
    if (/(^|\.)(facebook|instagram|linkedin|x|twitter|t|reddit|youtube|tiktok|threads)\./.test(host)) {
      return 'organic_social';
    }
    if (/(^|\.)(mail\.google|outlook\.(live|office)|mail\.yahoo)\./.test(host)) return 'email';
    return 'referral';
  }

  /** Build a touch record from a location-like object and a referrer string. */
  function buildTouch(location, referrer, now) {
    const host = (location && location.host) || '';
    const touch = Object.assign(
      {},
      parseParams(location && location.search),
      normalizeReferrer(referrer, host)
    );
    touch.landing_path = clean((location && location.pathname) || '/') || '/';
    touch.at = new Date(now).toISOString();
    touch.channel = deriveChannel(touch);
    return touch;
  }

  /**
   * A touch is only worth overwriting last-touch with if it actually carries
   * acquisition signal. Internal page-to-page navigation must not overwrite the
   * campaign that brought the visitor in.
   */
  function hasSignal(touch) {
    if (CAPTURED_PARAMS.some((key) => touch[key])) return true;
    return Boolean(touch.referrer_host);
  }

  function isExpired(record, now) {
    if (!record || !record.first_touch || !record.first_touch.at) return true;
    const started = Date.parse(record.first_touch.at);
    if (Number.isNaN(started)) return true;
    return now - started > TTL_MS;
  }

  /**
   * Pure reducer: given the stored record and a new touch, return the record to
   * store. Exported for tests so attribution logic is verified without a browser.
   */
  function reduceTouch(stored, touch, now) {
    const signal = hasSignal(touch);
    if (isExpired(stored, now)) {
      return {
        version: 1,
        first_touch: touch,
        last_touch: touch,
        session_count: 1,
      };
    }
    const next = {
      version: 1,
      first_touch: stored.first_touch,
      last_touch: signal ? touch : stored.last_touch || touch,
      session_count: (stored.session_count || 1) + (signal ? 1 : 0),
    };
    return next;
  }

  function safeRead(storage) {
    if (!storage) return null;
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function safeWrite(storage, record) {
    if (!storage) return;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(record));
    } catch {
      /* Private mode or a full quota must never break the page or the form. */
    }
  }

  /** Flatten a record into the hidden-field / CRM column shape. */
  function toFields(record) {
    const first = (record && record.first_touch) || {};
    const last = (record && record.last_touch) || first;
    return {
      utm_source: last.utm_source || '',
      utm_medium: last.utm_medium || '',
      utm_campaign: last.utm_campaign || '',
      utm_term: last.utm_term || '',
      utm_content: last.utm_content || '',
      gclid: last.gclid || '',
      fbclid: last.fbclid || '',
      msclkid: last.msclkid || '',
      channel: last.channel || 'direct',
      referrer: last.referrer || '',
      landing_path: last.landing_path || '',
      first_touch_channel: first.channel || 'direct',
      first_touch_source: first.utm_source || first.referrer_host || 'direct',
      first_touch_campaign: first.utm_campaign || '',
      first_touch_landing_path: first.landing_path || '',
      first_touch_at: first.at || '',
      last_touch_at: last.at || '',
      session_count: String((record && record.session_count) || 1),
    };
  }

  // ---------------------------------------------------------------------------
  // Browser wiring
  // ---------------------------------------------------------------------------

  let current = null;
  let initialized = false;

  function storage() {
    try {
      return globalThis.localStorage;
    } catch {
      return null; // Blocked by cookie policy.
    }
  }

  function record() {
    return current;
  }

  function fields() {
    return toFields(current);
  }

  /**
   * Netlify Forms only records fields that exist in the deployed HTML, so the
   * hidden inputs are authored in the markup. This fills them in; it creates a
   * field only when the form already opted in with data-youros-attribution.
   */
  function decorateForm(form) {
    if (!form || form.dataset.yourosAttributionApplied === 'true') return;
    const values = fields();
    const optedIn = form.dataset.yourosAttribution === 'true';
    Object.keys(values).forEach((name) => {
      const fieldName = `attr_${name}`;
      let input = form.querySelector(`input[name="${fieldName}"]`);
      if (!input && optedIn) {
        input = document.createElement('input');
        input.type = 'hidden';
        input.name = fieldName;
        form.appendChild(input);
      }
      if (input) input.value = values[name];
    });
    form.dataset.yourosAttributionApplied = 'true';
  }

  function decorateAllForms() {
    document.querySelectorAll('form').forEach(decorateForm);
  }

  function emit(eventName, params) {
    if (typeof globalThis.gtag !== 'function') return;
    globalThis.gtag('event', eventName, Object.assign({ transport_type: 'beacon' }, fields(), params || {}));
  }

  /** A lead that described the job is materially more valuable than a bare contact. */
  function isQualified(form) {
    const describing = form.querySelector('textarea[name="job"], textarea[name="problem"]');
    return Boolean(describing && clean(describing.value).length >= 20);
  }

  function contactDetails(href, label) {
    const rawHref = clean(href);
    const normalizedHref = rawHref.toLowerCase();
    const normalizedLabel = clean(label).toLowerCase();
    let contactMethod = '';
    if (normalizedHref.startsWith('tel:')) contactMethod = 'call';
    else if (normalizedHref.startsWith('sms:')) contactMethod = 'text';
    else if (normalizedHref.startsWith('mailto:')) contactMethod = 'email';
    else return null;

    let biztech = 'unknown';
    if (normalizedHref.includes('peter@youros.app') || normalizedLabel.includes('peter')) biztech = 'peter';
    else if (normalizedHref.includes('garry@youros.app') || normalizedLabel.includes('garry')) biztech = 'garry';
    else if (normalizedHref.includes('4352701422') || normalizedLabel.includes('penny')) biztech = 'penny';

    return { contact_method: contactMethod, biztech };
  }

  function wireForms() {
    decorateAllForms();

    document.addEventListener(
      'focusin',
      (event) => {
        const form = event.target.closest && event.target.closest('form');
        if (!form || form.dataset.yourosFormStarted === 'true') return;
        if (!event.target.matches('input, textarea, select')) return;
        form.dataset.yourosFormStarted = 'true';
        emit(CONVERSION_EVENTS.LEAD_FORM_STARTED, {
          form_name: form.getAttribute('name') || '',
          page_path: globalThis.location.pathname,
        });
      },
      { passive: true }
    );

    document.addEventListener(
      'submit',
      (event) => {
        const form = event.target;
        if (!form || form.tagName !== 'FORM') return;
        // Refresh values immediately before the POST so a long session still
        // submits the attribution we actually hold.
        form.dataset.yourosAttributionApplied = 'false';
        decorateForm(form);
        const payload = {
          form_name: form.getAttribute('name') || '',
          page_path: globalThis.location.pathname,
        };
        emit(CONVERSION_EVENTS.LEAD_SUBMITTED, payload);
        if (isQualified(form)) emit(CONVERSION_EVENTS.QUALIFIED_LEAD_SUBMITTED, payload);
      },
      true
    );
  }

  function wireContacts() {
    document.addEventListener(
      'click',
      (event) => {
        const link = event.target.closest && event.target.closest('a[href]');
        if (!link) return;
        const details = contactDetails(link.getAttribute('href') || '', link.textContent || '');
        if (!details) return;
        emit(CONVERSION_EVENTS.CONTACT_CLICKED, Object.assign(details, {
          page_path: globalThis.location.pathname,
          cta_id: clean(link.id || link.dataset.ctaId || ''),
          // Use a controlled enum, not rendered text that may contain a phone
          // number or email address.
          cta_label: details.contact_method + '_' + details.biztech,
        }));
      },
      { passive: true }
    );
  }

  function wireBrowser() {
    wireForms();
    wireContacts();
  }

  function init(options) {
    if (initialized) return current;
    const opts = options || {};
    const loc = opts.location || globalThis.location;
    const doc = opts.document || globalThis.document;
    if (!loc || !doc) return null;

    const now = typeof opts.now === 'number' ? opts.now : Date.now();
    const store = opts.storage === undefined ? storage() : opts.storage;
    const touch = buildTouch(loc, doc.referrer, now);
    current = reduceTouch(safeRead(store) || null, touch, now);
    safeWrite(store, current);
    initialized = true;

    if (doc.readyState === 'loading') {
      doc.addEventListener('DOMContentLoaded', wireBrowser, { once: true });
    } else {
      wireBrowser();
    }
    return current;
  }

  return {
    STORAGE_KEY,
    TTL_MS,
    CONVERSION_EVENTS,
    CAPTURED_PARAMS,
    // Pure, testable core.
    normalizeReferrer,
    parseParams,
    deriveChannel,
    buildTouch,
    hasSignal,
    reduceTouch,
    toFields,
    contactDetails,
    // Browser surface.
    init,
    record,
    fields,
    decorateForm,
    decorateAllForms,
  };
});
