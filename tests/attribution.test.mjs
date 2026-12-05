/*
 * Verification for the acquisition attribution core and the Grid row contract.
 * Run: node --test tests/
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const attribution = require('../assets/attribution.js');
const grid = require('../netlify/functions/grid-lead.js');

const SITE = 'www.youros.app';
const loc = (search, pathname = '/') => ({ host: SITE, pathname, search });
const NOW = Date.parse('2026-12-01T10:00:00.000Z');

test('captures utm parameters and ignores unlisted query parameters', () => {
  const params = attribution.parseParams(
    '?utm_source=google&utm_medium=cpc&utm_campaign=dec-biztech&email=someone@example.com&id=99'
  );
  assert.deepEqual(params, {
    utm_source: 'google',
    utm_medium: 'cpc',
    utm_campaign: 'dec-biztech',
  });
  assert.equal(params.email, undefined, 'must not persist arbitrary query data');
});

test('captures paid click identifiers', () => {
  const params = attribution.parseParams('?gclid=abc123&fbclid=fb_9&msclkid=ms_7&ttclid=tt_1');
  assert.deepEqual(params, { gclid: 'abc123', fbclid: 'fb_9', msclkid: 'ms_7', ttclid: 'tt_1' });
});

test('referrer is reduced to host and path with query dropped', () => {
  const out = attribution.normalizeReferrer(
    'https://news.example.com/post/42?utm_source=x&user_email=a@b.com',
    SITE
  );
  assert.deepEqual(out, { referrer: 'news.example.com/post/42', referrer_host: 'news.example.com' });
});

test('self-referral and non-http referrers are discarded', () => {
  assert.deepEqual(attribution.normalizeReferrer(`https://${SITE}/pricing/`, SITE), {
    referrer: '',
    referrer_host: '',
  });
  assert.deepEqual(attribution.normalizeReferrer('javascript:alert(1)', SITE), {
    referrer: '',
    referrer_host: '',
  });
  assert.deepEqual(attribution.normalizeReferrer('', SITE), { referrer: '', referrer_host: '' });
});

test('channel derivation prefers click identifiers over hand-typed medium', () => {
  assert.equal(attribution.deriveChannel({ gclid: 'a', utm_medium: 'email' }), 'paid_search_google');
  assert.equal(attribution.deriveChannel({ fbclid: 'a' }), 'paid_social_meta');
  assert.equal(attribution.deriveChannel({ msclkid: 'a' }), 'paid_search_microsoft');
  assert.equal(attribution.deriveChannel({ utm_medium: 'cpc' }), 'paid_other');
  assert.equal(attribution.deriveChannel({ utm_medium: 'email' }), 'email');
  assert.equal(attribution.deriveChannel({ referrer_host: 'www.google.com' }), 'organic_search');
  assert.equal(attribution.deriveChannel({ referrer_host: 'www.linkedin.com' }), 'organic_social');
  assert.equal(attribution.deriveChannel({ referrer_host: 'partner.example.com' }), 'referral');
  assert.equal(attribution.deriveChannel({}), 'direct');
});

test('first touch is preserved while last touch updates on a new campaign', () => {
  const first = attribution.buildTouch(loc('?utm_source=google&utm_medium=cpc', '/pricing/'), '', NOW);
  let stored = attribution.reduceTouch(null, first, NOW);
  assert.equal(stored.first_touch.utm_source, 'google');
  assert.equal(stored.session_count, 1);

  const later = NOW + 5 * 24 * 60 * 60 * 1000;
  const second = attribution.buildTouch(loc('?utm_source=newsletter&utm_medium=email', '/blog/'), '', later);
  stored = attribution.reduceTouch(stored, second, later);

  assert.equal(stored.first_touch.utm_source, 'google', 'first touch must not be overwritten');
  assert.equal(stored.first_touch.landing_path, '/pricing/');
  assert.equal(stored.last_touch.utm_source, 'newsletter');
  assert.equal(stored.last_touch.channel, 'email');
  assert.equal(stored.session_count, 2);
});

test('internal navigation does not overwrite last touch', () => {
  const first = attribution.buildTouch(loc('?utm_source=google&utm_medium=cpc', '/'), '', NOW);
  let stored = attribution.reduceTouch(null, first, NOW);

  const internal = attribution.buildTouch(loc('', '/how-it-works/'), `https://${SITE}/`, NOW + 60000);
  assert.equal(attribution.hasSignal(internal), false);
  stored = attribution.reduceTouch(stored, internal, NOW + 60000);

  assert.equal(stored.last_touch.utm_source, 'google', 'a page view must not steal attribution');
  assert.equal(stored.session_count, 1);
});

test('attribution expires after the 90 day window and restarts first touch', () => {
  const first = attribution.buildTouch(loc('?utm_source=google', '/'), '', NOW);
  const stored = attribution.reduceTouch(null, first, NOW);

  const after = NOW + attribution.TTL_MS + 1000;
  const fresh = attribution.buildTouch(loc('?utm_source=bing', '/'), '', after);
  const next = attribution.reduceTouch(stored, fresh, after);

  assert.equal(next.first_touch.utm_source, 'bing');
  assert.equal(next.session_count, 1);
});

test('flattened fields carry both first and last touch', () => {
  const first = attribution.buildTouch(loc('?utm_source=google&utm_medium=cpc&gclid=g1', '/pricing/'), '', NOW);
  let stored = attribution.reduceTouch(null, first, NOW);
  const later = NOW + 86400000;
  stored = attribution.reduceTouch(
    stored,
    attribution.buildTouch(loc('', '/blog/'), 'https://www.linkedin.com/feed/', later),
    later
  );

  const fields = attribution.toFields(stored);
  assert.equal(fields.first_touch_channel, 'paid_search_google');
  assert.equal(fields.first_touch_source, 'google');
  assert.equal(fields.first_touch_landing_path, '/pricing/');
  assert.equal(fields.channel, 'organic_social');
  assert.equal(fields.referrer, 'www.linkedin.com/feed/');
  assert.equal(fields.session_count, '2');
});

test('conversion event names are explicit and stable', () => {
  assert.deepEqual(attribution.CONVERSION_EVENTS, {
    LEAD_SUBMITTED: 'lead_submitted',
    LEAD_FORM_STARTED: 'lead_form_started',
    QUALIFIED_LEAD_SUBMITTED: 'qualified_lead_submitted',
    CONTACT_CLICKED: 'biztech_contact_click',
  });
});

test('contact links map to privacy-safe conversion dimensions', () => {
  assert.deepEqual(attribution.contactDetails('tel:+14352701422', 'Call Penny'), {
    contact_method: 'call',
    biztech: 'penny',
  });
  assert.deepEqual(attribution.contactDetails('sms:+14352701422', 'Text Penny'), {
    contact_method: 'text',
    biztech: 'penny',
  });
  assert.deepEqual(attribution.contactDetails('mailto:peter@youros.app?subject=Hire', 'Email'), {
    contact_method: 'email',
    biztech: 'peter',
  });
  assert.equal(attribution.contactDetails('/hire-a-biztech/', 'Hire a BizTech'), null);
});

// ---------------------------------------------------------------------------
// Grid handoff
// ---------------------------------------------------------------------------

const netlifyPayload = (data) => ({
  payload: { form_name: 'growth-systems-conversation', created_at: '2026-12-01T10:00:00.000Z', data },
});

test('normalizes a Netlify form submission into the Grid row', () => {
  const { row, errors, bot } = grid.normalize(
    netlifyPayload({
      name: 'Randy Palmer',
      email: 'Randy@Example.com',
      phone: '435-555-0101',
      problem: 'Quoted customers stop hearing from us and nobody owns the follow-up.',
      sms_consent: 'yes',
      attr_channel: 'paid_search_google',
      attr_utm_source: 'google',
      attr_utm_medium: 'cpc',
      attr_gclid: 'g-123',
      attr_first_touch_channel: 'organic_search',
      attr_first_touch_source: 'www.google.com',
      attr_session_count: '3',
    }),
    NOW
  );

  assert.deepEqual(errors, []);
  assert.equal(bot, false);
  assert.equal(row.form_name, 'growth-systems-conversation');
  assert.equal(row.email, 'randy@example.com', 'email is normalized to lower case');
  assert.equal(row.conversion_event, 'qualified_lead_submitted');
  assert.equal(row.channel, 'paid_search_google');
  assert.equal(row.gclid, 'g-123');
  assert.equal(row.first_touch_channel, 'organic_search');
  assert.equal(row.session_count, '3');
  assert.equal(row.sms_consent, 'yes');
  assert.equal(row.source_system, 'youros_website');
});

test('a bare contact without a described job is a lead, not a qualified lead', () => {
  const { row } = grid.normalize(netlifyPayload({ name: 'A', email: 'a@b.com', problem: 'help' }), NOW);
  assert.equal(row.conversion_event, 'lead_submitted');
});

test('missing attribution degrades to direct rather than failing', () => {
  const { row, errors } = grid.normalize(netlifyPayload({ name: 'A', email: 'a@b.com' }), NOW);
  assert.deepEqual(errors, []);
  assert.equal(row.channel, 'direct');
  assert.equal(row.first_touch_channel, 'direct');
  assert.equal(row.session_count, '1');
  assert.equal(row.utm_source, '');
});

test('invalid submissions are rejected with reasons', () => {
  const { errors } = grid.normalize(netlifyPayload({ email: 'not-an-email' }), NOW);
  assert.deepEqual(errors, ['name is required', 'a valid email is required']);
});

test('honeypot submissions are flagged as bots', () => {
  const { bot } = grid.normalize(
    netlifyPayload({ name: 'A', email: 'a@b.com', 'bot-field': 'spam' }),
    NOW
  );
  assert.equal(bot, true);
});

test('spreadsheet formula injection is neutralized', () => {
  assert.equal(grid.sheetSafe('=HYPERLINK("http://evil","x")'), "'=HYPERLINK(\"http://evil\",\"x\")");
  assert.equal(grid.sheetSafe('+1-555-0100'), "'+1-555-0100");
  assert.equal(grid.sheetSafe('Randy Palmer'), 'Randy Palmer');
});

test('unknown submitted fields are dropped from the row', () => {
  const { row } = grid.normalize(
    netlifyPayload({ name: 'A', email: 'a@b.com', secret_field: 'should not pass through' }),
    NOW
  );
  assert.equal(row.secret_field, undefined);
  assert.deepEqual(Object.keys(row).sort(), [...grid.GRID_COLUMNS].sort());
});

test('row serializes to the Grid column order', () => {
  const { row } = grid.normalize(netlifyPayload({ name: 'A', email: 'a@b.com' }), NOW);
  const values = grid.toValues(row);
  assert.equal(values.length, grid.GRID_COLUMNS.length);
  assert.equal(values[grid.GRID_COLUMNS.indexOf('name')], 'A');
  assert.equal(values[grid.GRID_COLUMNS.indexOf('source_system')], 'youros_website');
});

test('direct POST bodies are accepted as well as Netlify webhook payloads', () => {
  const { row, errors } = grid.normalize(
    { 'form-name': 'biztech-hire', name: 'A', email: 'a@b.com', attr_channel: 'email' },
    NOW
  );
  assert.deepEqual(errors, []);
  assert.equal(row.form_name, 'biztech-hire');
  assert.equal(row.channel, 'email');
});
