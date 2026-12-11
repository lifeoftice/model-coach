import type { EngineInterface, Register } from 'claude-code'

import { asksUltracode, classify, compare, family, isCheaperWorthIt, rereadUsd, type Advice, type Verdict } from './coach'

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
  /** The last usage reading, to learn how much of the 5-hour limit a dollar of usage takes. */
  sample?: { usd: number; pct: number; resetsAt?: string }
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

/** A tier gap this big counts as a new kind of task, so the same direction may be asked again. */
const NEW_TASK_GAP = 2
/** Readings of how many points of the 5-hour limit one dollar of usage took; the last ones kept. */
const RATIOS_KEY = 'pctPerUsd'
const RATIOS_KEPT = 20
/** Only learn from stretches with at least this much usage, so rounding doesn't swamp the reading. */
const MIN_SAMPLE_USD = 0.5
const NOTE_KEY = 'seenLabelNote'

type Usage = Awaited<ReturnType<EngineInterface['session']['usage']>>

function fiveHour(u: Usage) {
  return u.rateLimits.find(r => r.kind === 'five_hour')
}

/**
 * Points of the 5-hour limit per dollar of usage, learned from this person's own sessions.
 * Other sessions running at the same time push readings up, so a low reading is the truer one:
 * this takes the lower quarter.
 */
async function pctPerUsd($: EngineInterface): Promise<number | undefined> {
  const raw = await $.store.get(RATIOS_KEY)
  const ratios = Array.isArray(raw) ? raw.filter((x): x is number => typeof x === 'number' && x > 0) : []
  if (ratios.length < 2) return undefined
  const sorted = [...ratios].sort((x, y) => x - y)
  return sorted[Math.floor((sorted.length - 1) / 4)]
}

/** After each turn: compare usage with the last reading and keep what a dollar cost in limit points. */
async function learn($: EngineInterface, st: State): Promise<void> {
  const u = await $.session.usage()
  const w = fiveHour(u)
  const usd = u.cost?.usd
  if (!w || usd === undefined) return
  const prev = st.sample
  const now = { usd, pct: w.percentUsed, resetsAt: w.resetsAt }
  if (!prev || prev.resetsAt !== w.resetsAt) {
    st.sample = now
    return
  }
  const dUsd = usd - prev.usd
  const dPct = w.percentUsed - prev.pct
  // Too little usage since the last reading: keep adding up from it.
  if (dUsd < MIN_SAMPLE_USD) return
  st.sample = now
  if (dPct <= 0) return
  const raw = await $.store.get(RATIOS_KEY)
  const ratios = Array.isArray(raw) ? raw.filter((x): x is number => typeof x === 'number') : []
  await $.store.set(RATIOS_KEY, [...ratios, dPct / dUsd].slice(-RATIOS_KEPT))
}

/** "about 3% of your 5-hour limit", or dollars off a subscription, or tokens until it has learned. */
async function rereadText($: EngineInterface, u: Usage, usd: number, tokens: number): Promise<string> {
  const w = fiveHour(u)
  const k = `${Math.max(1, Math.round(tokens / 1000))}k tokens`
  if (!w) return `about $${usd < 0.01 ? '0.01' : usd.toFixed(2)} (${k})`
  const rate = await pctPerUsd($)
  if (rate === undefined) return `${k} (it learns your plan's usage as you go)`
  const pct = usd * rate
  const shown = pct < 0.5 ? 'under 1%' : pct < 10 ? `about ${Math.round(pct * 2) / 2}%` : `about ${Math.round(pct)}%`
  return `${shown} of your 5-hour limit (you're at ${Math.round(w.percentUsed)}%)`
}

/**
 * Asks before Claude starts: switch to the setup that fits, or keep going.
 * Says nothing when the current setup already fits.
 */
async function decide($: EngineInterface, st: State, model: string, effort: string | undefined, p: Pending): Promise<void> {
  if (!p.verdict) return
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

  // One ask per direction per session, unless the task is a different size from last time.
  const dir = isDown ? 'down' : 'up'
  const askedTier = st.asked.get(dir)
  if (askedTier !== undefined && Math.abs(askedTier - v.tier) < NEW_TASK_GAP) return
  st.asked.set(dir, v.tier)

  let costLine = `(${a.to}: ${a.cost}.)`
  if (isModelChange && u && tokens > 0) {
    const reread = await rereadText($, u, rereadUsd(a.target.family, tokens), tokens)
    costLine = `${a.to} costs ${a.cost.replace(' the price per token', ' per token')}, and re-reading this chat first takes ${reread}.`
  }
  const isNoteSeen = (await $.store.get(NOTE_KEY)) === true
  const note = isNoteSeen
    ? ''
    : '\n\nGood to know: if you switch, Claude answers on the new model right away. The model name at the bottom catches up when this reply finishes.'

  const switchLabel = `Switch to ${a.to}`
  const keepLabel = `Keep ${a.from}`
  let answer: string
  try {
    answer = await $.ui.ask(`${a.line} ${costLine} Switch before Claude starts?${note}`, {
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

export const register: Register = on => {
  const st: State = {
    isPaused: false,
    isSessionUltracode: false,
    kept: new Map(),
    asked: new Map(),
    lastLine: 'No prompt checked yet.',
  }

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'coach',
      description: 'Model coach: why it suggested what it did, or `/coach on|off` for this session',
    })
    return next(e)
  })

  on('command.run', { command: 'coach' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'off') st.isPaused = true
    if (arg === 'on') st.isPaused = false
    const model = st.lastModel ?? (await $.session.model())
    const uc = await isUltracode($, st, false)
    return {
      text:
        `model-coach is ${st.isPaused ? 'off' : 'on'} for this session.\n` +
        `Now: ${model}, effort ${st.lastEffort ?? 'medium (default)'}${uc ? ', Ultracode on' : ''}.\n` +
        `Last: ${st.lastLine}\n` +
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
    if (e.agentId) return yield* next(e)
    if (typeof e.effort === 'string') st.lastEffort = e.effort
    st.lastModel = e.model
    const p = st.pending
    if (e.index === 0 && p && !p.isAsked && !st.isPaused) {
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
      return yield* next({ ...e, model: o.family, effort: o.effort })
    }
    return yield* next(e)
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
