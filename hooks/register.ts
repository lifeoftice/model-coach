import type { EngineInterface, Register } from 'claude-code'

import {
  asksUltracode,
  classify,
  compare,
  family,
  isCheaperWorthIt,
  clampToSeed,
  detectPlan,
  PLAN_NAME,
  requestUsd,
  rereadUsd,
  seedPctPerUsd,
  type Plan,
  type Advice,
  type Verdict,
} from './coach'

/** After "Keep", don't ask about the same switch again for this long. */
const KEEP_QUIET_MS = 30 * 60 * 1000

/** Prompts a person typed: the terminal, Remote Control (phone/web) and the desktop app (an SDK host). */
const PERSON: ReadonlySet<string> = new Set(['composer', 'bridge', 'sdk'])

/** Drops app-added <system-reminder> blocks so only what the person typed is classified. */
function stripReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
}

type Pending = { verdict?: Verdict; isKeyword: boolean; isAsked: boolean }

/** Per-session state. Module state starts over on reload, which at worst asks one extra time. */
type State = {
  isPaused: boolean
  lastModel?: string
  lastEffort?: string
  isSessionUltracode: boolean
  kept: Map<string, number>
  lastLine: string
  pending?: Pending
  /** What the person switched to this turn; applied to every step of the turn. */
  override?: Advice['target']
  /** The switch to make last, once the turn is over. */
  toRun?: Advice
  /** The tier asked about last in each direction; one ask per direction unless the task changes a lot. */
  asked: Map<'up' | 'down', number>
  /** List-price dollars this session has spent, priced from each reply's own token counts. */
  spentUsd: number
  /** The last reading of each limit window, to learn how much of it a dollar of usage takes. */
  samples: Map<string, { spent: number; pct: number; resetsAt?: string }>
  /** The plan, when the session says. */
  plan?: Plan
}

/** Model ids as the desktop app's model picker lists them. */
const APP_MODEL: Record<Advice['target']['family'], string> = {
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
  fable: 'claude-fable-5-2',
}

/**
 * Sets the model and effort in the desktop app's own picker, which `/model` does not reach.
 * The app asks the person to allow it. Returns false outside the desktop app (no such tool).
 */
async function switchInApp($: EngineInterface, t: Advice['target']): Promise<boolean> {
  const m = await $.tool.call({ tool: 'mcp__ccd_session_mgmt__set_session_model', session_id: 'self', model: APP_MODEL[t.family] })
  // Refused (the person said no, or a rule): leave the setup as it is.
  if ('deny' in m) return true
  // No such tool means this is not the desktop app.
  if (m.isError) return !/no such tool|not found|unknown tool|not available/i.test(m.text ?? '')
  await $.tool.call({ tool: 'mcp__ccd_session_mgmt__set_session_effort', session_id: 'self', effort: t.effort })
  return true
}

/** Desktop app: its picker. Terminal: /model and /effort, once the session is idle. */
async function makeItLast($: EngineInterface, a: Advice): Promise<void> {
  const ultracode = a.commands.filter(c => c.startsWith('/effort ultracode'))
  let isApp = false
  try {
    isApp = await switchInApp($, a.target)
  } catch {
    isApp = false
  }
  await runAll($, isApp ? ultracode : a.commands)
}

/** Runs the switch commands in order, after the turn; never awaited by a hook. */
async function runAll($: EngineInterface, commands: readonly string[]): Promise<void> {
  for (const c of commands) await run($, c)
}

async function isUltracode($: EngineInterface, st: State, isKeyword: boolean): Promise<boolean> {
  if (isKeyword || st.isSessionUltracode) return true
  return (await $.settings.read({ key: 'ultracode' })) === true
}

