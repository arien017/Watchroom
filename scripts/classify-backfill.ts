/**
 * ONE-OFF VALIDATION BACKFILL: runs the EXISTING production classifier
 * (lib/llm/classify.ts) over every real (non-seed) publication and records a
 * classification for a single firm, assembling the classifier input exactly the
 * way the production Inngest classify function does (lib/inngest/functions.ts,
 * classify-publication).
 *
 * RUN BY HAND with the service-role key (read from env; never printed):
 *   NEXT_PUBLIC_SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... ANTHROPIC_API_KEY=... \
 *     npx tsx scripts/classify-backfill.ts [--dry-run] [--limit N]
 *
 * FLAGS:
 *   --dry-run   print the candidate list (id, domain, input kind, chars, status,
 *               title) plus counts; makes no API calls and no writes.
 *   --limit N   classify only the first N not-yet-classified candidates.
 *
 * BEHAVIOUR:
 *   - Candidates: all rows in publications WHERE url NOT LIKE 'https://seed.local/%'.
 *   - Idempotent by skipping, not by upsert: publication_ids already present in
 *     classifications for this firm are skipped (plain SELECT; no onConflict).
 *   - Sequential, one publication at a time. A per-item failure is logged with the
 *     publication id, retried once, then the run continues.
 *   - Writes the production column shape: firm_id, publication_id,
 *     materiality_score, rationale, model_version.
 *
 * OUT OF SCOPE BY DESIGN: no Inngest events, no briefings, no summarisation.
 * High-scoring items are recorded but nothing is delivered.
 */
import { createClient } from '@supabase/supabase-js'
import { classifyPublication } from '../lib/llm/classify'

// DELOITTE test firm.
const FIRM_ID = 'fe739d35-7c79-47a9-9c5a-2f8ba43702b8'

const SEED_URL_PREFIX = 'https://seed.local/'

// Recorded verbatim, matching what the production classify function writes in
// lib/inngest/functions.ts and the model used by lib/llm/classify.ts.
// Do not change without founder instruction (CLAUDE.md).
const MODEL_VERSION = 'claude-haiku-4-5-20251001'

// --- args ---------------------------------------------------------------------
function usage(): never {
  console.error('Usage: npx tsx scripts/classify-backfill.ts [--dry-run] [--limit N]')
  console.error('  --dry-run   list candidates; no API calls, no writes.')
  console.error('  --limit N   classify only the first N not-yet-classified candidates.')
  process.exit(1)
}

let dryRun = false
let limit: number | null = null
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]
  if (arg === '--dry-run') {
    dryRun = true
  } else if (arg === '--limit') {
    const n = Number(argv[++i])
    if (!Number.isInteger(n) || n <= 0) usage()
    limit = n
  } else {
    usage()
  }
}

// --- env (service-role; never printed) ----------------------------------------
const url = process.env.NEXT_PUBLIC_SUPABASE_URL
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !serviceKey) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in env.')
  process.exit(1)
}
if (!dryRun && !process.env.ANTHROPIC_API_KEY) {
  console.error('Error: ANTHROPIC_API_KEY environment variable is not set.')
  process.exit(1)
}

const supabase = createClient(url, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false },
})

// --- types and helpers ----------------------------------------------------------
type PublicationRow = {
  id: string
  title: string
  url: string | null
  detail: Record<string, unknown> | null
  published_at: string | null
}

type Candidate = {
  pub: PublicationRow
  domain: string
  text: string
  inputKind: 'body' | 'snippet-only' | 'empty'
}

type ScoredItem = {
  id: string
  domain: string
  title: string
  score: number
  rationale: string
}

function domainOf(pubUrl: string | null): string {
  if (!pubUrl) return 'unknown'
  try {
    return new URL(pubUrl).hostname.replace(/^www\./, '')
  } catch {
    return 'unknown'
  }
}

// Source titles and model rationales can contain em or en dashes; console copies
// are sanitised to plain hyphens. Stored values are untouched.
function noDashes(s: string): string {
  return s.replace(/[\u2013\u2014]/g, '-')
}

// Mirrors the production input assembly in lib/inngest/functions.ts: APRA items
// carry full body text in detail.body; TGA items only have detail.description.
// Prefer body, fall back to description. No truncation.
function toCandidate(pub: PublicationRow): Candidate {
  const detail = pub.detail as Record<string, unknown> | null
  const text = String(detail?.body ?? detail?.description ?? '')
  const inputKind: Candidate['inputKind'] =
    detail?.body != null ? 'body' : detail?.description != null ? 'snippet-only' : 'empty'
  return { pub, domain: domainOf(pub.url), text, inputKind }
}

