# Sentry build session handover #12

**Date:** 3 July 2026
**Session focus:** First real-corpus classifier pass (Level 2 classifier-quality validation), Supabase MCP wiring for Claude Code, ground-truth discovery of pre-existing real ingestion
**Branch state at close:** `main` ahead of `origin/main` by 2 commits pending push, working tree otherwise clean

---

## Headline outcome

The classifier (Haiku 4.5) is validated on real regulator content for the first time. It runs end-to-end over 71 real publications against the DELOITTE profile, scores them correctly, and the materiality separation matches the pre-registered expectation. Level 2 classifier-quality validation is discharged. This supersedes the standing "all product data runs on synthetic seed data" description, which was in any case false (see ground-truth correction below).

Prior to this session the classifier had been chosen and bench-tested on individual items (Session 3, "tested and kept") but had never persisted output on the real corpus at scale, and no distribution had ever been reviewed. That gap is now closed.

---

## What shipped this session

### 1. classify-backfill validation script

One new file, `scripts/classify-backfill.ts`, a one-off validation harness that runs the EXISTING production classifier (`lib/llm/classify.ts`, `classifyPublication`) over all real (non-seed) publications for a single firm. Reuses the production classifier and the production input-assembly logic from `lib/inngest/functions.ts` verbatim (no new prompt, no direct API calls, no model-string change). Does not emit Inngest events and does not generate briefings, by design, so the classifier could be validated in isolation with a human gate before any summariser run.

Behaviour: candidate set is `publications WHERE url NOT LIKE 'https://seed.local/%'`; firm hard-coded to DELOITTE `fe739d35-7c79-47a9-9c5a-2f8ba43702b8`; idempotency by SELECT-then-skip on `(firm_id, publication_id)` (no upsert, no onConflict); sequential with one retry per item; `--dry-run` and `--limit N` flags; full end-of-run distribution report. Writes `firm_id, publication_id, materiality_score, rationale, model_version`, with `model_version` recorded as the real string `claude-haiku-4-5-20251001`, never `dev-seed`.

Verified in gate order: dry-run showed exactly 71 candidates (50 tga.gov.au, 21 apra.gov.au), 0 skipped, 0 API calls; `--limit 3` classified 3, 0 failed; idempotency re-check on a second dry-run showed 3 skip / 68 remaining. Full run then completed. Post-run ground-truth check: `real_pubs 71 / real_classifications 71 / unclassified_real 0`.

Commit: `Add classify-backfill validation script for real-corpus classifier pass`

### 2. Supabase MCP server wired into Claude Code (read-only, project-scoped)

Added a project-scoped `.mcp.json` at the repo root registering the Supabase MCP server as a local stdio process with the `--read-only` flag and the project ref. Read-only is deliberate: it lets Claude Code see live schema and data to inform the code it writes without being able to mutate the database, preserving the standing rule that all SQL is hand-applied in the SQL Editor then repaired into migration history. The `claude.ai` account-level Supabase connector (which exposes `execute_sql` and `apply_migration` with no read-only constraint) was disabled for Claude Code sessions to close the write-capable back door.

The access token is a Supabase personal access token (management-plane, distinct from the project anon/service-role keys), stored in `~/.zshrc` only, never in `.mcp.json` (its `env` block is empty `{}`) and never in `.env.local` (which the shell does not source, so the MCP process could not read it there).

Commit: `Add project-scoped read-only Supabase MCP config`

---

## Classifier validation result (the actual verdict)

Pass. On real content, Haiku separates material prudential items from irrelevant consumer noise cleanly, with thresholds behaving as designed.

**APRA (21 items), the direction that carries the product's value:**
- Top: Senate Economics Legislation Committee opening statement at 72 (above the alerts threshold of 70).
- Dense prudential band at 62 (above the digest threshold of 60): IRB accreditation pathway, bank licensing framework consultation, System Risk Outlook, APS 221 Large Exposures FAQ, three-tiered proportionality approach, actuaries summit remarks, liquidity treatment FAQ.
- Middle band at 42: macroprudential settings, enforcement-adjacent items (e.g. Xinja chair disqualification).
- Lower band at 35 and below: pure statistical releases (superannuation stats, insurance stats, MADIS), correctly scored low because raw statistics carry limited advisory materiality.