/** Runs /model, /effort and the like as if typed, so the switch lasts past this turn. */
async function run($: EngineInterface, line: string): Promise<void> {
  const [name = '', ...rest] = line.replace(/^\//, '').split(' ')
  try {
    await $.command.run({ command: name, args: rest.join(' ') })
  } catch {
    // The step rewrite still switches this turn.
  }
}

/** A model switch in a chat shorter than this isn't worth a warning. */
const MIN_WARN_TOKENS = 30_000
/** A tier gap this big counts as a new kind of task, so the same direction may be asked again. */
const NEW_TASK_GAP = 2
/** How the person wants model-coach to behave; chosen in the first-run setup, changed with /coach setup. */
type Settings = {
  /** every: whenever it doesn't fit; once: once per direction per chat; never: status line only. */
  often: 'every' | 'once' | 'never'
  /** What it may suggest changing: the model, the effort, or either. */
  scope: 'both' | 'model' | 'effort'
  /** Warn with the usage cost when you switch models yourself in a long chat. */
  warnSwitch: boolean
  /** both: up and down; save: only to save usage; more: only when the task needs more. */
  direction: 'both' | 'save' | 'more'
  /** What the question box includes. */
  showWhy: boolean
  showPrice: boolean
  showUsage: boolean
  /** Full box the first time a kind of switch comes up, then the short line. */
  fullOnce: boolean
  /** ask: Switch / Keep box; auto: switch on its own and say so. */
  mode: 'ask' | 'auto'
}

const DEFAULTS: Settings = { often: 'once', scope: 'both', warnSwitch: true, direction: 'both', showWhy: true, showPrice: true, showUsage: true, fullOnce: true, mode: 'ask' }
const SEEN_KEY = 'seenSwitches'
const SETTINGS_KEY = 'settings2' // settings2: a fresh start after 0.8.0 added questions

async function readSettings($: EngineInterface): Promise<Settings | undefined> {
  const raw = await $.store.get(SETTINGS_KEY)
  if (typeof raw !== 'object' || raw === null) return undefined
  const r = raw as Omit<Partial<Settings>, 'often'> & { often?: string }
  // 0.7.0 had "only model changes" as a how-often choice; it is now its own question.
  if (r.often === 'model') return { ...DEFAULTS, ...r, often: 'once', scope: 'model' }
  return { ...DEFAULTS, ...(r as Partial<Settings>) }
}

/** One setup question; a typed answer or a dismissed box keeps the default. */
async function pick<T extends string>($: EngineInterface, question: string, header: string, options: readonly (readonly [T, string])[], fallback: T): Promise<T> {
  try {
    const answer = await $.ui.ask(question, { header, options: options.map(o => o[1]) })
    return options.find(o => o[1] === answer)?.[0] ?? fallback
  } catch {
    return fallback
  }
}

/** The setup: four questions, saved for every session. Returns the settings chosen. */
async function setup($: EngineInterface, st: State, isFirst: boolean): Promise<Settings> {
  const plan = st.plan ? ` You're on ${PLAN_NAME[st.plan]}.` : ''
  const intro = isFirst
    ? 'ONE-TIME SETUP: 6 questions, asked only once. Change them later with /coach setup.\n\nmodel-coach checks each prompt before Claude starts and suggests a different model or effort when yours is a poor fit.' +
      plan +
      '\n\nOne thing to know: switching models in the middle of a chat makes the new model re-read the whole chat once, and that uses plan usage. In a long chat that can cost more than switching saves, so model-coach stays quiet about going cheaper when that is the case.' +
      '\n\n'
    : ''
  const direction = await pick($, `${intro}Setup 1 of 6 · What should it look for?\n\n• Cheaper: the task is simple, so a smaller model does it for less of your usage.\n• Stronger: the task is hard, so a bigger model or more thinking gives a better result.`, '1/6 Look for', [
    ['both', 'Both (Recommended)'],
    ['save', 'Only cheaper: save usage'],
    ['more', 'Only stronger: better results'],
  ] as const, DEFAULTS.direction)
  const scope = await pick($, 'Setup 2 of 6 · What may it suggest changing?\n\n• The model: for example Sonnet to Opus.\n• The effort: how hard the model thinks, for example Medium to High. Same price per token, more or less thinking.', '2/6 Change', [
    ['both', 'Model and effort (Recommended)'],
    ['model', 'Model only'],
    ['effort', 'Effort only'],
  ] as const, DEFAULTS.scope)
  const mode = await pick($, 'Setup 3 of 6 · When it finds a better fit, what should it do?\n\n• Ask first: a Switch / Keep box appears before Claude starts. You decide every time.\n• Switch for me: it switches by itself and shows a small pop-up saying what it did. No interruption, but no chance to say no.', '3/6 Switch', [
    ['ask', 'Ask me first (Recommended)'],
    ['auto', 'Switch for me and tell me'],
  ] as const, DEFAULTS.mode)
  const often = await pick($, 'Setup 4 of 6 · How often can it speak up?\n\nA chat is one conversation. If you pick Keep, it stays quiet about that suggestion for 30 minutes whatever you choose here.\n\n• Once per kind: at most one "cheaper" and one "stronger" suggestion per chat, unless the task changes a lot.\n• Every prompt: any prompt that does not fit.\n• Never: no questions, just a status line.', '4/6 Often', [
    ['once', 'Once per kind, per chat (Recommended)'],
    ['every', 'Every prompt that does not fit'],
    ['never', 'Never: status line only'],
  ] as const, DEFAULTS.often)
  const show = await pick($, 'Setup 5 of 6 · How much should the box say?\n\nThe usage cost is how much of your limit re-reading the chat would use if you switched.', '5/6 Detail', [
    ['once', 'Full the first time, then short (Recommended)'],
    ['all', 'Always full: reason, price and usage cost'],
    ['usage', 'Always short: suggestion and usage cost'],
    ['short', 'Minimal: just the suggestion'],
  ] as const, 'once')
  const warn = await pick($, 'Setup 6 of 6 · Warn you when you switch models yourself?\n\nIf you change the model in a long chat, the new model has to re-read the whole chat first. This shows how much of your limit that takes, before Claude starts, and lets you switch back.', '6/6 Alert', [
    ['yes', 'Yes, warn me (Recommended)'],
    ['no', 'No, just do it'],
  ] as const, 'yes')
  const settings: Settings = {
    often,
    scope,
    warnSwitch: warn === 'yes',
    direction,
    showWhy: show === 'all' || show === 'once',
    showPrice: show === 'all' || show === 'once',
    fullOnce: show === 'once',
    showUsage: show !== 'short',
    mode,
  }
  await $.store.set(SETTINGS_KEY, settings)
  return settings
}

function settingsLine(x: Settings): string {
  const often = { every: "every prompt that doesn't fit", once: 'once per kind per chat', never: 'never (status line only)' }[x.often]
  const scope = { both: 'model and effort', model: 'model only', effort: 'effort only' }[x.scope]
  const dir = { both: 'save and step up', save: 'save usage only', more: 'step up only' }[x.direction]
  const show = [x.showWhy && (x.fullOnce ? 'full first time, then short' : 'why'), x.showPrice && 'price', x.showUsage && 'usage cost'].filter(Boolean).join(', ') || 'suggestion only'
  return `Settings: speaks up ${often}; ${dir}; changes ${scope}; shows ${show}; ${x.warnSwitch ? 'warns when you switch models' : 'no switch warning'}; ${x.mode === 'auto' ? 'switches on its own' : 'asks first'}. Change: /coach setup`
}

/** Per limit window, readings of how many points of it one list-price dollar took; the last ones kept. */
// v2: readings from 0.5.0 were learned against a wrong starting figure and are dropped.
const RATIO_PREFIX = 'pctPerUsd2:'
const RATIOS_KEPT = 20
/** Only learn once the meter has moved this many points, so its rounding doesn't swamp the reading. */
const MIN_SAMPLE_PCT = 0.3
/** The last limit readings, for a new session's first prompt, before any reply has reported them. */
const LAST_WINDOWS_KEY = 'lastWindows'
const NOTE_KEY = 'seenLabelNote'

type Usage = Awaited<ReturnType<EngineInterface['session']['usage']>>
type Window = { kind: string; percentUsed: number; resetsAt?: string }

function isWindow(x: unknown): x is Window {
  const w = x as Window
  return typeof w === 'object' && w !== null && typeof w.kind === 'string' && typeof w.percentUsed === 'number'
}

/**
 * The windows worth showing, in order: the session (5-hour) limit where the plan has one, then
 * the weekly limit. Ultra has the weekly one alone; Pro and Max have both.
 */
function shownWindows(ws: readonly Window[]): Window[] {
  return ['five_hour', 'seven_day'].flatMap(k => ws.filter(w => w.kind === k))
}

function windowName(kind: string): string {
  if (kind === 'five_hour') return 'session'
  if (kind === 'seven_day') return 'weekly'
  return kind.replace(/_/g, ' ')
}

/** The limit windows as last reported, kept across sessions for a session's first prompt. */
async function readWindows($: EngineInterface, u: Usage | undefined): Promise<Window[]> {
  if (u && u.rateLimits.length) {
    const ws = u.rateLimits.map(r => ({ kind: r.kind, percentUsed: r.percentUsed, resetsAt: r.resetsAt }))
    await $.store.set(LAST_WINDOWS_KEY, ws)
    return ws
  }
  const raw = await $.store.get(LAST_WINDOWS_KEY)
  return Array.isArray(raw) ? raw.filter(isWindow) : []
}

/**
 * Points of a limit window per list-price dollar: learned from this person's own replies once
 * there are a few readings, else the plan's starting figure. Other sessions moving the same meter
 * push readings up, so a low reading is the truer one: this takes the lower quarter.
 */
async function pctPerUsd($: EngineInterface, st: State, kind: string): Promise<{ rate: number; isLearned: boolean } | undefined> {
  const raw = await $.store.get(RATIO_PREFIX + kind)
  const ratios = Array.isArray(raw) ? raw.filter((x): x is number => typeof x === 'number' && x > 0) : []
  if (ratios.length >= 3) {
    const sorted = [...ratios].sort((x, y) => x - y)
    const rate = sorted[Math.floor((sorted.length - 1) / 4)]
    if (rate !== undefined) return { rate: clampToSeed(rate, seedPctPerUsd(st.plan, kind)), isLearned: true }
  }
  const seed = seedPctPerUsd(st.plan, kind)
  return seed === undefined ? undefined : { rate: seed, isLearned: false }
}

/** After each turn: line up what this session spent with how far each limit meter moved. */
async function learn($: EngineInterface, st: State): Promise<void> {
  const u = await $.session.usage()
  await readWindows($, u)
  for (const r of u.rateLimits) {
    const prev = st.samples.get(r.kind)
    const now = { spent: st.spentUsd, pct: r.percentUsed, resetsAt: r.resetsAt }
    if (!prev || prev.resetsAt !== r.resetsAt) {
      st.samples.set(r.kind, now)
      continue
    }
    const dPct = r.percentUsed - prev.pct
    // The meter hasn't moved enough yet: keep adding up from the older reading.
    if (dPct < MIN_SAMPLE_PCT) continue
    st.samples.set(r.kind, now)
    const dUsd = now.spent - prev.spent
    if (dUsd <= 0.01) continue // the meter moved from other sessions' work alone
    const raw = await $.store.get(RATIO_PREFIX + r.kind)
    const ratios = Array.isArray(raw) ? raw.filter((x): x is number => typeof x === 'number') : []
    await $.store.set(RATIO_PREFIX + r.kind, [...ratios, dPct / dUsd].slice(-RATIOS_KEPT))
  }
}

function pctText(pct: number): string {
  if (pct < 0.01) return 'under 0.01%'
  if (pct < 1) return `about ${pct.toFixed(2)}%`
  if (pct < 10) return `about ${Math.round(pct * 2) / 2}%`
  return `about ${Math.round(pct)}%`
}

/**
 * What re-reading the chat takes of each limit: "about 1% of your session limit (you're at 40%)
 * and under 1% of your weekly limit (you're at 9%)". Dollars on an API key; tokens where no
 * figure is known yet.
 */
async function rereadText($: EngineInterface, st: State, u: Usage | undefined, usd: number, tokens: number): Promise<string> {
  const k = `${Math.max(1, Math.round(tokens / 1000))}k tokens`
  const ws = shownWindows(await readWindows($, u))
  if (!ws.length) {
    if (st.plan === undefined) return `about $${usd < 0.01 ? '0.01' : usd.toFixed(2)} at API prices (${k})`
    return k
  }
  const parts: string[] = []
  for (const w of ws) {
    const r = await pctPerUsd($, st, w.kind)
    if (r) parts.push(`${pctText(usd * r.rate)} of your ${windowName(w.kind)} limit (you're at ${Math.round(w.percentUsed)}%)`)
  }
  if (!parts.length) return `${k} (model-coach is still learning your plan's usage)`
  return parts.join(' and ')
}

/** For /coach: each limit, what a dollar of usage takes of it, and where that figure comes from. */
async function rateLine($: EngineInterface, st: State): Promise<string> {
  const ws = shownWindows(await readWindows($, undefined))
  if (!ws.length) return 'Usage: no plan limits reported yet.'
  const lines: string[] = []
  for (const w of ws) {
    const r = await pctPerUsd($, st, w.kind)
    const head = `${windowName(w.kind)} limit: ${Math.round(w.percentUsed)}% used`
    if (!r) lines.push(`${head}; still learning what a reply takes of it.`)
    else lines.push(`${head}; $1 of usage at API prices ≈ ${r.rate.toFixed(2)}% (${r.isLearned ? 'learned from your replies' : 'starting figure for your plan'}).`)
  }
  return `Usage:\n  ${lines.join('\n  ')}`
}

/**
 * Asks before Claude starts: switch to the setup that fits, or keep going.
 * Says nothing when the current setup already fits.
 */
async function decide($: EngineInterface, st: State, model: string, effort: string | undefined, p: Pending): Promise<void> {
  if (!p.verdict) return
  const cfg = (await readSettings($)) ?? (await setup($, st, true))
  const a = compare({ model, effort, isUltracode: await isUltracode($, st, p.isKeyword) }, p.verdict)
  const v = p.verdict.rung
  $.ui.status(a ? `coach: ${v.family} ${v.effort} fits better` : `coach: ${v.family} ${v.effort} ✓`)
  if (!a) return
  st.lastLine = `${a.line} Switch: ${a.commands.map(c => `\`${c}\``).join(' then ')}.`

  const now = await $.clock.now()
  const keptAt = st.kept.get(a.key)
  if (keptAt !== undefined && now - keptAt < KEEP_QUIET_MS) return

  // A model switch makes the new model read the whole chat once. Weigh that before asking.
  const have = family(model)
  const isModelChange = have !== undefined && have !== a.target.family
  let u: Usage | undefined
  try {
    u = await $.session.usage()
  } catch {
    u = undefined
  }
  const tokens = u?.context.tokens ?? 0
  const isDown = a.direction === 'down' || (a.direction === 'mixed' && a.cost.startsWith('1/'))
  if (isModelChange && have && isDown && !isCheaperWorthIt(have, a.target.family, tokens)) {
    $.ui.status(`coach: ${a.from} stays; this chat is long enough that switching costs more`)
    return
  }

  // The person's settings: which directions, how often.
  if (cfg.often === 'never') return
  if (cfg.direction === 'save' && !isDown) return
  if (cfg.direction === 'more' && isDown) return
  if (cfg.scope === 'model' && !isModelChange) return
  if (cfg.scope === 'effort' && isModelChange) return
  const dir = isDown ? 'down' : 'up'
  if (cfg.often === 'once') {
    // Once per direction per session, unless the task is a different size from last time.
    const askedTier = st.asked.get(dir)
    if (askedTier !== undefined && Math.abs(askedTier - v.tier) < NEW_TASK_GAP) return
  }
  st.asked.set(dir, v.tier)

  const seen = ((await $.store.get(SEEN_KEY)) as string[] | undefined) ?? []
  const isRepeat = cfg.fullOnce && seen.includes(a.key)
  if (!seen.includes(a.key)) await $.store.set(SEEN_KEY, [...seen, a.key])
  const line = cfg.showWhy && !isRepeat ? a.line : a.line.replace(/ \([^)]*\)/, '')
  const parts: string[] = []
  if (cfg.showPrice) parts.push(`${a.to} costs ${a.cost.replace(' the price per token', ' per token')}`)
  if (cfg.showUsage && isModelChange && tokens > 0) {
    parts.push(`re-reading this chat first takes ${await rereadText($, st, u, rereadUsd(a.target.family, tokens), tokens)}`)
  }
  const costLine = parts.length ? `${parts.join(', and ')}.` : ''

  if (cfg.mode === 'auto') {
    $.ui.toast(`model-coach switched this prompt to ${a.to}. ${line} ${costLine}`.trim())
    st.toRun = a
    if (a.commands.includes('/effort ultracode off')) st.isSessionUltracode = false
    st.override = a.target
    st.lastLine = `Switched to ${a.to} on its own.`
    return
  }
  const isNoteSeen = (await $.store.get(NOTE_KEY)) === true
  const note = isNoteSeen
    ? ''
    : '\n\nGOOD TO KNOW (this note only shows once): if you switch, Claude uses the new model right away. While it works, the model name at the bottom still shows the old one. It updates when the reply finishes.'

  const switchLabel = `Switch to ${a.to}`
  const keepLabel = `Keep ${a.from}`
  let answer: string
  try {
    answer = await $.ui.ask(`${line} ${costLine} Switch before Claude starts?${note}`.replace(/  +/g, ' '), {
      header: 'Model coach',
      options: [switchLabel, keepLabel],
    })
  } catch {
    // No one to ask (dismissed, or a run with no screen): leave a note and carry on.
    $.ui.toast(`model-coach: ${st.lastLine}`)
    return
  }
  if (!isNoteSeen) await $.store.set(NOTE_KEY, true)
  // Anything but the switch button (Keep, or a typed message instead of a click) keeps the setup.
  if (answer !== switchLabel) {
    st.kept.set(a.key, now)
    return
  }
  // Running /model here would wait for this turn to end while the turn waits for this hook,
  // so this turn switches by rewriting its requests, and the commands run once it is over.
  st.toRun = a
  if (a.commands.includes('/effort ultracode off')) st.isSessionUltracode = false
  st.override = a.target
  st.lastLine = `Switched to ${a.to}.`
}

/**
 * You switched models yourself and the chat is long: say what the re-read costs before Claude starts.
 * Returns true when it asked, so the prompt gets no second box.
 */
async function warnOnSwitch($: EngineInterface, st: State, prevModel: string, prevEffort: string | undefined, model: string): Promise<boolean> {
  const cfg = (await readSettings($)) ?? DEFAULTS
  const was = family(prevModel)
  const now = family(model)
  if (!cfg.warnSwitch || !was || !now || was === now) return false
  let u: Usage | undefined
  try {
    u = await $.session.usage()
  } catch {
    u = undefined
  }
  const tokens = u?.context.tokens ?? 0
  if (tokens < MIN_WARN_TOKENS) return false
  const name = (f: string) => f.charAt(0).toUpperCase() + f.slice(1)
  const cost = await rereadText($, st, u, rereadUsd(now, tokens), tokens)
  const stay = `Continue on ${name(now)}`
  const back = `Switch back to ${name(was)}`
  let answer: string
  try {
    answer = await $.ui.ask(`You switched from ${name(was)} to ${name(now)} in a long chat. ${name(now)} has to re-read the whole chat first, which takes ${cost}. Continue?`, {
      header: 'Model switch',
      options: [stay, back],
    })
  } catch {
    return false
  }
  if (answer !== back) return true
  const effort: Advice['target']['effort'] = ['low', 'medium', 'high', 'xhigh', 'max'].includes(prevEffort ?? '')
    ? (prevEffort as Advice['target']['effort'])
    : 'medium'
  const target = { family: was, effort }
  st.override = target
  st.toRun = {
    direction: 'mixed',
    line: '',
    commands: [`/model ${was}`, `/effort ${effort}`],
    key: 'switch-back',
    target,
    to: `${name(was)} ${effort}`,
    from: name(now),
    cost: '',
  }
  st.lastLine = `Switched back to ${name(was)}.`
  return true
}

export const register: Register = on => {
  const st: State = {
    isPaused: false,
    isSessionUltracode: false,
    kept: new Map(),
    asked: new Map(),
    lastLine: 'No prompt checked yet.',
    spentUsd: 0,
    samples: new Map(),
  }

  on('session.start', async ($, e, next) => {
    try {
      st.plan = detectPlan(await $.env.get('CLAUDE_CODE_SUBSCRIPTION_TYPE'), await $.env.get('CLAUDE_CODE_RATE_LIMIT_TIER'))
    } catch {
      st.plan = undefined
    }
    await $.command.register({
      name: 'coach',
      description: 'Model coach: settings and last suggestion; `/coach setup` to change how it works, `/coach on|off` for this session',
    })
    return next(e)
  })

  on('command.run', { command: 'coach' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'off') st.isPaused = true
    if (arg === 'on') st.isPaused = false
    if (arg === 'setup') {
      const x = await setup($, st, false)
      return { text: `model-coach saved.\n${settingsLine(x)}` }
    }
    const model = st.lastModel ?? (await $.session.model())
    const uc = await isUltracode($, st, false)
    return {
      text:
        `model-coach is ${st.isPaused ? 'off' : 'on'} for this session.\n` +
        `Now: ${model}, effort ${st.lastEffort ?? 'medium (default)'}${uc ? ', Ultracode on' : ''}.\n` +
        `Last: ${st.lastLine}\n` +
        `${settingsLine((await readSettings($)) ?? DEFAULTS)}\n` +
        `${st.plan ? `Plan: ${PLAN_NAME[st.plan]}. ` : ''}${await rateLine($, st)}\n` +
        `Ladder: Haiku medium (quick ops), Sonnet medium (light tasks), Opus medium (standard builds), ` +
        `Opus high (tricky work), Fable high (hardest problems).`,
    }
  })

  // Read the prompt as it is sent; the question itself waits for Claude's first request below,
  // the first point where the real model and effort are known.
  on('prompt.submit', async ($, e, next) => {
    if (st.isPaused || e.command || e.isMeta || !PERSON.has(e.origin.kind)) return next(e)
    try {
      const text = stripReminders(e.text)
      st.pending = { verdict: classify(text), isKeyword: asksUltracode(text), isAsked: false }
      if (!st.pending.verdict) $.ui.status(undefined)
    } catch {
      // never get in the way of a prompt
    }
    return next(e)
  })

  // Backup for prompts that skip prompt.submit, such as the message that opens a new desktop-app session.
  on('turn.start', async ($, e, next) => {
    if (st.isPaused || e.agentId || st.pending || !e.text.trim()) return next(e)
    try {
      const text = stripReminders(e.text)
      st.pending = { verdict: classify(text), isKeyword: asksUltracode(text), isAsked: false }
    } catch {
      // never get in the way of a turn
    }
    return next(e)
  })

  // Claude's first request of the turn: nothing has been spent yet. Ask here, then send the
  // request on the setup the person picked.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId) {
      // A subagent's replies count toward the plan's limits too.
      for await (const c of next(e)) {
        if (c.kind === 'stop' && c.usage) st.spentUsd += requestUsd(c.usage)
        yield c
      }
      return
    }
    const prevModel = st.lastModel
    const prevEffort = st.lastEffort
    if (typeof e.effort === 'string') st.lastEffort = e.effort
    st.lastModel = e.model
    let isWarned = false
    if (e.index === 0 && prevModel && !st.override && !st.isPaused) {
      try {
        isWarned = await warnOnSwitch($, st, prevModel, prevEffort, e.model)
      } catch {
        // never get in the way of a turn
      }
    }
    const p = st.pending
    if (e.index === 0 && p && !p.isAsked && !st.isPaused && !isWarned) {
      p.isAsked = true
      try {
        await decide($, st, e.model, typeof e.effort === 'string' ? e.effort : undefined, p)
      } catch {
        // never get in the way of a turn
      }
    }
    const o = st.override
    if (o) {
      st.lastModel = o.family
      st.lastEffort = o.effort
    }
    for await (const c of next(o ? { ...e, model: o.family, effort: o.effort } : e)) {
      if (c.kind === 'stop' && c.usage) st.spentUsd += requestUsd(c.usage)
      yield c
    }
  })

  // A workflow fans out many agents. If the task didn't need that, say so the moment it starts.
  on('tool.call', async ($, e, next) => {
    if (e.tool !== 'Workflow' || st.isPaused) return next(e)
    try {
      if (st.pending && !st.pending.isKeyword) st.isSessionUltracode = true
      const v = st.pending?.verdict
      if (v && !v.why.includes('big build')) {
        $.ui.toast('model-coach: a workflow (many agents) just started for a task one agent can handle. Esc stops it; `/effort ultracode off` turns Ultracode off.')
      }
    } catch {
      // ignore
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    st.pending = undefined
    st.override = undefined
    const a = st.toRun
    st.toRun = undefined
    const result = await next(e)
    if (!e.agentId) void learn($, st).catch(() => undefined)
    if (a) {
      // Not awaited: the app's prompt and the commands wait for the person and the idle session.
      void makeItLast($, a).catch(() => undefined)
    }
    return result
  })
}
