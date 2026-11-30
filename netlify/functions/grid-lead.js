/*
 * YourOS website form -> The Grid handoff.
 *
 * Netlify Forms stays the system of record for the raw submission. This function
 * normalizes a submission into one Grid row so an inbound lead carries its
 * acquisition channel into the CRM instead of arriving as an untagged email.
 *
 * Shipping posture: the outbound write is OFF by default. With
 * GRID_LEAD_SYNC_ENABLED unset, the function validates, normalizes, and returns
 * the exact row it would have written, and writes nothing anywhere. That makes
 * this reviewable and deployable before the Grid credential exists, and makes
 * rollback a single environment variable rather than a revert.
 *
 * Privacy posture:
 * - Lead PII is forwarded only to the YourOS-owned Grid sheet, never logged.
 * - Logs carry counts, channel, and a salted hash of the email, never the email.
 * - Unknown submitted fields are dropped rather than passed through.
 */

const GRID_TAB = process.env.GRID_LEAD_TAB || 'Leads';
const SYNC_ENABLED = process.env.GRID_LEAD_SYNC_ENABLED === 'true';
const SHEET_ID = process.env.GRID_SHEET_ID || '';
const SERVICE_ACCOUNT_JSON = process.env.GRID_SERVICE_ACCOUNT_JSON || '';
const SHARED_SECRET = process.env.GRID_LEAD_SHARED_SECRET || '';

const MAX_BODY_BYTES = 64 * 1024;
const MAX_FIELD_CHARS = 2000;

const headers = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};

/**
 * The Grid row contract. Column order is the schema; changing it is a breaking
 * change for the sheet and must be versioned here and in
 * docs/ACQUISITION-ATTRIBUTION.md.
 */
const GRID_COLUMNS = [
  'received_at',
  'form_name',
  'conversion_event',
  'name',
  'email',
  'phone',
  'company',
  'biztech_requested',
  'job_description',
  'success_definition',
  'systems',
  'timeline',
  'sms_consent',
  'channel',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'gclid',
  'fbclid',
  'msclkid',
  'referrer',
  'landing_path',
  'first_touch_channel',
  'first_touch_source',
  'first_touch_campaign',
  'first_touch_landing_path',
  'first_touch_at',
  'last_touch_at',
  'session_count',
  'source_system',
];

function clean(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_FIELD_CHARS);
}

/**
 * Sheets treats a leading =, +, -, @ as a formula. Lead text is untrusted input,
 * so neutralize it before it reaches a cell.
 */
function sheetSafe(value) {
  const text = clean(value);
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
}

/** Netlify form-submission webhooks nest fields under payload.data. */
function extractSubmission(parsed) {
  if (parsed && parsed.payload && typeof parsed.payload === 'object') {
    const payload = parsed.payload;
    return {
      fields: payload.data && typeof payload.data === 'object' ? payload.data : {},
      formName: clean(payload.form_name || (payload.data && payload.data['form-name'])),
      receivedAt: clean(payload.created_at),
    };
  }
  const fields = parsed && typeof parsed === 'object' ? parsed : {};
  return {
    fields,
    formName: clean(fields.form_name || fields['form-name']),
    receivedAt: '',
  };
}

function normalize(parsed, now) {
  const { fields, formName, receivedAt } = extractSubmission(parsed);
  const attr = (name) => sheetSafe(fields[`attr_${name}`]);

  const email = clean(fields.email).toLowerCase();
  const job = sheetSafe(fields.job || fields.problem);

  const row = {
    received_at: receivedAt || new Date(now).toISOString(),
    form_name: sheetSafe(formName),
    // Mirrors assets/attribution.js CONVERSION_EVENTS.
    conversion_event: job.length >= 20 ? 'qualified_lead_submitted' : 'lead_submitted',
    name: sheetSafe(fields.name),
    email: sheetSafe(email),
    phone: sheetSafe(fields.phone),
    company: sheetSafe(fields.company),
    biztech_requested: sheetSafe(fields.biztech),
    job_description: job,
    success_definition: sheetSafe(fields.success),
    systems: sheetSafe(fields.systems),
    timeline: sheetSafe(fields.timeline),
    sms_consent: clean(fields.sms_consent) === 'yes' ? 'yes' : 'no',
    channel: attr('channel') || 'direct',
    utm_source: attr('utm_source'),
    utm_medium: attr('utm_medium'),
    utm_campaign: attr('utm_campaign'),
    utm_term: attr('utm_term'),
    utm_content: attr('utm_content'),
    gclid: attr('gclid'),
    fbclid: attr('fbclid'),
    msclkid: attr('msclkid'),
    referrer: attr('referrer'),
    landing_path: attr('landing_path'),
    first_touch_channel: attr('first_touch_channel') || 'direct',
    first_touch_source: attr('first_touch_source') || 'direct',
    first_touch_campaign: attr('first_touch_campaign'),
    first_touch_landing_path: attr('first_touch_landing_path'),
    first_touch_at: attr('first_touch_at'),
    last_touch_at: attr('last_touch_at'),
    session_count: attr('session_count') || '1',
    source_system: 'youros_website',
  };

  const errors = [];
  if (!row.name) errors.push('name is required');
  if (!email || !isEmail(email)) errors.push('a valid email is required');
  // Netlify's honeypot: a filled bot-field is a bot, not a validation error.
  const bot = clean(fields['bot-field']).length > 0;

  return { row, errors, bot };
}