**TGA (50 items), the noise-rejection direction:**
- Range 0 to 15, mean about 4. Consumer product recalls (sunscreens, Ayurvedic medicines, Botox, GLP-1 counterfeits) correctly floored at 0 to 8. This matches the DELOITTE profile's `low_relevance` list, which explicitly excludes retail consumer alerts with no advisory angle.

**The in1Bank item (the one flagged during the run):** "APRA revokes in1Bank's authorised deposit-taking institution licence" scored 25. Investigated at close by reading the full rationale. The score is a defensible judgment, not a miss: Haiku correctly identified it as a retrospective closure notice for an already-completed orderly exit, with no new standards or obligations, and explicitly noted the residual advisory relevance. That is the reasoning a competent analyst would give for scoring a tidying-up enforcement action low. Not a systemic under-scoring problem; the surrounding APRA distribution proves the classifier elevates live prudential content correctly.

**Pre-registered expectation vs result:** the expectation written before the run was "APRA skews moderate to high with prudential items at or above 60; TGA skews low, mostly under 40, few or none above 60." Met on both counts.

---

## Ground-truth corrections to the record (verify-over-handover, again)

1. **The Session 11 claim "all product data currently runs on synthetic seed data" was false.** The `publications` table has held 71 real regulator publications (50 TGA, 21 APRA) since 9 to 10 June 2026, ingested by the TGA and APRA adapters and never recorded in any handover. This session found them (79 total publications vs the 8 the handover implied) and classified them. The accurate prior-state claim was the narrower one: no real publication had ever been *classified*. All 8 classifications were dev-seed on seed publications until this session.

2. **Schema facts that broke first-draft queries and would break any prompt written from memory:** `publications` timestamp column is `ingested_at`, not `created_at`; there is also `published_at` and `event_date`. `sources` has no `name` column. `classifications` score column is `materiality_score` (smallint), confirmed again. `firm_profiles` stores everything in a single `attributes` jsonb.

3. **Input-assembly asymmetry between the two adapters, important for the summariser:** APRA rows carry `detail.body` plus `detail.category`, real scraped article text, 291 to 7442 chars. TGA rows carry only `detail.description`, an RSS snippet of 75 to 281 chars. The production assembly is `text = String(detail?.body ?? detail?.description ?? '')`, which coalesces correctly (body for APRA, description for TGA). Snippet-only input is adequate for the *classifier* (triage) but is a fabrication risk for the *summariser*: a witness-register summary generated from a 160-char snippet would manufacture detail. TGA body backfill is therefore a hard prerequisite before any summariser run touches a TGA item.

---

## Also done / decided

- **Service-role key in `.env.local` was stale/revoked (401 Unregistered API key).** Replaced by hand with the current key from the dashboard. Likely fallout from the Session 11 key rotation not propagating fully into `.env.local`. The dry-run (zero API cost) was used to prove the new key before spending any Haiku calls.
- **Two credentials burned via screenshot this session** (a Supabase personal access token typed at the shell prompt and screenshotted; recovery was to revoke and regenerate). This is now the second and third screenshot credential exposures in the project's history (the Session 11 service-role key was the first). Standing rule adopted below.
- **Low-severity classifier-script characteristic** surfaced by Claude Code's own review and left as-specified: the per-item retry re-runs classify-plus-insert as a unit, so a transient insert failure costs one extra Haiku call for that item, and a lost-response case could mislabel a succeeded item as "failed." Follows from requirement 8 (retry once) plus requirement 5 (no upsert). Acceptable at this volume; revisit at real data volume.

---

## Decisions settled this session (for the Decisions log)

