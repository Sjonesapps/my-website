# YourOS acquisition attribution and Grid handoff

Purpose: make every inbound lead attributable to the channel that produced it, so
acquisition spend and effort can be judged on customers rather than on traffic.

Status on this branch: **review only.** The outbound write to The Grid is disabled
by default and stays disabled until the environment variables below are set.

## 1. What is captured

`assets/attribution.js` is loaded on every page by `site-header.js`.

| Group | Fields |
| --- | --- |
| Campaign | `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `utm_id` |
| Paid click IDs | `gclid`, `gbraid`, `wbraid`, `fbclid`, `msclkid`, `li_fat_id`, `ttclid` |
| Context | referrer host + path, landing path, timestamp, session count |

Anything not on that list is ignored. Arbitrary query parameters are never stored.

### First touch and last touch

Both are kept. First touch answers "what introduced this business to YourOS";
last touch answers "what brought them back the day they converted". Stored in
`localStorage` under `youros.attribution.v1` with a **90-day** expiry.

A new touch only replaces last touch if it carries real signal: a campaign
parameter, a click ID, or an external referrer. Internal page-to-page navigation
cannot overwrite the campaign that produced the visit.

### Channel derivation

Reporting cannot depend on every campaign being tagged by hand, so a channel is
derived: `paid_search_google`, `paid_search_microsoft`, `paid_social_meta`,
`paid_social_linkedin`, `paid_social_tiktok`, `paid_other`, `email`,
`organic_social`, `organic_search`, `referral`, `campaign_other`, `direct`.

A paid click ID outranks `utm_medium`, because a click ID is evidence of a paid
click while `utm_medium` is a hand-typed label.

## 2. Conversion events (explicit definition)

These four names are the contract between the website, GA4, and The Grid.
Adding a CTA does not add an event. A new event name is a deliberate change to
`CONVERSION_EVENTS` in `assets/attribution.js` and to this table.

| Event | Fires when | Counts as |
| --- | --- | --- |
| `lead_form_started` | first focus of a field in a lead form | intent, **not** a lead |
| `lead_submitted` | a lead form is submitted with a name and valid email | **primary conversion** |
| `qualified_lead_submitted` | the same submission also describes the job in 20+ characters | **primary conversion, qualified** |
| `biztech_contact_click` | a visitor starts a call, text, or email to a BizTech | **primary contact conversion** |

Every event carries the flattened attribution fields, `form_name`, and
`page_path`. Pre-existing `cta_click` and GA4 `form_start` / `form_submit` events
on the homepage are left untouched, so no current reporting breaks.

Recommended GA4 setup after merge (manual, in the GA4 UI, no code change):
mark `lead_submitted`, `qualified_lead_submitted`, and `biztech_contact_click` as key events.

## 3. The Grid row schema

`netlify/functions/grid-lead.js` appends one row per lead to the `Leads` tab.
**Column order is the schema.** Reordering is a breaking change and must be
versioned here.

```
received_at, form_name, conversion_event,
name, email, phone, company, biztech_requested,
job_description, success_definition, systems, timeline, sms_consent,
channel, utm_source, utm_medium, utm_campaign, utm_term, utm_content,
gclid, fbclid, msclkid, referrer, landing_path,
first_touch_channel, first_touch_source, first_touch_campaign,
first_touch_landing_path, first_touch_at, last_touch_at, session_count,
source_system
```

Notes:

- `email` is lower-cased. `sms_consent` is `yes` or `no`.
- Text that begins with `=`, `+`, `-`, or `@` is prefixed with `'` so an
  untrusted submission cannot become a live spreadsheet formula.
- Unknown submitted fields are dropped; only the columns above are written.
- Missing attribution degrades to `direct` instead of failing the lead.
- A filled Netlify honeypot (`bot-field`) returns `202 ignored` and writes nothing.

## 4. Wiring the handoff

Netlify Forms remains the system of record for the raw submission. The function
is a **secondary** consumer, so a Grid outage can never lose a lead.

After merge, in the Netlify UI: Forms → form notification → outgoing webhook →
`https://www.youros.app/.netlify/functions/grid-lead`.

### Environment variables (all Netlify-side, none in the repo)

| Variable | Required | Effect |
| --- | --- | --- |
| `GRID_LEAD_SYNC_ENABLED` | yes, to turn it on | Must be exactly `true`. Anything else = dry run. |
| `GRID_SHEET_ID` | when enabled | Target Grid spreadsheet ID. |
| `GRID_SERVICE_ACCOUNT_JSON` | when enabled | Google service-account JSON with Sheets scope. The sheet must be shared with that service account's email as Editor. |
| `GRID_LEAD_TAB` | no | Defaults to `Leads`. |
| `GRID_LEAD_SHARED_SECRET` | recommended | When set, requires header `x-youros-grid-secret`. Also salts the log hash. |

### Behaviour by configuration state

| State | Response | Writes |
| --- | --- | --- |
| `GRID_LEAD_SYNC_ENABLED` unset (default) | `202 accepted_not_synced` with the exact row and column list | nothing, anywhere |
| enabled, credentials missing | `503 not_configured` | nothing; Netlify Forms still holds the lead |
| enabled and configured | `200 synced` | one row appended |
| Sheets call fails | `502 sync_failed` | nothing; logged with a lead reference |

## 5. Privacy

- First-party only. `assets/attribution.js` sends nothing to any third party.
- No PII is read or stored client-side. Only campaign parameters, referring host,
  and landing path.
- No fingerprinting, no cross-site identifiers, no IP handling.
- Referrer query strings are discarded, because another site's query string can
  carry someone else's personal data.
- Lead PII travels only to the YourOS-owned Grid sheet. Function logs carry
  counts, channel, and a salted 12-character hash — never an email address.
- Storage failures (private mode, full quota) are swallowed; the form still works.
- No new consent banner is required: this stores no new personal data beyond the
  campaign context already present in the URL the visitor clicked. The existing
  "We do not sell your info. Ever." statement remains accurate.

## 6. Rollback

Four independent levers, cheapest first:

1. **Stop the Grid writes** — set `GRID_LEAD_SYNC_ENABLED` to anything but `true`
   (or delete it) in Netlify. Takes effect on the next function invocation. No
   deploy, no code change. Leads keep landing in Netlify Forms.
2. **Disconnect the handoff** — delete the outgoing-webhook notification in the
   Netlify Forms UI. The function is then never called.
3. **Stop the client capture** — remove the attribution `<script>` injection block
   from `site-header.js` (a 9-line revert). Hidden inputs then submit empty and
   every lead is recorded as `direct`. Nothing else breaks.
4. **Full revert** — revert the PR merge commit. The four changed files are
   additive: `assets/attribution.js`, `netlify/functions/grid-lead.js`,
   `tests/attribution.test.mjs`, this document, plus the hidden inputs in the two
   forms and the loader block in `site-header.js`.

Stored visitor data expires on its own after 90 days and can be cleared earlier
by removing the `youros.attribution.v1` localStorage key.

## 7. Verification

```bash
node --test tests/attribution.test.mjs    # 19 assertions, attribution core + Grid contract
node --check assets/attribution.js
node --check netlify/functions/grid-lead.js
```