function bandsOf(scores: number[]): [number, number, number, number] {
  let under40 = 0
  let from40to59 = 0
  let from60to69 = 0
  let from70up = 0
  for (const s of scores) {
    if (s < 40) under40++
    else if (s < 60) from40to59++
    else if (s < 70) from60to69++
    else from70up++
  }
  return [under40, from40to59, from60to69, from70up]
}

function distributionRow(label: string, scores: number[]): string {
  const n = scores.length
  const min = Math.min(...scores)
  const max = Math.max(...scores)
  const mean = (scores.reduce((sum, s) => sum + s, 0) / n).toFixed(1)
  const [under40, from40to59, from60to69, from70up] = bandsOf(scores)
  return (
    label.padEnd(16) +
    String(n).padStart(4) +
    String(min).padStart(6) +
    String(max).padStart(6) +
    mean.padStart(8) +
    String(under40).padStart(9) +
    String(from40to59).padStart(7) +
    String(from60to69).padStart(7) +
    String(from70up).padStart(8)
  )
}

// --- data access ----------------------------------------------------------------
async function fetchFirmProfile(): Promise<{ name: string; [key: string]: unknown }> {
  const { data, error } = await supabase
    .from('firms')
    .select('id, name, firm_profiles(attributes)')
    .eq('id', FIRM_ID)
    .single()
  if (error || !data) throw new Error(`Firm ${FIRM_ID} not found: ${error?.message}`)
  // Runtime shape: firm_profiles is a single object (firm_id is unique), but
  // supabase-js infers an array; same cast as lib/inngest/functions.ts.
  const firm = data as unknown as {
    id: string
    name: string
    firm_profiles: { attributes: Record<string, unknown> } | null
  }
  if (!firm.firm_profiles?.attributes) {
    throw new Error(
      `No firm_profiles.attributes for firm ${FIRM_ID}; refusing to classify without a profile.`
    )
  }
  // Same profile assembly as production: firm name plus profile attributes.
  return { name: firm.name, ...firm.firm_profiles.attributes }
}

async function fetchCandidates(): Promise<Candidate[]> {
  const { data, error } = await supabase
    .from('publications')
    .select('id, title, url, detail, published_at')
    .not('url', 'like', `${SEED_URL_PREFIX}%`)
    .order('published_at', { ascending: true })
    .order('id', { ascending: true })
  if (error) throw new Error(`publications select failed: ${error.message}`)
  return ((data ?? []) as PublicationRow[]).map(toCandidate)
}

async function fetchAlreadyClassified(): Promise<Set<string>> {
  const { data, error } = await supabase
    .from('classifications')
    .select('publication_id')
    .eq('firm_id', FIRM_ID)
    .limit(10000)
  if (error) throw new Error(`classifications select failed: ${error.message}`)
  return new Set((data ?? []).map((r) => (r as { publication_id: string }).publication_id))
}

async function classifyAndInsert(
  candidate: Candidate,
  profile: { name: string; [key: string]: unknown }
): Promise<ScoredItem> {
  const result = await classifyPublication(
    { title: candidate.pub.title, text: candidate.text },
    profile
  )
  const { error } = await supabase.from('classifications').insert({
    firm_id: FIRM_ID,
    publication_id: candidate.pub.id,
    materiality_score: result.materiality_score,
    rationale: result.rationale,
    model_version: MODEL_VERSION,
  })
  if (error) throw new Error(`classifications insert failed: ${error.message}`)
  return {
    id: candidate.pub.id,
    domain: candidate.domain,
    title: candidate.pub.title,
    score: result.materiality_score,
    rationale: result.rationale,
  }
}

