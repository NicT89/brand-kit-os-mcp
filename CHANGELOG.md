# Changelog

All notable changes to the Brand Kit OS MCP server are recorded here. Versions track
`SERVER_VERSION` in the server. This repository is a generated mirror; releases are cut
from the Brand Kit OS monorepo (see [`MIRROR.md`](./MIRROR.md)).

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.0.3]

### Changed

- **Write tools now say they change data.** Every tool that saves to a brand kit
  advertised `destructiveHint: false`, so an MCP client could treat an edit like a
  read and skip asking the user first. The 24 write tools now advertise
  `destructiveHint: true`, and a client may ask before each call. The 12 read tools
  keep `readOnlyHint: true`. No tool changes its inputs or what it does.

## [3.0.2]

### Changed

- Internal: the shared credit module gained a helper used by in-app features.
  No MCP tool behaves differently.

## [3.0.1]

### Fixed

- **Concurrent calls can no longer overspend credits.** Credit-spending tools
  charged by reading the balance and writing `balance - cost` back, so two calls
  at the same moment could both pass the balance check and one charge was lost.
  The check, the debit and the ledger entry now happen in one database
  statement.
- **Refunds go to the account that was charged.** A tool that failed after
  charging refunded the caller, but a brand kit's work is billed to the kit's
  owner, so a team member's failed call credited the team member. Refunds now
  also appear in the billing history, which they never did before.

## [3.0.0]

The first stable 3.0 release. It ships everything in 3.0.0-alpha.1 to alpha.30
below; the 3.0 series has run in production since 2026-10-27. From here,
versions follow plain semantic versioning: removing or renaming a tool, or a
breaking change to a tool's inputs or output, is a new major version.

### Fixed

- **`reviews_stored` counts what is stored, whatever `filter.limit` is.**
  With `filter.limit: 0`, `get_brand_kit` `sections: ["reviews"]` reported
  `reviews_stored: 0` for every site, because it counted the reviews it read
  and it read none. The server now counts each site's stored reviews on their
  own.
- **One site's reviews no longer crowd out another's.** One query read the
  reviews of every selected site, newest first, and the server's row limit cut
  off the oldest, so a site with older reviews could come back empty. The server
  now reads each site separately, up to `filter.limit` reviews, and no longer
  reads every stored review to return a few.
- **Visual assets over 2 GB fail with `file_too_large`.** `manage_visual_asset`
  `create_upload_url` refused them with the generic `validation_error` and no
  next step. It now returns `file_too_large`, with the 2 GB limit and what to do.

The release adds, removes and renames no tools, and changes no tool inputs.

## [3.0.0-alpha.30] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.29 below.

### Changed

- **Reviews carry all their metadata, compactly.** `get_brand_kit`
  `sections: ["reviews"]` now returns, per review, everything the review site
  provided: date, rating and scale, pros and cons, the reviewer's name, job
  title, company, industry, company size and verification, the product,
  time used, sub-ratings (ease of use, support, value for money,
  functionality), recommendation score, whether it was incentivized, how it
  was sourced, products switched from, alternatives considered and the
  reasons. Most of this was stored but not returned; the job title was
  missing on most reviews.
- **Breaking for review readers:** keys with no value are left out, the
  reviewer fields move under `reviewer` (`name`, `job_title`, `company`, ...),
  `review_date` is now `date` and `review_url` is now `url`.

## [3.0.0-alpha.29] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.28 below.

### Changed

- **Connection checks are no longer logged.** A successful `initialize`,
  `ping`, `server/discover`, `tools/list`, `prompts/list`, `resources/list`,
  `resources/templates/list` or notification no longer writes a request log
  row. These were about three quarters of all rows, mostly clients
  reconnecting, and they inflated the "Account-level" request count in
  Settings. A failed call to any of these methods is still logged, and every
  tool call, resource read and prompt fetch is logged as before.

No tool was added, removed or renamed, and no tool input or output changed.

## [3.0.0-alpha.28] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.27 below.

### Added

- **Agents can read a kit's reviews.** `get_brand_kit` takes
  `sections: ["reviews"]`: every review site stored for the brand and its
  competitors (G2, Capterra, Gartner and others), with the aggregate rating,
  review count and the reviews themselves (title, text, rating, reviewer name,
  role and company, date). `filter.competitor_id` narrows to one competitor, or
  `"own"` for the brand's own listings; `platform` narrows to one site;
  `filter.limit` sets reviews per site (default 20, max 100). Each site reports
  `reviews_stored`, so a capped list is never mistaken for the whole set.
- **Social posts carry their comments and media.** `get_source_content`
  `source: "social_posts"` returns up to 20 stored comments per post, the
  stored comment count, and the storage paths of the post's images.

### Changed

- **Social profiles return the company detail.** `sections: ["social_profiles"]`
  now includes the tagline, industry, headquarters, locations, company size,
  founding year, website and specialities captured by the scrape, not only the
  bio and audience counts. `sections: ["all"]` reads company profiles only,
  the same as `social_profiles`; personal profiles were never meant to be part
  of a brand kit read.

## [3.0.0-alpha.27] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.26 below.

### Fixed

- **`generation` works from clients that cached the old tool list.** A client
  that loaded the tool list before alpha.26 does not know `generation` is an
  object and sends it as a JSON string, which finalize refused with "generation
  must be an object". Finalize now reads a JSON string as the object it
  encodes; any other string is still refused.

## [3.0.0-alpha.26] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.25 below.

### Added

- **AI-generated assets record how they were made.** `manage_visual_asset`
  finalize takes an optional `generation` object: the exact `prompt`, the
  `model` and `provider` (required), plus `prompt_structure` (for example a
  list of shots), `brand_kit_inputs` (the kit fields that shaped the prompt),
  `reference_assets` (visual asset ids from the same kit), `parameters`,
  `negative_prompt`, `job_id` and `generated_by`. It is stored on the asset at
  `source_metadata.generation` and shown in the app on a Generation tab, so
  the prompt can be reused. Unknown keys are refused with the allowed list, so
  a typo is not silently dropped; reference ids from another kit are refused.
- **The visual assets list flags generated assets.** Each compact row in
  `get_brand_kit` `sections: ["visual_assets"]` carries `generated` and
  `generation_model`; `full_rows` returns the whole record.

## [3.0.0-alpha.25] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.24 below.

### Changed

- No tool change. The shared product field definitions gain a helper the app
  uses for hover help on product fields; tool inputs and outputs are unchanged.

## [3.0.0-alpha.24] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.23 below.

### Changed

- **Kit lists are edited card by card, and nothing is ever deleted.** Every
  list in the core, personality, expression and governance sections
  (banned terms, drift prompts, behavioral constraints, usage guidelines,
  traits, values, principles, moods, promises, taglines, preferred
  terminology) now takes `{ add, update, archive, restore }` in
  `update_brand_kit`. Adding a card needs no read. Updating one needs its id
  and changes only the fields sent. Archive hides a card from every read and
  restore brings it back unchanged. Every card carries a stable `id`, and
  reads return it.
- **A shorter list no longer wipes the rest.** A whole array is still
  accepted, but only if it keeps every current card. One that would drop
  cards is refused for that field, the response lists the cards it kept,
  and the other fields in the call still write.
- **Objects merge instead of being replaced.** `brand_story`,
  `storytelling_elements`, `industry_classification`, `tone_of_voice`,
  `tone_dimensions` and `disclosure_statements` keep the keys a write leaves
  out, and `writing_constraints` keeps `platformSpecificEnabled`.
  `voice_archetypes` keeps the slots a write leaves out; a new `archetype_id`
  replaces its slot, the same one merges into it. Sending `null` for a key
  clears that key.
- **One bad field no longer sinks the write.** Valid fields are written and
  each invalid one is listed in `rejected` with the reason and, for
  drop-down fields, the valid options. A call where every field is refused
  is a `validation_error`, so a multi-section update rolls back.
- **Concurrent writes no longer overwrite each other.** A section write that
  loses a race re-reads the row and re-applies its operations, so two
  agents adding cards at the same time both land.
- **Behavioral constraints and usage guidelines are cards** (`{ id, text }`),
  like every other list. A plain string is still accepted and stored as a
  card.

## [3.0.0-alpha.23] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.22 below.

### Fixed

- **`manage_knowledge_file` with `dry_run: true` no longer writes.** All
  three actions (`upload`, `create_upload_url`, `update`) saved on a
  preview, and `update` with `content` replaced the stored file. A preview
  now returns the fields it would save and touches nothing.
