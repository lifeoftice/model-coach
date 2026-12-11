// Pure logic: no I/O, safe to unit-test, cheap on every prompt.
//
// 1. classify(prompt) puts the task on a five-rung ladder (or abstains when unsure).
// 2. compare(current setup, rung) says whether to move up, down, or stay.
//
// Keyword rules are merged from the open-source routers this was checked against:
//   lsps9150414/claude-code-effort-suggest, mustafa-hidiroglu/claude-code-prompt-router,
//   Qcko/claude-code-effort-router, nobodyohm-web/claude-code-model-router.
// Rung choices follow the Claude docs: Fable starts at `high`; Opus 5.5, Sonnet 5.5
// and Haiku 5.5 default to `medium`; `max` is for the rare task where cost doesn't matter.

export type Family = 'haiku' | 'sonnet' | 'opus' | 'fable'
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type Rung = { tier: 1 | 2 | 3 | 4 | 5; family: Family; effort: Effort; label: string }

/** The ladder, cheapest first. Each rung is the cheapest setup that does that kind of task well. */
export const LADDER: Readonly<Record<Rung['tier'], Rung>> = {
  1: { tier: 1, family: 'haiku', effort: 'medium', label: 'quick op' },
  2: { tier: 2, family: 'sonnet', effort: 'medium', label: 'light task' },
  3: { tier: 3, family: 'opus', effort: 'medium', label: 'standard build' },
  4: { tier: 4, family: 'opus', effort: 'high', label: 'tricky work' },
  5: { tier: 5, family: 'fable', effort: 'high', label: 'hard problem' },
}

type Rule = { tier: Rung['tier']; why: string; re: RegExp; maxLen?: number }

