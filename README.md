# Brand Kit OS MCP Server

**Give ChatGPT, Claude, and Cursor structured, governed access to your brand.**

Brand Kit OS MCP is a hosted [Model Context Protocol](https://modelcontextprotocol.io) server
that exposes **36 tools** for reading and writing your brand voice, audience, personas,
messaging, governance rules, knowledge files, and visual identity, so AI output stays on-brand,
every time, across every tool.

- **Server version:** `v3.0.0-alpha.30` · MCP protocol `2026-07-28` and `2024-11-05`
- **Remote endpoint:** `https://www.brandkitos.com/mcp`
- **Auth:** OAuth 2.0 (recommended) or API key (`Authorization: Bearer bk_...`)

---

## ⚠️ This is a hosted server, not a self-hostable package

The code in this repository is published for **transparency and validation**, so you (and the
tools that list us) can review exactly what each tool does, how access is scoped, and how your
data is handled **before** you connect.

It runs **only against the managed Brand Kit OS backend** (its database, auth, storage, and
hosted services). It **cannot be cloned and run on your own infrastructure**. To use it, sign up
for Brand Kit OS and connect your AI client to the hosted endpoint below. See
[`MIRROR.md`](./MIRROR.md) for how this repository is produced and kept in sync.

---

## Quick start

### 1. Create a Brand Kit OS account
Sign up at **https://www.brandkitos.com**, then build or import at least one brand kit.

### 2. Get your MCP credentials
In the app, open **Settings → Integrations / MCP** and either:
- start the **OAuth** connection from your AI client (recommended: no key to manage), or
- generate a scoped **API key** (`bk_...`) with the read/write scopes you want to grant.

### 3. Connect your AI client to the remote endpoint

```
https://www.brandkitos.com/mcp
```

<details>
<summary><b>Claude</b> (claude.ai / Claude Desktop)</summary>

**Settings → Connectors → Add custom connector**, paste `https://www.brandkitos.com/mcp`, and complete the
OAuth sign-in. Your granted brand kits and tools appear automatically.
</details>

<details>
<summary><b>ChatGPT</b> (Developer mode / custom connectors)</summary>

Add a custom MCP connector pointing at `https://www.brandkitos.com/mcp` and authenticate. If you use an API key
instead of OAuth, supply it as an `Authorization: Bearer bk_...` header.
</details>

<details>
<summary><b>Cursor</b></summary>

Add to `~/.cursor/mcp.json`:

```jsonc
{
  "mcpServers": {
    "brand-kit-os": {
      "url": "https://www.brandkitos.com/mcp",
      "headers": { "Authorization": "Bearer bk_your_api_key" }
    }
  }
}
```
</details>

---

## What you can do

Every tool does one job, and a selector (`sections`, `action`, `source`, `target`,
`kind`) picks the part of that job you want, so an assistant loads a short tool list.

**Read tools (free):** `list_brand_kits`, `get_agent_briefing`, `get_brand_kit`, `get_brand_context_for_agent`, `audit_brand_kit`, `check_draft`, `get_knowledge_file`, `get_source_content`, `get_reference`, `get_write_history`, `doctor`, `get_run`.

**Write tools:** `update_brand_kit`, `create_brand_kit_from_url`, `manage_product`, `manage_partner`, `manage_audience_persona`, `manage_ai_persona`, `manage_company_profile`, `manage_competitor`, `manage_expression_example`, `manage_logo_asset`, `manage_knowledge_file`, `manage_visual_asset`, `manage_customer_quote`, `manage_objection`, `manage_anti_slop_rule`, `manage_attack_angle`, `review_records`, `archive_records`, `scrape_source`, `enrich_record`, `generate_records`, `draft_brand_content`, `approve_write_batch`, `batch_call`.

| Task | Call |
|------|------|
| **Start a session** | `get_agent_briefing` (add `include: ["tool_map"]` for which tools read and write each section) |
| **Read part of a kit** | `get_brand_kit` with only the `sections` you need (`core`, `expression`, `governance`, `audience`, `products`, `competitors`, `knowledge_files` and more) |
| **Context for one task** | `get_brand_context_for_agent` with a `task_type` and `platform` |
| **Check a draft** | `check_draft` (banned terms, writing constraints and anti-slop rules, per platform) |
| **Edit kit sections** | `update_brand_kit` with one object per section; several sections apply together or not at all |
| **Edit records** | `manage_product`, `manage_audience_persona`, `manage_competitor` and the other `manage_*` tools, with `action` |
| **Remove a record** | `archive_records` (restorable; there are no hard deletes) |
| **Long jobs** | `scrape_source`, `enrich_record`, `generate_records` return a `run_id`; poll `get_run` |

The live, authoritative catalog is what `tools/list` returns, and it is documented at
**https://www.brandkitos.com/mcp-documentation**.

### Upgrading from 2.x

Version 3.0 retired the 2.x tool names. There are no aliases: a call to a retired name
is refused, and the error names the 3.0 call that replaces it. The full old-to-new
table is in `supabase/functions/mcp-server/surface-v3.ts` (`V3_REPLACEMENTS`) and on
the docs page.

## Access, scopes & safety

- Every **write** requires an API key scoped to the section (`brand_kit:write:<section>`) **and**
  verified membership on the target brand kit.
- Write tools accept **`dry_run`** to preview the exact change first; tools that spend credits
  require a **two-step confirmation** (`dry_run`, then `confirm`).
- All writes are **audit-logged** server-side.
- Reads are gated by the same brand-kit membership checks the app uses.

## Versioning

The server is versioned with `SERVER_VERSION` (currently `v3.0.0-alpha.30`). Client tool caches are
keyed to it: reconnect (or the version bump) refreshes the tool list. See
[`CHANGELOG.md`](./CHANGELOG.md). This repository is re-published on every server release.

## This repository

This is a **read-only mirror generated from the Brand Kit OS monorepo** (the single source of
truth). Do not open code PRs against files here. See [`MIRROR.md`](./MIRROR.md) for how fixes
are made upstream and flow back. **Bug reports and questions are welcome** via the issue tracker.

## Support

- Product, docs & sign-up: **https://www.brandkitos.com**
- Tool reference: **https://www.brandkitos.com/mcp-documentation**
- Issues: this repository's tracker

## License

MIT © RealBlockAI. See [`LICENSE`](./LICENSE).