- **`manage_knowledge_file` `upload` accepts `sensitivity`, `version` and
  `attribution`**, which `update` already took. They were refused as unknown
  arguments.
- **Every field `update_brand_kit` writes can be read back.**
  `get_brand_kit` `core` now includes `basics` (name, description,
  long_summary, tagline, website_url, brand_kit_social_urls,
  industry_details, og_image_url), and `expression` includes `brand_voice`.
  Before this, they were visible only through `sections: ["all"]`.
- **`sections: ["all"]` returns every competitor column**, including
  intelligence notes, pricing, market position and sources, and each logo's
  `long_description`. It used to return a fixed subset.
- **`list_content_drafts` returns `brief`, `audience_id` and `created_at`.**
- **The agent context bundle shows a product's `short_description`** when it
  has no USP. 10 live products had only a short description and showed an
  empty line.

### Changed

- **Competitor reads summarize `raw_scrape_data`** (counts and confidence
  instead of the full CSS token map), in the `competitors` section and in
  `sections: ["all"]`. The full blob stays in the app.

## [3.0.0-alpha.22] (unreleased)

### Changed

- `manage_product` accepts `catalog_role` and `parent_product_id`. Parent references are checked against the same kit before writes and dry-run previews; self-parent references are refused.
- Product field descriptions distinguish buyer benefits from service handoff items. Deliverables accept null to clear, matching the existing normalizer.

## [3.0.0-alpha.21] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.17 below.

### Changed

- **Background work started by a tool is recorded against the same request.**
  Tools that hand work to a server function (enrichment, generation, review
  and blog scraping, creating a kit from a URL) now pass the request id and
  the `run_id` to that function. The change log then shows the function's
  own writes under the same request and run as the tool call that started
  them. The function still decides who wrote each value, what it rests on
  and which user it acted for; a caller cannot relabel a function's AI
  output as a person's or attribute it to another user.
- **A persona can carry a written representative quote again.** When no
  approved customer quote fits a persona, `manage_audience_persona` takes
  `representative_quote`: one sentence the persona would say, built from its
  own pains, goals and triggers. Reads return it with
  `representative_quote_label`, which says it was written from the persona's
  profile and is not a customer's words. A linked customer quote
  (`representative_testimonial_id`) always takes its place. Until now the
  field could only be cleared.
- **Persona enrichment links a customer quote or writes a labelled one.** It
  picks an approved quote whose speaker matches the persona's role and
  company, and otherwise writes a representative quote. It never replaces a
  quote already on the persona.

### Added

- **Suggested quote-to-persona links in the review queue.** The kit home's
  "Waiting on you" list now suggests which persona each approved customer
  quote belongs to, scored by role and company fit with the reasons shown.
  Accepting links the quote, and makes it the persona's quote if it has
  none. Rejected pairs are not suggested again.

## [3.0.0-alpha.17] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.16 below.

### Fixed

- **Adding the connector with only its URL now works.** Claude's default
  connection path never succeeded against this server. Dynamic Client
  Registration rejected any client that asked for the `refresh_token` grant,
  and Claude's clients always ask for it alongside `authorization_code`, so
  registration failed before sign-in began. Only a connector set up with the
  custom OAuth client id ever connected. Registration now accepts
  `authorization_code` with or without `refresh_token`.

### Added

- **Client ID Metadata Documents.** Authorization server metadata advertises
  `client_id_metadata_document_supported: true`, so Claude can sign in with its
  published identity (the option it recommends) instead of registering a new
  client on every connection. Documents are fetched only from allowlisted
  hosts (`claude.ai`), must name their own URL as `client_id`, and must
  register the redirect in use; loopback redirects match on any port. The
  consent screen names the client's host rather than its self-asserted name.

No tool was added, removed or renamed, and no tool input or output changed.

## [3.0.0-alpha.16] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.15 below.

### Changed

- **House rules apply to every kit by default.** A built-in baseline (common
  AI-giveaway terms and no em dashes) and the account's house rules (the rules
  marked `operator` on its house rules kit) now hold every AI-written output for
  every kit the account owns or works on: write lint, `check_draft`, draft
  generation and generator prompts. The brand's own scraped words are never
  checked. `apply_operator_rules` keeps its name and now means "apply house and
  baseline rules" (default true).
- `check_draft` and `draft_brand_content` return `house_rules`: the keys
  applied and the ones this kit switched off, with reasons. Violations and lint
  warnings carry `origin` (`brand`, `house` or `baseline`).
- Shorter descriptions on several tools; no rule removed.

### Added

- `manage_anti_slop_rule` action `switch_house_rule` (`rule_key`, `disabled`,
  `reason`): switch a house or baseline rule off for one kit, with a reason.

## [3.0.0-alpha.15] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.14 below.

### Added

- **Products have their own scrape.** `scrape_source` with `source: "products"`
  reads the site's product, platform and pricing pages and saves each offering
  with its `catalog_role` (platform, product, module, add_on) and parent
  (1 credit per page read, up to 7; dry_run first, then confirm: true).
  `create_brand_kit_from_url` takes `products`.
- **Competitors named on the brand's own site come first.** Competitor
  suggestions read the brand's comparison and "alternatives" pages and return
  those competitors as `brand_named`, with the evidence page and the product
  they compete with (`competes_with_product_ids`, or `needs_product_review`).
  Existing rows that match are upgraded to `brand_named`.

### Changed

- A quote's original source (`source_kind`, evidence link, locator) is never
  cleared; editing `source_url` is recorded in the change log instead.
- Persona reads no longer return the legacy `objections_verbatim` duplicate;
  writes still accept it as an alias of `objections`.

## [3.0.0-alpha.14] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.13 below.

### Fixed

- **`negative_directory` keeps `owner`.** Reads and writes rebuilt each
  entry without it, so an operator (house-style) ban became a brand ban.
- **A term banned by both the brand and the operator keeps both scopes.**
  When the two bans named different platforms, only one survived, so a hard
  ban could miss drafts on the platforms the dropped rule covered.
- **Quotes from an unnamed transcript speaker are never credited to someone
  else.** A "Speaker 2" turn was skipped, so its quote was attributed to the
  named speaker before it and could be auto-approved. It now waits for review.
- **Customer detection reads more customer pages.** An index titled just
  "Customers" or "Clients" is recognised as a customer listing, and a page
  read as one customer's story keeps its "why they buy" text even when its
  URL does not name the customer.

## [3.0.0-alpha.13] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.12 below.

### Added

- **Every write is recorded in the kit's change log as the assistant's.**
  Each write tool now records, per changed field, that an AI assistant made
  the change: the tool, the user whose key it used, and the request id.
  Before this, assistant writes were recorded as anonymous system changes.
- **`basis`, `source_ref` and `run_id` on every write tool.** `basis` says
  what the written values rest on: `customer_stated`, `operator_stated`,
  `page_verbatim`, `scrape_inferred`, `document`, `call`, `email` or
  `ai_inferred`. `source_ref` names the evidence: a URL, file id or record.
  `run_id` groups several calls of one job. An unknown `basis` value is
  refused.

### Changed

- **A write without `basis` still saves, with a warning.** It is recorded
  as `ai_inferred`, and the result's `warnings` says what to send. A write
  whose `basis` names evidence but carries no `source_ref` gets the same
  kind of warning. A later release will require both.
- **Labels written into text are moved out of it.** A trailing
  "(inferred)", "(to validate)", "(model-resolved)" or similar label is
  removed from the written value and recorded as `basis` `ai_inferred`
  instead, and the result's `warnings` names each field it was removed
  from. Ordinary brackets such as "(CMO)" are left alone.

## [3.0.0-alpha.12] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.11 below.

### Added

- **Every customer quote records where it came from.** Quote reads return
  `source_kind` (`web_page`, `pdf`, `document`, `call`, `email`, `review`,
  `manual`), `source_locator` (`#c=` characters, `#p=` page, `#t=` call time)
  and `evidence_ref`, pointing at a stored copy of the text that was checked.
- **Calls are a quote source.** `manage_customer_quote` create accepts a call
  transcript attached as a knowledge file (`source_kind: "call"`, optional
  `call_time`); the speaker must hold the turn the quote is in. An
  `external_ref` (for example `plaud:<file_id>`) with no stored transcript is
  saved for a person to review.
- **Persona evidence fields.** `representative_testimonial_id` (a link to an
  approved quote), `objections`, `buying_role`, `validation_status` and
  `validation_evidence_ref`.
- **Competitor match-ups.** `competitor_source`, `competes_with_product_ids`,
  and `manage_competitor` actions `add_outcome` / `remove_outcome` for win and
  loss reasons with evidence.