1. **Classifier validation is done via a standalone script that imports the production classifier, not by triggering the Inngest pipeline.** Rationale: the Inngest classify function may cascade into briefing generation and the Opus summariser with no human gate; a standalone script gives identical model/prompt validation with exact control over downstream effects. Two models, two validation gates, human review between them.
2. **Validation run scoped to DELOITTE only** (71 Haiku calls, not 213 across all three firms). One firm's distribution is sufficient signal for a validation pass.
3. **TGA items classified on title-plus-snippet as-is; body backfill deferred but marked mandatory-before-summariser.** Blocking classifier validation on a scrape-hostile TGA body fetch was the wrong trade.
4. **in1Bank score of 25 accepted as correct, not treated as a defect.** Rationale recorded above.
5. **Claude Code gets a read-only Supabase MCP; the write-capable claude.ai connector is disabled for Claude Code.** Preserves the hand-SQL / migration-repair discipline.
6. **Secrets never typed at a shell prompt and never screenshotted.** New standing rule. Typing a secret at the prompt also writes it to `~/.zsh_history`. Secrets go directly into their destination file by hand: `~/.zshrc` for shell-consumed tokens, `.env.local` for app-consumed keys, nowhere in between. Candidate for a one-line addition to `CLAUDE.md` secrets discipline.

---

## Open items carried forward (priority order)

1. **TGA body backfill.** Now a hard prerequisite before any summariser run on TGA items (snippet-only input is a fabrication risk). tga.gov.au flagged scrape-hostile; approach is an engineering question.
2. **Em-dash cleanup in the Chat system prompt string** (`app/api/chat/route.ts`, two em dashes in rule 5 trailing paragraph and rule 6). Carried from Session 11, still owed. Fold into the Option A commit or do standalone.
3. **Chat markdown rendering (Option A).** Still the deferred headline from Session 11: markdown renderer must compose with the stream-safe `citations.ts` segmenter; relax rule 6 in the same logical change. Riskiest streaming work in the Chat surface.
4. Resend domain setup.
5. Customer portal.
6. Alerts/Archive DB-side filtering (still JS-side; fine at current volume, must move before real data volume).
7. AUSTRAC adapter (third real ingestion adapter; the tracker_items schema is the parliamentary-adapter contract).

On the horizon (unchanged): Chat persistence (`conversations`/`messages` tables with RLS), Chat retrieval Option B (full-corpus semantic search / vector store), parliamentary ingestion adapters, deployment track (nothing deployed; still localhost only), fabricated marketing stats/quotes to be replaced before launch.

---

## Process lessons

1. **"Verify completion before concluding" applies to the analyst reading results as strictly as to the agent producing them.** Mid-run, this chat built a confident, high-strength "classifier is fatally broken / advisory-blind" narrative on a partial sample of ONE APRA item (in1Bank at 25, when only 36 of 71 rows had been written). The completed run refuted it: APRA prudential items span 35 to 72 with correct reasoning. The pre-registration methodology was sound; the error was firing the verdict before the run finished. Do not read a distribution off an incomplete run.

2. **Pre-registering the expected distribution is what makes a validation falsifiable.** Because the expectation ("APRA prudential at or above 60") was written before the run, a low score on a material item reads immediately as either a failure or a judgment to investigate, rather than sailing through as a plausible number. This is the single highest-value technique of the session.

3. **`.env.local` is not read by the shell.** An `export` line placed there does nothing for any shell-launched process (including Claude Code's MCP server). Shell-consumed env goes in `~/.zshrc`; app-consumed env goes in `.env.local`. Same variable name, two different consumers, two different loading mechanisms.

4. **Real ingestion happened weeks ago and was never in a handover.** Reinforces the session-open rule: verify live DB state (row counts, not just table presence) against the handover, every session. `list_tables` presence is not the same as content.

---

## State summary at close

- Classifier validated on real corpus. Level 2 classifier-quality validation discharged. 71/71 real publications classified for DELOITTE, idempotent, real `model_version`.
- APRA 35 to 72 (prudential at/above digest threshold), TGA 0 to 15 (consumer noise floored). in1Bank 25 confirmed a correct judgment.
- Summariser (Opus) still NOT validated on real content; TGA body backfill is a prerequisite before it can be.
- `scripts/classify-backfill.ts` committed. `.mcp.json` committed. Both pending push (branch ahead by 2).
- Service-role key refreshed in `.env.local`. Two credentials burned and rotated this session.
- Handover doc pending commit as its own single-purpose commit after push of the two above.
