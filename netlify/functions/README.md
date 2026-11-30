# Netlify Functions

## Automation diagnostic

`automation-diagnostic.js` powers the homepage YourOS AI diagnostic panel.

Required Netlify environment variable:

- `GEMINI_API_KEY` — Google Gemini API key used server-side only. Never expose this in browser JavaScript.

Optional Netlify environment variable:

- `GEMINI_MODEL` — defaults to `gemini-2.5-flash`. The original `gemini-2.0-flash` key test returned free-tier quota limit `0` for this project, while `gemini-2.5-flash` responded successfully.

## Grid lead handoff

`grid-lead.js` normalizes a website lead submission into one row on The Grid
(`Leads` tab), carrying its acquisition attribution. Netlify Forms remains the
system of record, so a Grid outage cannot lose a lead.

**The outbound write is off by default.** With `GRID_LEAD_SYNC_ENABLED` unset the
function validates, normalizes, and returns the exact row it would write, and
writes nothing anywhere.

Environment variables:

- `GRID_LEAD_SYNC_ENABLED` — must be exactly `true` to enable the Sheets write.
- `GRID_SHEET_ID` — target Grid spreadsheet ID.
- `GRID_SERVICE_ACCOUNT_JSON` — Google service-account JSON, Sheets scope. Share
  the sheet with the service-account email as Editor. Server-side only.
- `GRID_LEAD_TAB` — defaults to `Leads`.
- `GRID_LEAD_SHARED_SECRET` — when set, requires the `x-youros-grid-secret`
  header and salts the hashed lead reference used in logs.

Full schema, conversion-event definitions, privacy notes, and rollback steps:
`docs/ACQUISITION-ATTRIBUTION.md`.

## Automation diagnostic notes

The automation diagnostic function includes a lightweight per-instance IP rate limit of 5 messages/minute and returns a CTA fallback instead of failing visibly when the key is missing, rate-limited, or Gemini is unavailable.