- **Rule owners.** Anti-slop rules take `owner` (`brand` or `operator`);
  `check_draft` and `draft_brand_content` take `apply_operator_rules`; write
  responses carry `lint_warnings`; `audit_brand_kit` gains view
  `governance_lint`.

### Changed

- PDF and text knowledge files can be a quote's source; files are read by the
  server itself and never sent to a third party.
- `representative_quote` and `objections_verbatim` are legacy: the first is no
  longer written, the second is an alias of `objections`.
- B2B persona age, gender, location and personal background are saved only
  with a cited source.
- "Where we can win" on competitor ICPs is grounded in stored reviews and
  recorded outcomes, or reads "unknown".
- Company names match in full or shortened form ("PopClub" for "PopClub UPI").

## [3.0.0-alpha.11] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.10 below.

### Changed

- **Token billing reuses the server's own admin client.** The credit check for
  persona and disclosure generation no longer opens a second
  service-role client to find the kit owner. Billing is unchanged: work is
  still charged to the kit's owner, and view-only collaborators still cannot
  run it.

## [3.0.0-alpha.10] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.9 below.

### Changed

- **Customer quotes are checked by the server against their source.**
  `manage_customer_quote` with action `create` now needs a source: `source_url`
  (a public page or PDF) or `knowledge_file_id` (a markdown or JSON file
  attached to the kit). The server reads the source itself and runs the same
  checks customer detection uses: the quote is word for word in the source,
  the speaker's full name is within 300 characters of it, and the speaker's
  role is stated. When all pass, the quote is approved by the system
  (`approval_source: system_verbatim`) and stored in the source's own
  wording; otherwise it is saved as `proposed` with `pending_reasons` for a
  person to review. A URL check spends one credit, so it takes `dry_run: true`
  (free, nothing fetched) and then `confirm: true`; a knowledge file is free.
  Source text pasted into the call and flags such as `verified` or
  `human_verified` are refused with the valid arguments: MCP has no
  human-verified option. Before this, every MCP quote waited for a person
  with no check at all. PDF and Word knowledge files are not read, because the
  kit stores no text for them; cite the document's URL instead.
- **An approved quote's attribution is locked to its check.** Changing
  `speaker_name`, `speaker_role` or `source_url` on a quote the system
  approved sends it back to `proposed`.
- **Customer profiles accept their evidence fields.** `manage_company_profile`
  with `kind: "customer"` now takes `hq_country`, `hq_state`, `why_they_buy`,
  `proof_quote`, `proof_source_url`, `peer_companies`, `employee_min` and
  `employee_max` on create and update. The server always stored them; the
  advertised schema left them out, so the call was rejected.
- **Persona `company_type` and `education` are open fields in the schema.**
  Their option lists are now suggestions (`examples`), matching what the
  server accepts: any short company-type label, and a degree qualified with a
  discipline such as "Master's Degree in Food Science".
- **`get_brand_kit` audience rejects unknown field names.** A `fields` name no
  persona has (for example `job_title`, which lives inside
  `professional_context`) returns a validation error listing the valid
  top-level fields, instead of an empty object per persona.
- `generate_records` with `kind: "customers"` now points to the response's
  `needs_evidence` list and the review queue, using the 3.0 tool names.

## [3.0.0-alpha.9] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.6 below.

### Changed

- **`check_draft` says what it did not check.** A new `not_checked` list
  names every kit rule the deterministic checker cannot test (prose writing
  constraints such as "Use active voice", instruction-style banned entries,
  guidance rules), each with its severity, plus a `rules_not_checked` count.
  `passed` still covers only the rules that were checked; when `not_checked`
  is not empty, `next_step` tells the assistant to review the draft against
  those rules itself. Before this, a kit's hard rule could be skipped
  silently while the result read `passed: true`.
- **Banned terms catch their common forms.** A banned term now also matches
  its regular endings on the last word (-s, -es, -er, -est, -ed, -ing, -ly,
  plus -e and -y stem changes), so banning "cheap" catches "cheaper" and
  "synergy" catches "synergies". Whole-word matching is unchanged: a term
  never matches inside an unrelated word, and quoted mentions still pass.

## [3.0.0-alpha.6] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.5 below.

### Added

- **List Visual Assets.** `get_brand_kit` with `sections: ["visual_assets"]`
  returns the kit's images, video and audio, newest first: title,
  description, file name, media kind, MIME type, size, URL, asset type and
  subtype, tags, product, privacy and whether an AI analysis exists. Filter
  with `filter: { media, asset_type, tags, limit }` (default 100, max 500).
  Pass `ids` for full rows, which add `ai_analysis`, `vgl_schema` and
  `source_metadata`. Expired assets are left out. Before this, an agent could
  upload to Visual Assets but not see what was already there.

### Changed

- `manage_visual_asset` now states the 2 GB per-file limit and points to the
  new section for listing.

## [3.0.0-alpha.5] (unreleased)

Ships together with 3.0.0-alpha.2 to alpha.4 below.

### Changed

- **Logo images are stored, not linked.** `manage_logo_asset` with action
  `create` or `update` now downloads the image at `url` (or decodes a `data:`
  URL) and stores it in the kit's own storage, recording its real type, size
  and dimensions. Before, the kit kept the caller's URL and broke whenever the
  source site moved or deleted the file. A URL that does not serve an image
  (a dead link returning 404, an HTML page) is refused with the reason.
- **`update` accepts `url`.** Replacing a filled Primary Logo, Favicon or OG
  Image slot, as the alpha.3 refusal message advises, now works.

## [3.0.0-alpha.4] (unreleased)

Ships together with 3.0.0-alpha.3 and 3.0.0-alpha.2 below.

### Added

- **`manage_visual_asset`: upload images, video and audio to Visual Assets.**
  `action: "create_upload_url"` (`file_name`, `mime_type`, `size_bytes`) checks the
  type and the kit and account storage quota, then returns `upload_url` and `path`.
  PUT the raw bytes to `upload_url` with `Content-Type` set to `mime_type`, then call
  `action: "finalize"` with `path` (and optional `title`, `description`, `tags`,
  `product_id`, `is_private`). Finalize reads the file's real size and first bytes,
  refuses (and removes) a file that is not the image, video or audio it claims to be,
  and returns the saved asset with its `public_url`. `action: "cancel"` drops an
  upload that was never finalized. Every action takes `dry_run`. Needs the
  `brand_kit:write:visuals` scope (or `brand_kit:write`). There is no per-file size
  cap: the storage quota is the limit. Bytes never pass through MCP, so the client
  must be able to send a file (Claude Code, Cowork); MP4 with H.264 video and AAC
  audio plays everywhere.

## [3.0.0-alpha.3] (unreleased)

Ships together with 3.0.0-alpha.2 below; nothing in that release changes.

### Fixed

- **Logo writes fill the built-in slots instead of duplicating them.** Every kit
  shows three logo slots: Primary Logo (`logo`), Favicon (`favicon`) and OG Image
  (`og_image`). `manage_logo_asset` with action `create` used to store any key it
  was given, so `og-image`, `primary-logo` or a slugified "Primary Logo" label
  added a second card beside the slot. Those spellings now fill the slot. A slot
  that already has an image is refused with the `asset_id` to update instead, and
  the kit's matching `logo_url` / `favicon_url` / `og_image_url` is set when it
  was empty. A database trigger applies the same key mapping to every writer.

## [3.0.0-alpha.2] (unreleased)

This release combines work developed on separate branches, some of it under
its own version numbers. None of those numbers ships on its own; each
sub-section below names the work it describes and the number it was
developed as.

### Read tools: the 3.0 read surface (developed as 3.0.0-alpha.1)

First slice of 3.0: the read tools. Breaking: the retired names below are gone
from `tools/list`, and `tools/call` refuses them with the call that replaces
them. There are no aliases. Write tools are unchanged in this slice.

#### Changed

- **One read tool per job.** `tools/list` now starts with eleven read tools:
  `list_brand_kits`, `get_agent_briefing`, `get_brand_kit`,
  `get_brand_context_for_agent`, `audit_brand_kit`, `check_draft`,
  `get_knowledge_file`, `get_source_content`, `get_reference`,
  `get_write_history` and `doctor`. Each routes to the 2.x handler it
  replaces, so access checks and archived-row filtering are unchanged.