// --- output ----------------------------------------------------------------------
function printDryRun(candidates: Candidate[], done: Set<string>, toClassify: Candidate[]): void {
  const willClassify = new Set(toClassify.map((c) => c.pub.id))
  console.log('')
  console.log(
    'id'.padEnd(38) +
      'domain'.padEnd(13) +
      'input'.padEnd(14) +
      'chars'.padStart(6) +
      '  ' +
      'status'.padEnd(12) +
      'title'
  )
  console.log('-'.repeat(100))
  for (const c of candidates) {
    const status = done.has(c.pub.id)
      ? 'skip'
      : willClassify.has(c.pub.id)
        ? 'classify'
        : 'over-limit'
    console.log(
      c.pub.id.padEnd(38) +
        c.domain.padEnd(13) +
        c.inputKind.padEnd(14) +
        String(c.text.length).padStart(6) +
        '  ' +
        status.padEnd(12) +
        noDashes(c.pub.title)
    )
  }

  const byDomain = new Map<string, number>()
  for (const c of candidates) byDomain.set(c.domain, (byDomain.get(c.domain) ?? 0) + 1)
  const skipped = candidates.filter((c) => done.has(c.pub.id)).length
  const overLimit = candidates.length - skipped - toClassify.length

  console.log('')
  console.log(`Candidates: ${candidates.length}`)
  for (const [d, n] of [...byDomain.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${d}: ${n}`)
  }
  console.log(`Would skip (already classified): ${skipped}`)
  console.log(`Would classify: ${toClassify.length}`)
  if (overLimit > 0) console.log(`Not attempted (over --limit): ${overLimit}`)
  console.log('API calls made: 0. Writes made: 0.')
}

function printReport(
  candidateCount: number,
  skipped: number,
  overLimit: number,
  classified: ScoredItem[],
  failed: Array<{ id: string; error: string }>
): void {
  console.log('')
  console.log('Run report')
  console.log('----------')
  console.log(`Candidates:                   ${candidateCount}`)
  console.log(`Skipped (already classified): ${skipped}`)
  if (overLimit > 0) console.log(`Not attempted (over --limit): ${overLimit}`)
  console.log(`Classified:                   ${classified.length}`)
  console.log(`Failed:                       ${failed.length}`)
  for (const f of failed) console.log(`  failed: ${f.id}  ${noDashes(f.error)}`)

  if (classified.length === 0) {
    console.log('\nNo items classified in this run; no score distribution to report.')
    return
  }

  console.log('')
  console.log('Score distribution (this run)')
  const header =
    'domain'.padEnd(16) +
    'n'.padStart(4) +
    'min'.padStart(6) +
    'max'.padStart(6) +
    'mean'.padStart(8) +
    'under40'.padStart(9) +
    '40-59'.padStart(7) +
    '60-69'.padStart(7) +
    '70plus'.padStart(8)
  console.log(header)
  console.log('-'.repeat(header.length))
  console.log(distributionRow('overall', classified.map((c) => c.score)))
  const byDomain = new Map<string, number[]>()
  for (const c of classified) {
    const scores = byDomain.get(c.domain) ?? []
    scores.push(c.score)
    byDomain.set(c.domain, scores)
  }
  for (const [d, scores] of [...byDomain.entries()].sort((a, b) => b[1].length - a[1].length)) {
    console.log(distributionRow(d, scores))
  }

  const byScoreDesc = [...classified].sort((a, b) => b.score - a.score)
  console.log('\nTop 5 by score')
  for (const item of byScoreDesc.slice(0, 5)) {
    console.log(`  ${String(item.score).padStart(3)}  ${noDashes(item.title)}`)
    console.log(`       rationale: ${noDashes(item.rationale)}`)
  }
  console.log('\nBottom 5 by score')
  for (const item of byScoreDesc.slice(-5).reverse()) {
    console.log(`  ${String(item.score).padStart(3)}  ${noDashes(item.title)}`)
    console.log(`       rationale: ${noDashes(item.rationale)}`)
  }
}

// --- main -------------------------------------------------------------------------
async function main(): Promise<void> {
  console.log(`Classify backfill for firm ${FIRM_ID}${dryRun ? ' (dry run)' : ''} ...`)

  const profile = await fetchFirmProfile()
  console.log(`Firm profile loaded: ${String(profile.name)}`)

  const candidates = await fetchCandidates()
  const done = await fetchAlreadyClassified()

  const pending = candidates.filter((c) => !done.has(c.pub.id))
  const skipped = candidates.length - pending.length
  const toClassify = limit !== null ? pending.slice(0, limit) : pending
  const overLimit = pending.length - toClassify.length

  if (dryRun) {
    printDryRun(candidates, done, toClassify)
    return
  }

  console.log(
    `Candidates: ${candidates.length}, already classified: ${skipped}, to classify: ${toClassify.length}`
  )

  const classified: ScoredItem[] = []
  const failed: Array<{ id: string; error: string }> = []

  for (const [i, candidate] of toClassify.entries()) {
    const tag = `[${i + 1}/${toClassify.length}]`
    try {
      let item: ScoredItem
      try {
        item = await classifyAndInsert(candidate, profile)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`${tag} ${candidate.pub.id} failed (${noDashes(msg)}); retrying once`)
        item = await classifyAndInsert(candidate, profile)
      }
      classified.push(item)
      console.log(
        `${tag} score ${String(item.score).padStart(3)}  ${candidate.domain.padEnd(12)} ${noDashes(candidate.pub.title)}`
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error(`${tag} ${candidate.pub.id} failed after retry (${noDashes(msg)}); continuing`)
      failed.push({ id: candidate.pub.id, error: msg })
    }
  }

  printReport(candidates.length, skipped, overLimit, classified, failed)
}

main().catch((err) => {
  console.error('Backfill failed:', err instanceof Error ? err.message : err)
  process.exit(1)
})