// Checked from the top tier down; the highest tier that matches wins.
const RULES: readonly Rule[] = [
  // 5: Fable high
  { tier: 5, why: 'architecture', re: /\bsystem design\b|\bre-?architect\w*\b|\b(?:re)?design(?:ing)? (?:the |a |an |our |my )?(?:whole |entire |new )?(?:system|architecture|platform|backend|infrastructure)\b|\barchitecture (?:plan|overhaul|change|decision)s?\b/i },
  { tier: 5, why: 'hard bug hunt', re: /\broot[- ]cause\b|\brace conditions?\b|\bdeadlocks?\b|\bmemory leaks?\b|\bheisenbug\b|\bflaky\b|\bintermittent(?:ly)?\b|\bsegfaults?\b|\bcore dump\b|\bbisect\b/i },
  { tier: 5, why: 'keeps failing', re: /\b(?:failed|failing|broken|crash\w*|erroring)\s+(?:again|still)\b|\bstill (?:broken|failing|not working|crashing)\b|\bdidn'?t (?:work|fix|help)\b|\bsame (?:error|bug|issue|problem)\b|\b(?:third|another|one more) (?:time|attempt|try)\b|\bkeeps? (?:failing|breaking|crashing)\b/i },
  { tier: 5, why: 'big build', re: /\bfrom scratch\b|\bend[- ]to[- ]end\b|\bproduction[- ]ready\b|\bbuild (?:me )?(?:a|an|the) (?:full|whole|entire|complete) \w+/i },
  { tier: 5, why: 'codebase-wide change', re: /\bmigrat(?:e|ion)\b[^.\n]{0,40}\b(?:to|from|database|framework|stack)\b|\bcodebase[- ]wide\b|\bacross the (?:whole|entire) (?:codebase|repo|project|app)\b|\bsystem-?wide\b|\bmonorepo\b/i },
  { tier: 5, why: 'deep reasoning', re: /\bprove\b|\bformal(?:ly)? verif\w*\b|\bliterature review\b|\bdue diligence\b|\bdeep research\b|\bthreat model\b/i },

  // 4: Opus high
  { tier: 4, why: 'debugging', re: /\bdebug\w*\b|\binvestigat\w*\b|\bstack ?trace\b|\bwhy (?:is|does|do|did|isn'?t|doesn'?t|won'?t|can'?t)\b[^?\n]{0,60}\b(?:fail|crash|break|error|work|load|render|show)\w*|\bnot working\b|\bthrows?\b|\bexception\b|\b(?:500|404|401|403) error\b/i },
  { tier: 4, why: 'refactor or review', re: /\brefactor\w*\b|\b(?:code )?review\b|\baudit\b|\bclean ?up the (?:code|codebase)\b|\brestructur\w*\b|\breorganiz\w*\b/i },
  { tier: 4, why: 'security or performance', re: /\bsecur\w*\b|\bvulnerab\w*\b|\bperformance\b|\boptimi[sz]\w*\b|\bspeed up\b|\bslow\b/i },
  { tier: 4, why: 'auth, payments or data', re: /\bauth\w*\b|\blog ?in\b|\bsign ?up\b|\bpayments?\b|\bstripe\b|\bcheckout\b|\bdatabase\b|\bschema\b|\bwebhooks?\b|\bintegrat\w*\b/i },
  { tier: 4, why: 'design a feature', re: /\b(?:plan|design|spec)(?:ning)? (?:out )?(?:the |a |an |how )\b|\btrade-?offs?\b|\bapproach(?:es)? for\b/i },

  // 3: Opus medium
  { tier: 3, why: 'building', re: /\b(?:build|implement|create|add|make|write|code|set ?up|wire ?up)\b[^.\n]{0,40}\b(?:page|component|feature|section|form|endpoint|api|route|function|script|app|site|website|modal|button|navbar|footer|hero|layout|test|hook|cron|bot|tool)s?\b/i },
  { tier: 3, why: 'fixing a bug', re: /\bfix\w*\b[^.\n]{0,30}\b(?:bug|issue|error|layout|styling|style|css|broken)\b|\bbug\b/i },
  { tier: 3, why: 'changing code', re: /\b(?:update|change|modify|tweak|restyle|redesign)\b[^.\n]{0,40}\b(?:page|component|layout|styles?|css|design|code|function|section|ui)\b|\bdeploy\w*\b|\bresponsive\b|\bmobile view\b/i },

  // 2: Sonnet medium
  { tier: 2, why: 'explain or summarize', re: /\bexplain\b|\bsummari[sz]\w*\b|\btl;?dr\b|\bwalk me through\b|\bhow (?:does|do) (?:this|that|it|the)\b|\bwhat (?:does|is|are) (?:this|that|the)\b/i },
  { tier: 2, why: 'advice or ideas', re: /\bideas?\b|\bsuggestions?\b|\btips?\b|\badvice\b|\brecommend\w*\b|\bimprove (?:my|the|our)\b|\bwhat should i\b|\bany thoughts\b|\bshould i\b|\bcompare\b|\bpros and cons\b/i },
  { tier: 2, why: 'writing', re: /\b(?:write|draft|rewrite|edit|proofread|polish)\b[^.\n]{0,30}\b(?:copy|email|caption|post|bio|blurb|headline|description|text|message|paragraph|reply)\b/i },
  { tier: 2, why: 'transform data', re: /\bconvert\b[^.\n]{0,30}\bto (?:json|csv|yaml|markdown|table)\b|\btranslate\b|\bclassify\b|\bextract\b|\bparse\b/i },

  // 1: Haiku
  { tier: 1, why: 'tidy-up', re: /\btypos?\b|\bspelling\b|\brename\b|\breformat\b|\bformat (?:this|the)\b|\blint\b|\bprettier\b|\bbump (?:the )?version\b/i },
  { tier: 1, why: 'lookup', re: /\bwhere (?:is|are|does|do)\b|\bwhich file\b|\bfind (?:the|all|where|every)\b|\blist (?:the|all|every|my)\b|\blook for\b|\bshow me\b/i, maxLen: 200 },
  { tier: 1, why: 'shell or git', re: /^\s*(?:git|npm|pnpm|yarn|bun|ls|cd|cat|mkdir|rm|mv|cp|brew|pip|make)\b|\bcommit (?:this|these|it|the changes)\b|\b(?:push|pull) (?:it|this|the)\b|\brun (?:the )?(?:tests?|build|lint|dev server)\b/i, maxLen: 200 },
]

export type Verdict = { rung: Rung; why: string[] }

/** The rung this prompt needs, or undefined when there's no clear signal (we then stay quiet). */
export function classify(raw: string): Verdict | undefined {
  const text = raw.trim()
  if (!text) return undefined
  const scanned = text.length > 4000 ? text.slice(0, 3000) + '\n' + text.slice(-1000) : text

  let tier: Rung['tier'] | undefined
  const why: string[] = []
  for (const r of RULES) {
    if (r.maxLen !== undefined && text.length > r.maxLen) continue
    if (tier !== undefined && r.tier < tier) break
    if (r.re.test(scanned)) {
      tier = r.tier
      why.push(r.why)
    }
  }

  // Size signals (after Qcko's router): lots of files, steps or text means more work.
  const fileRefs = (text.match(/@[\w./-]+|\b[\w-]+\.(?:ts|tsx|js|jsx|py|go|rs|rb|java|css|html|sql|swift|kt)\b/g) ?? []).length
  const steps = (text.match(/^\s*(?:\d+[.)]|[-*])\s+/gm) ?? []).length
  const bump = (fileRefs >= 3 ? 1 : 0) + (steps >= 4 ? 1 : 0) + (text.length >= 1500 ? 1 : 0)
  if (bump > 0) {
    if (tier === undefined) tier = 3
    if (tier < 4) {
      tier = Math.min(4, tier + bump) as Rung['tier']
      why.push(fileRefs >= 3 ? 'several files' : steps >= 4 ? 'many steps' : 'long brief')
    }
  }

  return tier === undefined ? undefined : { rung: LADDER[tier], why }
}