- **`get_brand_kit` reads any section.** Pass `sections` (core, personality,
  expression, platform_expressions, governance, visuals, seo, products,
  partners, audience, ai_personas, competitors, customers, company_icps,
  social_profiles, logo_assets, expression_examples, knowledge_files,
  customer_quotes, objections, anti_slop_rules, attack_angles, content_drafts,
  all), plus optional `fields`, `ids`, `view`, `platform` and `filter`. With
  no `sections` it returns the compact summary and a list of every section,
  never the whole kit. The response is `{ brand_kit_id, sections: {...} }`.
- **`audit_brand_kit` takes `view`**: completeness (default), next_step,
  consistency, customer_base, lookalikes.
- **`check_draft`** checks a draft against the kit's rules (the draft mode of
  the old consistency check).
- **`get_source_content`** reads stored scrapes by `source`: scrape_runs,
  social_posts, content_library, raw_scrape.
- **`get_reference`** reads platform libraries by `library`: archetypes,
  governance_platforms, persona_vocabulary, compliance_standards,
  disclosure_questions, expression_example_options, objections.
- **`get_write_history`** takes `action: verify` (was `verify_write`).
- **`get_agent_briefing`** always includes `account_settings`, and
  `include: ["tool_map"]` adds the section-to-tool map.
- **`get_brand_context_for_agent`** takes `output: "system_prompt"` with
  `persona_name` (was `get_persona_system_prompt`).
- Every read tool's description says what it does, when to use it, what it
  returns and what it costs (all free).

#### Removed

- 51 read tools folded into the tools above, and the nine `preview_*` tools
  (use `dry_run: true` on the write).

### Write tools: the 3.0 write surface (developed as 3.0.0-alpha.2)

Second slice of 3.0: the write tools. Breaking: every retired write name is gone
from `tools/list`, and `tools/call` refuses it with the call that replaces it.
No aliases. `tools/list` is now 35 tools (12 read, 23 write), about 100 KB.

#### Changed

- **`update_brand_kit` takes one object per section**: `basics` (name,
  tagline, description, website and the other root fields), `visuals`, `core`,
  `personality`, `expression` (including `platform_overrides`, per-platform
  voice) and `governance` (including `platform_rules`), and `seo`. Several
  sections in one call apply atomically: every field and every section's write
  scope is checked before anything is written, and if a section fails, the
  sections already written are restored. A field in the wrong section, or one
  no section has, is rejected with the section's valid fields; it is never
  moved or dropped. The response reports each section's status, and each
  written section's row and `write_fingerprints` entry, with the `verify`
  target for `get_write_history action: "verify"`. `get_write_history` shows
  one entry per section written (same request_id), each with its own
  before/after, and a reverted call also shows each revert as a `restore`
  entry. Root fields
  sent at the top level, as in 2.x, are rejected with the section to use.
  `validation_mode` cannot be changed over MCP: it decides whether assistant
  writes wait for review, so only a person changes it.
- **One `manage_<record>` tool per record kind, with `action`**:
  `manage_product`, `manage_partner`, `manage_audience_persona`,
  `manage_ai_persona`, `manage_expression_example`, `manage_logo_asset`,
  `manage_anti_slop_rule`, `manage_attack_angle` (create, update);
  `manage_company_profile` (`kind` customer or company_icp; create, update
  with `profile_id`, recompute_fit); `manage_competitor` (create, update,
  accept_suggestions, dismiss_suggestions); `manage_customer_quote` (create,
  update, create_from_review); `manage_knowledge_file` (upload,
  create_upload_url, update); `manage_objection` (create, update, link,
  unlink, add_evidence). An argument the action does not take is rejected with
  the valid ones.
- **Jobs by kind**: `scrape_source` (`source`: website, reviews,
  social_profile, company_url, content_library), `enrich_record` (`target`:
  audience_persona, company_profile, product, competitor_positioning,
  competitor_icp, competitor_refresh, color_usage) and `generate_records`
  (`kind`: audience_candidates, audience_persona, customers, company_icps,
  ai_persona, disclosure_statement, competitor_suggestions). For
  audience_persona, customers, company_icps and ai_persona, `persist: false`
  (the default) returns the draft without saving; `detect_brand_kit_customers`
  used to save by default. Job responses carry `run_id`.
- **`draft_brand_content` takes `action`**: draft, approve (was
  `approve_content_draft`).
- **`archive_records` takes `action`**: archive, restore (was
  `restore_archived_records`), set_flags (was `set_record_flags`).
- **`batch_call` takes 3.0 names**: each operation is `{ tool, args }` with
  the action in `args`; retired names are refused.
- **`batch_call` respects "Require confirmation on MCP writes".** It used to
  add `confirm: true` to every operation, so a batch wrote even when the user
  had asked for each MCP write to be confirmed. Now one top-level
  `confirm: true` confirms the whole batch and is passed to every operation.
  Without it, and with the setting on (for the account, or for the member on
  that kit), nothing is written: each operation returns its own
  `confirmation_required` with a `preview_call`, every operation is reported
  (a pending confirmation does not trip `stop_on_error`), and the batch itself
  returns `confirmation_required` with a `next_call` that adds `confirm: true`.
  If the setting cannot be read, the batch treats confirmation as required.
  With the setting off, behaviour is unchanged. `dry_run` previews as before;
  the lock guard and credit limit still apply per operation.
- **Credits, locks and paid plans see through every router.** The credit rate
  limit counts the handler an action reaches (dismissing suggestions is free,
  accepting them is not), and the lock and archive guard runs on that handler
  and its arguments.