function toValues(row) {
  return GRID_COLUMNS.map((column) => row[column] ?? '');
}

/** Google service-account access token via a self-signed JWT. No SDK dependency. */
async function getAccessToken(credentials) {
  const crypto = await import('node:crypto');
  const now = Math.floor(Date.now() / 1000);
  const claim = {
    iss: credentials.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  };
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claim)}`;
  const signature = crypto
    .createSign('RSA-SHA256')
    .update(unsigned)
    .sign(credentials.private_key, 'base64url');

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${signature}`,
    }),
  });
  if (!response.ok) throw new Error(`token exchange failed: ${response.status}`);
  const json = await response.json();
  if (!json.access_token) throw new Error('token exchange returned no access_token');
  return json.access_token;
}

async function appendToGrid(row) {
  const credentials = JSON.parse(SERVICE_ACCOUNT_JSON);
  const token = await getAccessToken(credentials);
  const range = encodeURIComponent(`${GRID_TAB}!A1`);
  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(SHEET_ID)}` +
    `/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ values: [toValues(row)] }),
  });
  if (!response.ok) {
    throw new Error(`sheets append failed: ${response.status} ${await response.text()}`);
  }
  const json = await response.json();
  return json.updates ? json.updates.updatedRange : GRID_TAB;
}

/** Non-reversible lead identifier for logs, so a sync can be traced without PII. */
async function leadRef(email) {
  const crypto = await import('node:crypto');
  return crypto
    .createHash('sha256')
    .update(`${SHARED_SECRET}:${email}`)
    .digest('hex')
    .slice(0, 12);
}

const handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers, body: JSON.stringify({ error: 'method not allowed' }) };
  }
  if (SHARED_SECRET) {
    const presented = event.headers['x-youros-grid-secret'] || '';
    if (presented !== SHARED_SECRET) {
      return { statusCode: 401, headers, body: JSON.stringify({ error: 'unauthorized' }) };
    }
  }
  const body = event.body || '';
  if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
    return { statusCode: 413, headers, body: JSON.stringify({ error: 'payload too large' }) };
  }

  let parsed;
  try {
    parsed = JSON.parse(body || '{}');
  } catch {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'invalid JSON body' }) };
  }

  const { row, errors, bot } = normalize(parsed, Date.now());

  if (bot) {
    // Accept and drop. A bot must not learn that it was filtered.
    return { statusCode: 202, headers, body: JSON.stringify({ status: 'ignored' }) };
  }
  if (errors.length) {
    return { statusCode: 422, headers, body: JSON.stringify({ error: 'invalid submission', errors }) };
  }

  const ref = await leadRef(row.email);

  if (!SYNC_ENABLED) {
    console.log(
      JSON.stringify({
        msg: 'grid-lead dry run',
        lead_ref: ref,
        form_name: row.form_name,
        conversion_event: row.conversion_event,
        channel: row.channel,
        first_touch_channel: row.first_touch_channel,
        sync_enabled: false,
      })
    );
    return {
      statusCode: 202,
      headers,
      body: JSON.stringify({
        status: 'accepted_not_synced',
        reason: 'GRID_LEAD_SYNC_ENABLED is not true',
        columns: GRID_COLUMNS,
        row,
      }),
    };
  }

  if (!SHEET_ID || !SERVICE_ACCOUNT_JSON) {
    console.error(
      JSON.stringify({ msg: 'grid-lead misconfigured', lead_ref: ref, has_sheet: Boolean(SHEET_ID) })
    );
    // Netlify Forms still holds the submission, so this is degraded, not lost.
    return {
      statusCode: 503,
      headers,
      body: JSON.stringify({ status: 'not_configured', error: 'Grid credentials are missing' }),
    };
  }

  try {
    const updatedRange = await appendToGrid(row);
    console.log(
      JSON.stringify({
        msg: 'grid-lead synced',
        lead_ref: ref,
        form_name: row.form_name,
        conversion_event: row.conversion_event,
        channel: row.channel,
        updated_range: updatedRange,
      })
    );
    return { statusCode: 200, headers, body: JSON.stringify({ status: 'synced', lead_ref: ref }) };
  } catch (error) {
    console.error(JSON.stringify({ msg: 'grid-lead sync failed', lead_ref: ref, error: String(error) }));
    return { statusCode: 502, headers, body: JSON.stringify({ status: 'sync_failed' }) };
  }
};

module.exports = { handler, normalize, toValues, sheetSafe, GRID_COLUMNS };