/** The keyword Claude Code treats as a one-prompt Ultracode opt-in, unless backticked. */
export function asksUltracode(text: string): boolean {
  return /(?<!`)\bultracode\b(?!`)/i.test(text)
}

export type Setup = { model: string; effort?: string; isUltracode: boolean }

export function family(model: string): Family | undefined {
  const m = /\b(haiku|sonnet|opus|fable|mythos)\b|(haiku|sonnet|opus|fable|mythos)/i.exec(model)
  const name = (m?.[1] ?? m?.[2])?.toLowerCase()
  return name === 'mythos' ? 'fable' : (name as Family | undefined)
}

const MODEL_RANK: Record<Family, number> = { haiku: 0, sonnet: 1, opus: 2, fable: 3 }
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

function effortOf(s: Setup): Effort {
  const e = s.effort as Effort | undefined
  return e && EFFORTS.includes(e) ? e : 'medium' // the default on every current model
}

export type Advice = {
  direction: 'up' | 'down' | 'mixed'
  line: string
  commands: string[]
  key: string
  /** Where it would switch to. */
  target: { family: Family; effort: Effort }
  /** Short labels for the two buttons, e.g. "Opus medium" and "Sonnet high". */
  to: string
  from: string
  /** Price per token of the target next to the current model, e.g. "2× the price per token". */
  cost: string
}

/** List price per million output tokens (input is in the same ratio), Dec 2026. */
const PRICE: Record<Family, number> = { haiku: 0.5, sonnet: 10, opus: 20, fable: 40 }
/** List price per million input tokens, Dec 2026. */
const PRICE_IN: Record<Family, number> = { haiku: 0.1, sonnet: 2, opus: 4, fable: 8 }

/** A cache write costs 1.25x the input price; a cache read 0.1x. */
const CACHE_WRITE = 1.25
const CACHE_READ = 0.1
/** A rough task: this many requests in one turn, each writing this many output tokens. */
const TASK_REQUESTS = 8
const TASK_OUTPUT_TOKENS = 1500

/** Token counts one request reports (a turn step's stop chunk). */
export type RequestUsage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  ephemeral_1h_input_tokens?: number
  model: string
}

/** List-price cost of one request, in US dollars. One-hour cache writes cost 2x input. */
export function requestUsd(u: RequestUsage): number {
  const f = family(u.model)
  if (!f) return 0
  const pin = PRICE_IN[f]
  const w1h = u.ephemeral_1h_input_tokens ?? 0
  const w5m = Math.max(0, u.cache_creation_input_tokens - w1h)
  const input = u.input_tokens * pin + w5m * pin * CACHE_WRITE + w1h * pin * 2 + u.cache_read_input_tokens * pin * CACHE_READ
  return (input + u.output_tokens * PRICE[f]) / 1e6
}

export type Plan = 'pro' | 'max' | 'ultra'

/**
 * What a full limit window holds in API dollars, from third-party measurements (Anthropic
 * publishes only multiples of Pro). Weekly: wokey.ai tracker, Nov 30 to Dec 7 2026 (Pro 138
 * accounts, Max 10, Ultra many; middle halves Pro $157-176, Max $741-826, Ultra $1,428-1,721).
 * Session (5-hour): one user's logged limit hits (Pro median ~$11, Max $58-93). Ultra has no
 * 5-hour limit on verified accounts.
 */
export const PLAN_USD: Record<Plan, { five_hour?: number; seven_day: number }> = {
  pro: { five_hour: 11, seven_day: 170 },
  max: { five_hour: 70, seven_day: 785 },
  ultra: { seven_day: 1590 },
}

export const PLAN_NAME: Record<Plan, string> = { pro: 'Pro', max: 'Max', ultra: 'Ultra' }

/** The plan from the session's subscription and rate-limit tier (Max 20x was renamed Ultra). */
export function detectPlan(subscription?: string, tier?: string): Plan | undefined {
  const t = `${tier ?? ''} ${subscription ?? ''}`.toLowerCase()
  if (/ultra|20x/.test(t)) return 'ultra'
  if (/max|5x/.test(t)) return 'max'
  if (/\bpro\b/.test(t)) return 'pro'
  return undefined
}