- **`get_brand_context_for_agent`**: an unknown `task_type` is now a
  validation error listing the valid ones (it used to return a summary-only
  bundle); `sections_loaded` lists what was actually read
  (`sections_requested` has the task type's list); the governance bundle's
  `writing_constraints` now carries the governance writing constraints, and
  preferred terminology moved to its own `preferred_terminology` key.
- **Responses, prompts and resource descriptions name 3.0 tools.** Guidance
  from the 2.x handlers (next steps, recovery hints, completeness
  suggestions) is rewritten to the 3.0 call; stored data is left as is.

#### Fixed

- **Deletes now appear in the write history.** Request log rows recording
  `operation: "delete"` (for example `manage_objection` action unlink) were
  refused by a database check and never stored. Needs migration
  `20261021180000_mcp_request_logs_allow_delete_operation` applied.

#### Added

- **`review_records`** decides items waiting for a person: customer quotes
  with status proposed, competitor suggestions, scraped social posts and staged
  review-queue changes. `decision: "reject"` always works. `decision:
  "approve"` is refused unless the record passes a machine check (a quote
  still word for word in its 4 or 5 star linked review), and such an approval
  is recorded as `system_verbatim`, never as a person's.
- **`get_run`** reports a job from its `run_id`: status, progress, steps,
  credits spent, what was written, and the next step.
- **`manage_customer_quote` action create** saves a quote tied to a current
  customer as `status: "proposed"` with pending reason `created_by_agent`;
  action create_from_review runs the review quote extractor.
- **`get_brand_kit` section `competitor_suggestions`** (was
  `list_competitor_suggestions`, now retired).

#### Removed

- The 13 hard deletes (`delete_*`); `archive_records` archives every kind and
  can restore it. `delete_objection_link` is `manage_objection` action unlink.
- 66 write tools folded into the tools above, including `batch_upsert`
  (`update_brand_kit` with several sections), `request_social_profile_scrape`
  (`scrape_source` social_profile) and `generate_audience_persona`
  (`generate_records` audience_persona).
- `discover_brand_kit_competitors` is `generate_records` kind
  competitor_suggestions. It stages suggestions, so it is now a write tool and
  needs a paid plan.

### MCP protocol 2026-07-28 (developed as 2.19.0)

#### Added

- **MCP protocol 2026-07-28, alongside 2024-11-05, on the same endpoint.**
  The server is now dual-era, as the 2026-07-28 versioning rules allow. A
  request that carries the per-request `_meta` envelope
  (`io.modelcontextprotocol/protocolVersion` and `clientCapabilities`) is
  served statelessly: no `initialize`, no `Mcp-Session-Id`, and every result
  carries `resultType: "complete"` and the server identity in
  `_meta["io.modelcontextprotocol/serverInfo"]`. `server/discover` now
  advertises `["2026-07-28", "2024-11-05"]`, so a dual-era client such as
  Claude stays on the new protocol instead of falling back to the handshake.
  - `tools/list`, `prompts/list` and `resources/templates/list` carry
    `ttlMs: 3600000` and `cacheScope: "public"`; `resources/list` is
    `private` for 60 seconds; `resources/read` is `private` and always stale
    for a brand kit, `public` for an hour for the shared libraries.
  - The `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers must
    match the body when sent (base64 sentinel values are decoded); a
    mismatched header is `400` with `-32020`. A missing header is accepted,
    with the body as the authority, and logged, which is deliberately more
    lenient than the specification. An unsupported version is `400` with
    `-32022` listing the supported versions; a malformed envelope is `400`
    with `-32602`.
  - Methods the new revision removed (`ping`, `logging/setLevel`,
    `resources/subscribe`) and unknown methods answer `404` with `-32601` on
    the modern path. Log notifications are sent only when the request sets
    `io.modelcontextprotocol/logLevel`, progress only with a `progressToken`,
    and a modern notification POST gets `202` with no body.
  - A 2024-11-05 client sees the same handshake and results as before.
  - **`Origin` is recorded, not enforced.** The specification says a server
    must validate `Origin`; this endpoint has always served wildcard CORS
    behind bearer auth, and an allowlist chosen without data could cut off a
    browser-based client. No request is refused on its `Origin`. When one is
    sent, its value (up to 256 characters) is stored on the request's
    `mcp_request_logs` row in `after_state.origin`, beside the missing-header
    note, unless a write audit has claimed `after_state`, in which case it is
    written to the function log. The allowlist will be decided from these
    logs.
- **Server `instructions`** in both the `initialize` and `server/discover`
  results: start with `get_agent_briefing`, the dry-run rule for write tools,
  the generate-tool note, and what a review-queue response means.

#### Changed

- **`tools/list` is sorted by tool name**, so the same server version returns
  the same bytes on every call and a client's prompt cache keeps hitting.
- **Shorter tool descriptions.** Three sentences that were repeated word for
  word (the dry-run rule on 54 write tools, the generate note on 16 generate
  tools, the review-queue rule on 12 GTM write tools) moved into the server
  instructions. Each description keeps its `[WRITE TOOL]` or `[GENERATE ...]`
  marker. `tools/list` is about 13KB smaller (290KB to 277KB).

### Task types and job runs (developed as 2.18.5)

#### Added

- **`library://task-types` resource.** Lists every `task_type`
  `get_brand_context_for_agent` accepts, the kit sections each loads, and what
  passing `platform` changes. The tool's `task_type` enum and the handler read
  from the same registry, so the three cannot disagree.
- **`run_id` on four job tools.** `enrich_competitor_icp`,
  `enrich_competitor_long_description`, `refresh_competitor_intelligence` and
  `create_brand_kit_from_url` now record an `agent_runs` progress row (steps,
  credits, fields written) and return its id. `create_brand_kit_from_url`
  enrichment runs in the background, so the row is how its progress is read.
  Every existing response field is unchanged.

#### Fixed

- **`get_brand_context_for_agent` lists every valid `task_type` when one is
  missing.** The recovery hint named 8 of the 12 accepted values.

### Archive for every record kind, kit version as major.minor (developed as 2.19.0)

Needs migrations `20261021000000_archive_columns_all_record_kinds` and
`20261021000100_brand_kit_version_major_minor` applied before this server ships.

#### Added

- **Archive works for every record kind.** `archive_records`,
  `restore_archived_records` and `set_record_flags` accepted customers, company
  ICPs, audience personas and AI personas. They now also take `product`,
  `competitor`, `expression_example`, `logo_asset`, `knowledge_file`,
  `objection`, `anti_slop_rule`, `attack_angle` and `partner`: thirteen kinds,
  one for every `delete_*` tool. Archive is soft and restorable, and is the
  replacement for the delete tools, which keep working for now. Each kind needs
  the same scope as its own write tools (`knowledge_file` needs
  `knowledge_files:write`).
- **Locked and archived rows of the new kinds are protected.** Their update,
  delete and enrich tools refuse a locked row (`record_locked`) or an archived
  one (`record_archived`), as they already did for personas and customers.
- **`get_agent_briefing` returns `version_label`** (for example `14.3`) next to
  the integer `version`. Identity changes (core, personality, voice, governance,
  SEO, visuals, name and tagline) raise the first number and reset the second;
  records and fit scores raise the second. `get_brand_kit` carries
  `version_label`, `version_major` and `version_minor` as kit columns. Every
  existing kit starts at `1.0`, whatever its integer `version`; the integer is
  not reset.

#### Changed

- **Eight more record kinds raise the kit version (this changes what `version` counts).** Competitors, logo assets,
  knowledge files, objections, anti-slop rules, attack angles, partners and
  customer quotes had no version trigger, so editing them changed nothing.
  Inserting, changing or deleting one now raises the minor number and, like
  every other bump, the integer `version` by one per changed row. So `version`
  (and anything that reads it: partner webhooks, the partner API ETag, MCP
  responses) now also moves on those edits, and a batch of N quotes or
  competitors raises it by N. An update that changes only `updated_at` raises
  nothing.
- **Reads drop archived and agent-hidden rows of the nine new kinds**, the way
  persona and customer reads already did: the per-kind `get_*` and `list_*`
  tools, `get_brand_kit`, `get_agent_briefing`, `get_brand_context_for_agent`
  and the prompts. `get_logo_asset` and `get_knowledge_file` refuse an archived
  (`record_archived`) or hidden (`record_hidden`) record.
- **`restore_archived_records` and `set_record_flags` respect `record_type` for
  company profiles.** A customer id passed with `record_type: company_icp` (or
  the reverse) is no longer touched, matching `archive_records`.

### Review quote pipeline (developed as 2.18.6)

Needs migration `20261021120000_review_quote_pipeline` applied before this
server ships. With the read surface above, `list_customer_quotes` is reached as
`get_brand_kit` with `sections: ["customer_quotes"]`; pass
`filter: { include_proposed: true }` for the review workflow described below.

#### Changed

- **`list_customer_quotes` returns approved quotes only, with `status` and
  `approval_source`.** It returned every quote, including ones the user had
  rejected, so an agent could use a turned-down quote as proof. Quotes
  extracted from reviews can now also wait for review (`status: "proposed"`)
  when they are not word for word in the review or need a judgement call.
  The default read leaves both out. Pass `include_proposed: true` for a
  review workflow: proposed quotes come back with `pending_reasons` and a note
  that they are not usable proof. Rejected quotes are never returned.
  `approval_source` is `system_verbatim` (checked word for word against the
  source review), `human`, `agent`, or empty for quotes saved before this
  release.
- **`update_customer_quote` re-checks an approved quote when its text
  changes.** A quote linked to a review stays approved only if the new text is
  still word for word in that review and the review still qualifies. Any other
  text edit through MCP sends the quote back to `status: "proposed"` with the
  pending reason `edited_after_approval`, and the response says so. Edits to
  other fields leave approval alone.

## [2.18.4]

### Fixed

- **`update_brand_kit_visuals` keeps `color_details` in step with the flat
  colour columns.** The flat columns (`primary_color`, `link_color`,
  `custom_1_color` and the rest) are documented as mirrors of
  `color_details.<role>.light.hex`, but writing one left `color_details`
  unchanged, so exports and `get_brand_kit_completeness` kept reading the old
  colour. The tool now updates the matching role's light hex (and a custom
  slot's name) in the same write, keeping its `description`, `useWhen`, dark
  variant and every other role. Clearing a flat column clears its mirror.

## [2.18.1]

### Fixed

- **`archive_records`, `restore_archived_records` and `set_record_flags` check
  the credential's scope.** They checked that the caller owns or administers the
  kit, but not that the token or API key carries a write scope, so a read-only
  key could archive records or hide them from agents. They now need the same
  section scope as editing the record (`brand_kit:write:audience` for customers,
  ICPs and audience personas; `brand_kit:write:personas` for AI personas), or
  `brand_kit:write`.
- **Delete tools are annotated `destructiveHint: true`.** All thirteen said
  `false`, so a client could treat an irreversible delete like an edit.
- **Tools that fetch the live web are annotated `openWorldHint: true`.** Fifteen
  tools that scrape sites or call third-party APIs said `false`.
- **The `generate_brand_copy` prompt sends the audience again.** It selected a
  column that does not exist (`psychographics`), so the query failed and the
  audience was empty on every run. It and `audience_persona_brief` now leave out
  archived and agent-hidden personas, as the read tools do.
- **`notifications/cancelled` is acknowledged, not rejected.** Only
  `notifications/initialized` was handled; other notifications fell through
  to `-32601 Method not found`. The spec says a notification gets no error
  response, so every `notifications/*` message now gets the same
  acknowledgement `initialized` always had.

## [2.18.0]

### Added

- **`server/discover` is implemented.** The 2026-07-28 MCP spec says servers
  MUST implement it, and Claude's client sends it before connecting. Until now
  the server answered `-32601 Method not found`, so every connection paid a
  failed round-trip before falling back to `initialize`, and the method was the
  most-called one in the logs, all of it as errors. The answer lists only
  `2024-11-05`, the version this server actually speaks, so clients keep using
  the `initialize` handshake. It carries `ttlMs` (one hour) and
  `cacheScope: "public"` so a client can cache it. `initialize` and
  `server/discover` now share one capabilities object.

## [2.17.1]

### Changed

- **Internal: sign-in, rate-limit and tool-error code moved to a shared folder.**
  The REST endpoint (`/v1/personalize`) reuses it and could not be deployed while
  it lived inside the MCP server's own folder. MCP tools, sign-in and limits behave
  exactly as before.

## [2.17.0]

### Changed

- **`doctor` attributes errors to whoever can fix them, and only counts ours
  against health.** The old `recent_error_rate_percent` divided failed calls by
  total calls regardless of cause, and `status` turned `degraded` above 25%. That
  let a third party decide whether this server called itself healthy: over the 30
  days to 2026-10-13, 874 of 1005 logged errors were one client polling
  `server/discover`, a method the server does not implement and correctly answers
  with `-32601`, and 80 more were a client omitting a required argument. The rate
  read 24% against the 25% threshold while nothing was wrong, and the single real
  defect in that window was 1.6% of the total, invisible underneath.

  `doctor` now returns `error_attribution`, splitting the same failures into
  `server`, `dependency`, `caller` and `account`, each with a count, a percentage
  of recent calls, the codes seen, and what to do about it. `status` keys off the
  new `actionable_error_rate_percent` (the `server` and `dependency` buckets
  only), so caller noise can no longer mark the server degraded, while a real
  database or AI-gateway failure still does. `recent_error_rate_percent` and
  `recent_error_codes` are unchanged and still returned, with a
  `metrics_explained` block saying which number to trust for what.

  An error code with no mapping attributes to `server` on purpose, so a new
  failure mode surfaces as ours rather than being filed as someone else's.

## [2.16.0]

### Added

- **Draft check in `check_brand_kit_consistency`.** Pass `draft_text` (and optionally
  `platform`) to check a draft against the kit's anti-slop rules instead of checking
  the kit against itself. Returns violations with the rule, severity, matched text and
  a suggestion, plus structure warnings, and `passed: false` when any hard rule is
  broken. It reads the structured anti-slop rules and the kit's existing banned terms
  and punctuation limits. No AI call, no credit cost, same answer every time.

### Changed

- **Objection, objection link, objection evidence, anti-slop rule and attack angle
  writes follow the kit's validation mode.** In the default hybrid mode, a write to an
  item a person already accepted or edited is no longer applied directly: it is staged
  for their approval and the response carries `routed_to_review: true` and a
  `proposal_id`. Creates and changes to unreviewed items still apply directly. An
  agent's direct change now leaves the item `unreviewed` instead of `edited`, since
  `edited` means a person corrected it.

## [2.15.2]

### Changed

- **Rate limits are per credential, by plan.** Each API key (or OAuth connection) has
  its own request limit per minute: 60 on Free, 120 on Base and Trial, 300 on Premium,
  600 on Max. Tools that spend credits (scrapes, AI generation, enrichment) have a
  separate, smaller limit, counted per operation, so a `batch_call` of 10 enrich
  operations counts as 10. Dry runs don't count. An account-wide ceiling of 600
  requests per minute applies across all credentials.
- **Every `429` carries `Retry-After`** (seconds), and the JSON-RPC error carries
  `data.retry_after_seconds` and `data.scope` (`requests`, `credits` or `account`).
  `X-RateLimit-*` headers now describe the credential's own bucket.

### Fixed

- **A backend step's own rate limit is now reported as retryable.** When a scrape or
  AI step hits its hourly limit, the tool returns `rate_limited` with
  `retry_after_seconds` instead of a non-retryable `internal_error`.

## [2.15.1]

### Fixed

- **A rate-limiter error no longer rejects an authorized request.** If the rate-limit
  check itself fails after credentials and plan are verified, the request now goes
  through and the error is logged, instead of being refused as rate-limited.
- **Atomic rate limits in the backend functions behind several AI and scrape tools.**
  Their shared limiter now counts requests in a single database call, so concurrent
  requests can no longer slip past the limit.

## [2.14.0]

### Added

- **Claim provenance on audience personas.** `create_audience_persona` and
  `update_audience_persona` accept `claim_provenance`: for each list item, whether
  the claim is `known`, `inferred` or `unverified`, with an optional `source_url` or
  `source_ref`. On update, tags merge with the ones already stored, so a partial
  write never drops existing tags.

## [2.13.0]

### Added

- **Customer quote tools.** `list_customer_quotes` reads the kit's attributed quotes
  (text, speaker, source, linked customer and persona); `update_customer_quote`
  corrects one, including which current customer or persona it belongs to.
- **Competitor suggestion review.** `list_competitor_suggestions` reads suggestions
  waiting for approval; `dismiss_competitor_suggestions` rejects them so they are not
  added or suggested again.

## [2.12.1]

### Added

- **OAuth discovery advertises refresh tokens and revocation.** The authorization
  server metadata now lists the `refresh_token` grant and a `revocation_endpoint`,
  so an MCP client can renew its access token instead of reconnecting when it
  expires, and can revoke a token on disconnect.

## [2.4.1]

### Security

- **The free-tier preview no longer runs unmetered AI or scrape work.**
  `preview_generate_audience_persona`, `preview_generate_ai_persona` and
  `preview_brand_kit_competitor_create` are annotated read-only but call the AI
  Gateway or Firecrawl without a token charge. In 2.4.0 a free account could call
  them; they now return `access_denied` for free plans, like the write tools.
  Paid plans and active trials are unchanged.

## [2.4.0]

### Changed

- **Free plans can connect as a read-only preview.** Free-tier accounts were
  previously refused at authorization. They can now connect and call every tool
  annotated `readOnlyHint: true` (reads and `preview_*` tools). Any other tool
  returns `access_denied` with a message pointing to a paid plan, before it runs,
  so no data changes and no AI credits are spent. Base, Premium and Max are
  unchanged, and an account with an active MCP trial keeps full access.

## [2.3.3]

### Added

- **Personality traits can say what they are not.** `upsert_brand_kit_personality`
  and its preview accept two optional trait fields: `but_not` (what the trait must not
  tip into, as in "Confident, but not arrogant") and `example` (one sentence in the
  brand voice that shows it). Existing traits without them are unchanged.

### Changed

- **`get_brand_context_for_agent` renders traits as pairs.** The markdown context
  used to list trait names only, dropping descriptions. Each trait is now one line
  with its `but_not`, description and example when present. Structured bundles
  already carried the raw trait objects and are unchanged.

## [2.3.2]

### Added

- **The OAuth server advertises a `refresh_token` grant and a revocation
  endpoint.** Discovery metadata now lists `refresh_token` under
  `grant_types_supported` and a `revocation_endpoint` at `/oauth/revoke`
  (RFC 7009). Previously the token endpoint issued a 30-day access token and
  nothing else, so a connector stopped working 30 days after it was connected,
  silently, with no way to renew and no way to disconnect except waiting for the
  token to lapse. Refresh tokens rotate: presenting one spends it and returns a
  replacement, so a continuously used connection does not expire while a leaked
  token is good for at most one use.

Discovery metadata and new endpoints only. No tool was added, removed or renamed,
and no input or output shape changed. The access-token lifetime is unchanged at 30
days, so a client that ignores the refresh token behaves exactly as before. MINOR
would overstate it; this is a PATCH.

## [2.3.1]

### Fixed

- **The five `fit_*` columns are declared as system fields.** They are computed by
  the fit scorer and written only by the kit rescore, so no tool accepts them as
  input. This release only changes a field list the build checks read: no tool,
  input or response changes, and the server behaves exactly as 2.3.0 did.

## [2.3.0]

### Added

- **Company-profile writes now rescore the brand kit's fit tiers.**
  `create_company_icp`, `create_customer_profile`, `update_company_icp`,
  `update_customer_profile`, `delete_company_icp` and `delete_customer_profile`
  recompute every profile in the kit after a successful write. A fit score reads
  across rows in both directions — a customer scores against the kit's ICPs, an
  ICP scores by the share of customers matching it — so editing or deleting one
  profile changes the correct answer for the others. The delete paths matter most:
  removing an ICP changes every customer's best match.

  The rescore never fails the write. A stale fit block is recoverable by the next
  write; a rejected write is not. It is also dormant until the fit columns exist
  in the database, so this release is a no-op on a schema that predates them.

## [2.2.1]

### Fixed

- **`delete_logo_asset` and `scrape_brand_kit_social_profile` section scopes.** Both
  checked for section scopes that do not exist (`logos`, `social_profiles`), so keys
  holding only granular section scopes were always denied. They now require
  `brand_kit:write:visuals`, matching `request_social_profile_scrape`.
- **Disclosure generation timeout message** now names the operation instead of
  reading `undefined timed out`.
- The server now passes `deno check` with zero type errors.

## [2.2.0]

### Added

- **Service fields on `create_brand_kit_product` and `update_brand_kit_product`.**
  `offering_type` (product or service), `deliverables`, `engagement_model`,
  `duration_sla` and `pricing_structure` are now writable. The other kind's fields are
  marked not applicable and listed in `inapplicable_fields` on read.
- **`fields_to_regenerate` on `enrich_product_details`.** Rewrites only the named
  fields, such as `["maturity_stage"]`, and leaves everything else untouched.

### Changed

- **Decision-maker coverage is grouped by role family.** Near-duplicate titles are
  collapsed in `get_brand_kit_completeness`, with their `variants` and `mentions`, and
  `check_brand_kit_consistency` reports the same groups as `persona_coverage_gap`.

## [2.1.2]

### Changed

- **Company-profile vocabulary resolution moved to a shared module.** The rules that
  resolve `company_size` and `revenue_range` against their closed option lists now live
  in `_shared/company-profile-vocabulary.ts`. MCP write behaviour is unchanged:
  `create_company_icp`, `create_customer_profile`, `update_company_icp` and
  `update_customer_profile` still reject an unresolvable value with `allowed_values` and
  suggestions, and still report `normalizations`. The move exists so the AI-driven write
  paths outside the MCP server can apply the identical rules; previously they could only
  be *prompted* with the vocabulary, so a model's own wording reached the column intact.

## [2.1.1]

### Fixed

- **`get_brand_kit_completeness` reads the colour details it checks.** The
  report's `visuals.colors_have_usage_guidance` check reads `color_details`,
  but the query never selected that column, so colours missing usage guidance
  were never reported and the check also dragged `quality_score` low. The query
  now selects `color_details`. (`has_fonts`/`body_font` was already fixed in
  2.1.0.)

No tool was added, removed or renamed, and no input or output shape changed, so
this is a PATCH.


## [2.1.0]

### Added

- **`create_brand_kit_product` and `update_brand_kit_product` accept
  `product_url`, `maturity_stage`, `pricing_model` and `use_cases`.** Before
  this, only `enrich_product_details` could write those columns, so
  `product_url` could not be set by hand at all, and a wrong AI value (for
  example a beta product stored as `established`) could not be corrected
  without re-running enrichment in `initial` mode, which rewrites every other
  field too. `maturity_stage` accepts `new | beta | established | sunsetting`;
  `pricing_model` accepts the same values `enrich_product_details` produces.
  `product_url` must be an absolute http(s) URL. All four are optional.

### Fixed

- **`get_brand_kit_completeness` no longer fails three checks on populated
  kits.**
  - `visuals.has_fonts` never loaded `body_font`, so it failed every kit.
  - `products.products_have_descriptions` read only the legacy `description`
    alias, which new products leave empty; it now counts `short_description`
    and `long_description`.
  - `core.brand_story` required a plain string, but `upsert_brand_kit_core`
    stores an object (`origin_story`, `founder_story`, ...). It now measures
    the text across either shape.

  Completeness scores rise for affected kits without any data changing.
- **`check_brand_kit_consistency` no longer reports described products as
  having no description**, for the same legacy-alias reason.


## [2.0.2]

### Changed

- **`create_brand_kit_from_url` documents plan-bounded enrichment.** The tool's
  description now states that background enrichment is limited by the account's
  plan: categories the plan does not include are skipped without spending a
  credit, so a free account's kit costs fewer credits and contains less. It also
  notes that the response reports the plan it ran under. The previous wording
  described only the out-of-credits skip, which understated why a kit can come
  back with fewer competitors or personas than expected.

Description text only. No tool was added, removed or renamed, and no input or
output shape changed, so this is a PATCH.

## [2.0.1]

### Fixed

- **`upsert_brand_kit_expression` no longer deletes the style slots you did not
  send.** `verbal_style` and `visual_style` are one JSONB object holding up to
  five slots. The handler wrote only the slots present in the payload onto the
  whole column, so sending `{ "slot_2": { … } }` stored exactly that and erased
  a populated `slot_1` — while the tool's own schema promised "only the slots
  you include are written". Slots you send now overwrite, and slots you omit are
  kept.
- Clearing is explicit and unchanged in spirit: send `"slot_N": null` to drop a
  single stored slot, or `{}` to clear the whole field.
- `preview_brand_kit_expression_update` had the same defect and showed a
  one-slot result for a write that now keeps the rest, so the preview could not
  reveal the loss. Both the write and the preview read the stored row before
  shaping the payload.
- The `persisted_check` block compares the merged value, so a correct write no
  longer reports `differs`.

No tool was added, removed or renamed, and no input or output shape changed, so
this is a PATCH under the rules in `MCP_VERSIONING.md`: a bug fix plus the
description text that documented the behaviour the server did not actually have.

## [2.0.0]

### Removed

- **BREAKING — `get_brand_kit_products` no longer returns `target_company_icp_id`
  or `target_persona_ids`.** Product targeting lived in two flat columns: a
  single ideal-company-profile id and a bare array of persona ids. Neither was
  writable through this server, neither could express a competitor comparison,
  and a fourth kind of link meant a fifth column. Both columns are gone from
  the database, not deprecated in place.

  Read targeting from the new per-product `associations` array instead:

  ```json
  "associations": [
    { "target_type": "persona", "target_id": "…", "relationship_type": "targets_persona" },
    { "target_type": "company_icp", "target_id": "…", "relationship_type": "targets_company_icp" }
  ]
  ```

  The array is always present, and empty rather than absent when a product has
  no links, so a client can read `associations.length` without guarding for
  `undefined`. `get_brand_kit` returns the same shape under `products[].associations`.

### Added

- **`update_brand_kit_product` takes an `associations` parameter.** Any object in
  a brand kit can now be associated with any other object in the **same** brand
  kit under a labelled relationship. Products are the first source type;
  `persona`, `company_icp` and `competitor_product` are the first targets.

  ```json
  {
    "associations": {
      "add": [{ "target_type": "persona", "target_id": "…" }],
      "remove": [{ "target_type": "company_icp", "target_id": "…" }]
    }
  }
  ```

  `add` and `remove` are **diffs, not a full-array replace**: a client that
  fetches state, edits one link and writes back cannot clobber a concurrent
  change to the rest of the set. `relationship_type` is optional and defaults per
  `target_type`.

  Every add is validated before anything is written. `source_type`,
  `target_type` and `relationship_type` are closed vocabularies; a value outside
  them is rejected with a `validation_error` listing the valid ones. A
  relationship that does not fit its target type is rejected. The target must
  exist and must belong to the same brand kit as the product — a
  cross-brand-kit reference is refused. Re-adding an existing link returns a
  named error rather than a raw unique-constraint violation, and a `remove` that
  matches nothing is reported without failing the call. `dry_run` previews the
  resulting diff; `confirm` commits it.

  A `company_icp` target must also be a profile whose `profile_kind` is
  `company_icp` — that table holds existing-customer profiles too, and a
  customer is not a valid ICP link.

- **`update_brand_kit_product` now returns `data`** alongside the existing
  `product` key, so the response carries a `write_fingerprint` like every other
  write tool. `product` is unchanged for backwards compatibility.

### Known gaps

- Association changes are **not** written to the write-history audit trail and
  have no restore/undo path. Deferred deliberately; `get_write_history` still
  covers the product's own column edits.
- There is no way to change a link's `relationship_type` after creation. Remove
  the link and add it again.

## [1.10.0]

### Fixed

- **`upsert_brand_kit_expression` no longer erases stored style slots.**
  `verbal_style` / `visual_style` payloads are normalized to `slot_1 … slot_5`
  on write, and any object the normalizer did not recognize collapsed to `{}` —
  which was then written, overwriting all five stored slots while reporting
  success. A partial edit (`{ vocabulary_level: "…" }`) and a payload built from
  the documented visual template (`{ color_usage, layout }`) both did this.
  Such a payload is now **rejected** with a `validation_error` naming the slot
  schema, instead of being written. Sending `{}` still clears the field
  deliberately.
- **`preview_brand_kit_expression_update` now previews what the write will
  actually store.** It echoed the raw payload, so the diff never matched the
  slot-normalized result, and it would green-light a payload the upsert
  refuses. It now applies the same normalization and the same rejection.
- **`get_brand_context_for_agent` returned no banned terms, ever.** It read
  `negative_directory` as `{ forbidden_words: [] }`, but the canonical shape is
  `Array<{term, category, …}>`, so the `Never use:` line was never emitted and
  every agent pulling brand context received zero governance terms.
- **`check_brand_kit_consistency` counted ICPs as customers.** It filtered
  `profile_kind` on the literal `"icp"`, a value the column's CHECK constraint
  forbids, so `company_icps` was pinned at 0 for every brand kit and `customers`
  silently included the ICPs. Its `icp_gap` finding fired on kits that already
  had ICPs, its ICP-without-personas branch was unreachable, and decision-maker
  roles from ICP archetypes were reported as belonging to real customers.
- **AI personas no longer author their own banned vocabulary.**
  `generate_ai_persona` never saw governance's `negative_directory` and was
  asked to invent `lexicon_syntax.forbidden_terms` from scratch, so a persona's
  list could omit or paraphrase terms governance forbids. Governance terms are
  now passed to the generator and unioned into the result deterministically.
- **Stale field hints in `get_brand_kit_completeness`.** The `verbal_style`
  hint advertised a flat example and told callers to prefer it, contradicting
  the tool schema and steering them into the erasing write above. `visual_style`
  had no hint entry at all despite being quality-checked, and the
  `negative_directory` hint advertised the deprecated
  `{forbidden_words, forbidden_phrases}` object with the wrong `type`.

### Changed

- `get_brand_kit_completeness` now reports `visual_style` in
  `sections.expression.missing_fields` when it is empty, alongside the quality
  check that already covered it.
- `get_brand_context_for_agent` marks audience personas whose `source` is not
  `manual`, so a content agent can tell an extracted fact from a generated one.

No tools were added, removed or renamed, and no input or output shape changed.
This is a MINOR rather than a PATCH because input validation is stricter: a
client that was sending a flat, non-slot style payload received `success`
before and receives a `validation_error` now. Those writes were destroying the
stored slots, so there is no shape that worked before and fails now.

## [1.9.0]

### Added

- `preview_brand_kit_competitor_create`, a read-only sibling of
  `create_brand_kit_competitor`. MCP annotations are per-tool, not per-argument,
  so `{ dry_run: true }` on a write-annotated tool still looks exactly like a
  commit to a client deciding whether to prompt for approval. Previewing a
  competitor therefore cost the same approval as writing one. The new tool is
  annotated `readOnlyHint: true`, delegates to the create handler with `dry_run`
  forced on and `confirm` stripped, and cannot write under any arguments. It
  still requires `brand_kit:write`, because building the preview spends a real
  Firecrawl scrape.
- `skip_scrape` on `create_brand_kit_competitor` (and on the new preview tool).
  A dry run previously ran the full live site scrape before returning, making
  the preview the slowest call on the server against a 90s tool timeout. With
  `skip_scrape: true` the preview returns immediately, reports the new
  `scrape_status` value `skipped`, and reflects only caller-supplied fields.
  Valid only alongside `dry_run: true`; sending it on a commit is a
  `validation_error`, so a competitor can never be written without a scrape.
  Visual-identity validation is deferred to the commit on a skipped preview,
  since the scraped fields are absent by construction.

### Fixed

- Agent-facing guidance for the Claude client's "No approval received" message,
  returned by `get_account_settings` as `mcp_hints`. It previously pointed at
  `preview_brand_kit_*_update` tools that do not exist for most sections, and
  implied `dry_run: true` avoids the approval prompt. It now names the tools
  that actually carry `readOnlyHint: true`, states which sections have none, and
  adds `claude_approval_persistent` for the case where one family of tools fails
  approval repeatedly while other writes succeed.

## [1.8.2]

### Changed

- `create_audience_persona` and `update_audience_persona` now clamp their
  free-text fields (`product_fit`, `buying_behavior`, `description` and the
  rest) to the same per-field limits the company-profile tools have always
  applied. Persona text had no cap, so a verbose write could store thousands of
  characters in a field the UI renders at a fixed height.
- Both tools also drop attributes that do not apply to the persona's
  `persona_type`: `demographics.income_level` on a `b2b` persona and
  `professional_context.industry` on a `b2c` one. Each removal is reported back
  in the existing `normalizations` array rather than happening silently, and an
  update whose only content was such an attribute leaves the stored column
  untouched instead of overwriting it.

No tool was added, removed or renamed, and no input or output shape changed.

### Fixed

- The persona writable-column list was duplicated between the create and update
  handlers, so a column added to one and not the other was silently dropped.
  Both now derive from one declaration, and a new integrity check fails the
  build when a column is neither declared writable nor declared system-managed.


## [1.8.1]

### Fixed

- The server's advertised icons now point at real square icon files. The
  `512x512` entry pointed at `og-default.png`, a 1920x1152 social banner, so
  connector UIs rendered a squashed wide image where the brand mark belongs;
  it now points at a true 512x512 `favicon-512.png`. The small tile moved to
  its own `favicon-32.png` entry, so every entry's declared `sizes` matches
  the file behind it. No tool contract change.

## [1.8.0]

### Added

- `list_expression_example_platforms` and `list_expression_example_context_types`
  return the exact values the `expression_examples` CHECK constraints accept, so
  a client no longer discovers them by triggering opaque constraint errors.
- `get_account_settings` reports whether the account (or the brand kit's owner)
  requires `confirm: true` on writes, plus any currently known issues — the
  requirement used to be invisible until a write failed.
- `verify_write` re-reads a row after a write and reports which fields actually
  persisted, with a fingerprint, so silent write failures surface immediately.
- `check_brand_kit_consistency` cross-checks sections against each other:
  decision-maker roles in real customer data with no matching audience persona,
  ideal company profiles with no personas, products missing a description or
  canonical URL, persona-type mismatches.
- `batch_call` runs up to 25 collection writes/enrichments (personas, customers,
  ICPs, products, competitors, expression examples) in one request. Sequential
  and explicitly NOT atomic, unlike `batch_upsert`.
- `intelligence_notes` on the competitor create/update tools, for findings that
  do not fit tagline, description or value propositions.
- Dry-run responses now carry a per-field `diff` (changed, unchanged, current,
  proposed) and state whether confirmation is required, so an approval prompt can
  show what is actually being accepted.

### Fixed

- `upsert_brand_kit_expression` silently coerced a non-array `voice_archetypes`
  payload to `[]`, wiping stored archetypes while returning `success: true`. It
  now rejects the payload with a validation error, and every expression write
  returns a `persisted_check` read-back.
- `generate_ai_persona` honoured neither its own `dry_run` documentation nor the
  parameter: it wrote and charged a token regardless. `dry_run: true` now writes
  nothing and charges nothing, and the description matches the behaviour.
- Persona vocabulary normalization no longer fragments a bracketed gloss such as
  `Enterprise (1,000+ employees)` into junk values; it resolves onto the
  canonical `company_size` option or rejects with suggestions.

## [1.7.0]


### Added

- Two platform-expression tools: `get_platform_expression`, which returns the
  per-platform voice overrides for one brand kit and platform, and
  `list_platform_expressions`, which lists the platforms that have overrides.
  Together they expose the per-platform layer over the global voice returned by
  `get_brand_kit_expression`.

### Fixed

- `WWW-Authenticate` is now listed in `Access-Control-Expose-Headers`, so a
  browser-based client can actually read the `resource_metadata` pointer in the
  401 challenge. The header was always sent, but CORS hid it from `fetch()`,
  breaking OAuth discovery for browser clients.

## [1.6.0]

### Added

- Eight AI-workflow delegate tools, giving an agent parity with the app's
  Personas & Audience and Current customers actions: `scrape_brand_kit_website`,
  `detect_target_audiences`, `generate_target_audience`, `enrich_audience_persona`,
  `detect_brand_kit_customers`, `scrape_customer_profile`, `enrich_company_profile`
  and `generate_company_icp`. Each is scoped, credit-metered and follows the
  `dry_run` → `confirm` contract.

---

Versions before 1.6.0 predate this repository. Their history stays in the Brand Kit OS
monorepo.
