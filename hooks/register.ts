import type { EngineInterface, Register } from 'claude-code'

import { asksUltracode, classify, compare, type Advice, type Verdict } from './coach'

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

  const switchLabel = `Switch to ${a.to}`
  const keepLabel = `Keep ${a.from}`
  let answer: string
  try {
    answer = await $.ui.ask(`${a.line} (${a.to}: ${a.cost}.) Switch before Claude starts?`, {
      header: 'Model coach',
      options: [switchLabel, keepLabel],
    })
  } catch {
    // No one to ask (dismissed, or a run with no screen): leave a note and carry on.
    $.ui.toast(`model-coach: ${st.lastLine}`)
    return
  }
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
  const st: State = { isPaused: false, isSessionUltracode: false, kept: new Map(), lastLine: 'No prompt checked yet.' }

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
    if (a) {
      // Not awaited: the app's prompt and the commands wait for the person and the idle session.
      void makeItLast($, a).catch(() => undefined)
    }
    return result
  })
}
