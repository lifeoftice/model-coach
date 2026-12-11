import type { EngineInterface, Register } from 'claude-code'

import { asksUltracode, classify, compare, type Advice, type Setup, type Verdict } from './coach'

/** Don't repeat the same suggestion for this long after showing it. */
const COOLDOWN_MS = 5 * 60 * 1000

/** Prompts a person typed: the terminal, Remote Control (phone/web) and the desktop app (an SDK host). */
const PERSON: ReadonlySet<string> = new Set(['composer', 'bridge', 'sdk'])

/** Drops app-added <system-reminder> blocks so only what the person typed is classified. */
function stripReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
}

export const register: Register = on => {
  // Module state: starts over on reload, which at worst repeats one suggestion.
  let isPaused = false
  let lastEffort: string | undefined
  let isSessionUltracode = false
  let shown = new Map<string, number>()
  let lastLine = 'No prompt checked yet.'
  let pending: { verdict?: Verdict; isKeyword: boolean; isTold: boolean } | undefined

  async function setup($: EngineInterface, isKeyword: boolean): Promise<Setup> {
    const model = await $.session.model()
    if (lastEffort === undefined) {
      const fromSettings = await $.settings.read({ key: 'effortLevel' })
      if (typeof fromSettings === 'string') lastEffort = fromSettings
    }
    const ultracodeSetting = await $.settings.read({ key: 'ultracode' })
    return { model, effort: lastEffort, isUltracode: isKeyword || isSessionUltracode || ultracodeSetting === true }
  }

  /** Shows the suggestion unless it was just shown; returns it when shown. */
  async function tell($: EngineInterface, a: Advice): Promise<Advice | undefined> {
    const now = await $.clock.now()
    const at = shown.get(a.key)
    if (at !== undefined && now - at < COOLDOWN_MS) return undefined
    shown.set(a.key, now)
    const cmd = a.commands.map(c => `\`${c}\``).join(' then ')
    lastLine = `${a.line} Switch: ${cmd}.`
    $.ui.toast(`model-coach: ${lastLine}`)
    return a
  }

  async function check($: EngineInterface, v: Verdict, isKeyword: boolean): Promise<Advice | undefined> {
    const s = await setup($, isKeyword)
    const a = compare(s, v)
    $.ui.status(
      a ? `coach: ${v.rung.family} ${v.rung.effort} fits better` : `coach: ${v.rung.family} ${v.rung.effort} ✓`,
    )
    return a ? tell($, a) : undefined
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
    if (arg === 'off') isPaused = true
    if (arg === 'on') isPaused = false
    const s = await setup($, false)
    return {
      text:
        `model-coach is ${isPaused ? 'off' : 'on'} for this session.\n` +
        `Now: ${s.model}, effort ${s.effort ?? 'medium (default)'}${s.isUltracode ? ', Ultracode on' : ''}.\n` +
        `Last: ${lastLine}\n` +
        `Ladder: Haiku medium (quick ops), Sonnet medium (light tasks), Opus medium (standard builds), ` +
        `Opus high (tricky work), Fable high (hardest problems).`,
    }
  })

  // Before the prompt runs: place it on the ladder and compare with the current setup.
  on('prompt.submit', async ($, e, next) => {
    if (isPaused || e.command || e.isMeta || !PERSON.has(e.origin.kind)) return next(e)
    try {
      const text = stripReminders(e.text)
      const verdict = classify(text)
      const isKeyword = asksUltracode(text)
      pending = { verdict, isKeyword, isTold: false }
      if (!verdict) {
        $.ui.status(undefined)
        return next(e)
      }
      const a = await check($, verdict, isKeyword)
      if (!a) return next(e)
      pending.isTold = true
      // Also have Claude say it, so the suggestion shows on every surface (phone included).
      const note =
        `model-coach: ${lastLine} Start your reply with exactly one short line passing this suggestion on ` +
        `to the user, commands included, then answer the prompt normally. Do not change how you answer.`
      return next({ ...e, context: [...(e.context ?? []), note] })
    } catch {
      return next(e) // never get in the way of a prompt
    }
  })

  // Backup for prompts that skip prompt.submit, such as the message that opens a new
  // desktop-app session: check at the start of the turn instead (toast and status only).
  on('turn.start', async ($, e, next) => {
    if (isPaused || e.agentId || pending || !e.text.trim()) return next(e)
    try {
      const text = stripReminders(e.text)
      const verdict = classify(text)
      const isKeyword = asksUltracode(text)
      pending = { verdict, isKeyword, isTold: false }
      if (verdict) pending.isTold = (await check($, verdict, isKeyword)) !== undefined
    } catch {
      // never get in the way of a turn
    }
    return next(e)
  })

  // The first request of each main turn carries the real effort; keep it for the next check.
  on('turn.step', async function* ($, e, next) {
    if (!e.agentId && typeof e.effort === 'string') {
      const isNew = lastEffort !== e.effort
      lastEffort = e.effort
      // Effort was unknown or changed since the prompt was checked: check again, before any spend.
      if (isNew && e.index === 0 && pending?.verdict && !pending.isTold && !isPaused) {
        try {
          pending.isTold = (await check($, pending.verdict, pending.isKeyword)) !== undefined
        } catch {
          // ignore
        }
      }
    }
    return yield* next(e)
  })

  // A workflow fans out many agents. If the task didn't need that, say so the moment it starts.
  on('tool.call', async ($, e, next) => {
    if (e.tool !== 'Workflow' || isPaused) return next(e)
    try {
      if (pending && !pending.isKeyword) isSessionUltracode = true
      const v = pending?.verdict
      if (v && !v.why.includes('big build')) {
        $.ui.toast('model-coach: a workflow (many agents) just started for a task one agent can handle. Esc stops it; `/effort ultracode off` turns Ultracode off.')
      }
    } catch {
      // ignore
    }
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    pending = undefined
    return next(e)
  })
}