/** Points of a limit window per API dollar, from the plan alone; undefined where unknown. */
export function seedPctPerUsd(plan: Plan | undefined, windowKind: string): number | undefined {
  if (!plan) return undefined
  const usd = windowKind === 'five_hour' ? PLAN_USD[plan].five_hour : windowKind === 'seven_day' ? PLAN_USD[plan].seven_day : undefined
  return usd ? 100 / usd : undefined
}

/**
 * Learned figures come from this machine's replies against a meter that also counts other
 * machines, claude.ai and the phone, so they can run high. Keep them near the plan's figure.
 */
export function clampToSeed(learned: number, seed: number | undefined): number {
  if (seed === undefined) return learned
  return Math.min(seed * 1.5, Math.max(seed * 0.6, learned))
}

/** What the new model pays to read the whole chat once, in US dollars at list price. */
export function rereadUsd(want: Family, contextTokens: number): number {
  return (contextTokens / 1e6) * PRICE_IN[want] * CACHE_WRITE
}

/** Rough list-price cost of one task on a model, given whether its cache already holds the chat. */
function taskUsd(f: Family, contextTokens: number, isCacheWarm: boolean): number {
  const c = contextTokens / 1e6
  const first = c * PRICE_IN[f] * (isCacheWarm ? CACHE_READ : CACHE_WRITE)
  const rest = (TASK_REQUESTS - 1) * c * PRICE_IN[f] * CACHE_READ
  const output = TASK_REQUESTS * (TASK_OUTPUT_TOKENS / 1e6) * PRICE[f]
  return first + rest + output
}

/**
 * Whether moving to a cheaper model still saves money once it has re-read the chat.
 * A long chat can make a cheaper model cost more for the task at hand.
 */
export function isCheaperWorthIt(have: Family, want: Family, contextTokens: number): boolean {
  if (have === want) return true
  return taskUsd(want, contextTokens, false) < taskUsd(have, contextTokens, true)
}

function costNote(have: Family, want: Family): string {
  if (have === want) return 'same price per token'
  const r = PRICE[want] / PRICE[have]
  if (r >= 1) return `${r}× the price per token`
  return `1/${Math.round(1 / r)} the price per token`
}

const NAME: Record<Family, string> = { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus', fable: 'Fable' }

/** What to switch to, or undefined when the current setup already fits. */
export function compare(s: Setup, v: Verdict): Advice | undefined {
  const have = family(s.model)
  if (!have) return undefined // unknown model: don't guess
  const want = v.rung
  const effort = effortOf(s)

  const modelGap = MODEL_RANK[want.family] - MODEL_RANK[have]
  const effortGap = EFFORTS.indexOf(want.effort) - EFFORTS.indexOf(effort)
  const ultracodeExtra = s.isUltracode && !v.why.includes('big build')
  if (modelGap === 0 && effortGap === 0 && !ultracodeExtra) return undefined

  const commands: string[] = []
  if (ultracodeExtra) commands.push('/effort ultracode off')
  if (modelGap !== 0) commands.push(`/model ${want.family}`)
  if (effortGap !== 0 || modelGap !== 0) commands.push(`/effort ${want.effort}`)

  const isUp = modelGap > 0 || (modelGap === 0 && effortGap > 0)
  const isDown = modelGap < 0 || (modelGap === 0 && effortGap < 0) || ultracodeExtra
  const direction = isUp && !isDown ? 'up' : isDown && !isUp ? 'down' : 'mixed'

  const now = `${NAME[have]} ${effort}${s.isUltracode ? ' + Ultracode' : ''}`
  const target = `${NAME[want.family]} ${want.effort}`
  const task = `${want.label}${v.why.length ? ` (${v.why.join(', ')})` : ''}`
  const line =
    modelGap === 0 && effortGap === 0
      ? `Ultracode is overkill for this ${task}: one agent on ${target} is enough.`
      : direction === 'up'
        ? `${now} is too light for this ${task}. Best fit: ${target}.`
        : direction === 'down'
          ? `${now} is more than this ${task} needs. Best fit: ${target}.`
          : `${now} doesn't fit this ${task}. Best fit: ${target}.`

  return {
    direction,
    line,
    commands,
    key: `${now}>${target}`,
    target: { family: want.family, effort: want.effort },
    to: target,
    from: now,
    cost:
      modelGap !== 0
        ? costNote(have, want.family)
        : effortGap > 0
          ? 'same price per token, more thinking'
          : effortGap < 0
            ? 'same price per token, less thinking'
            : 'one agent instead of many',
  }
}
