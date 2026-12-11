/**
 * M4 — State machine scale (v0.4 §8).
 *
 * Five functional phases (encode / retrieve / reconsolidate / offline / forget)
 * plus two idle modes (wander / prospect), driven by a modulator vector
 * M = (DA, ACh, NE, 5-HT) and by the hippocampal–cortical dialogue.
 *
 * The rule that keeps this from becoming decorative: **every phase must change a
 * real parameter** — learning rate, recall gain, replay budget or forget rate.
 * If a phase changes nothing, it is a label, not a mechanism.
 *
 * @module @local/neuro-mem/brain/state_machine
 */

import { clamp, round } from './util.js'

/** The five functional phases plus the two idle modes. */
export const PHASES = ['encode', 'retrieve', 'reconsolidate', 'offline', 'forget', 'wander', 'prospect']

/** Canonical modulator vector keys. */
export const MODULATORS = ['da', 'ach', 'ne', 'serotonin', 'cortisol', 'amygdala']

/**
 * Per-phase parameters. This table is the whole point of M4: it is what the rest
 * of the system reads instead of hard-coded magic numbers.
 */
export const PHASE_PARAMS = {
  encode: {
    learnRate: 0.055,
    recallGain: 0.9,
    replayBudget: 0,
    forgetRate: 0,
    separation: 0.03,
    gamma: 'fast',
    dialogue: 'hippocampus-leads',
  },
  retrieve: {
    learnRate: 0.012,
    recallGain: 1.35,
    replayBudget: 1,
    forgetRate: 0,
    separation: 0.06,
    gamma: 'slow',
    dialogue: 'cortex-queries',
  },
  reconsolidate: {
    learnRate: 0.075,
    recallGain: 1.1,
    replayBudget: 2,
    forgetRate: 0,
    separation: 0.02,
    gamma: 'fast',
    dialogue: 'both-locked',
  },
  offline: {
    learnRate: 0.03,
    recallGain: 0.4,
    replayBudget: 6,
    forgetRate: 0.002,
    separation: 0.05,
    gamma: 'slow',
    dialogue: 'hippocampus-to-cortex',
  },
  forget: {
    learnRate: 0.004,
    recallGain: 0.5,
    replayBudget: 0,
    forgetRate: 0.03,
    separation: 0.08,
    gamma: 'slow',
    dialogue: 'cortex-prunes',
  },
  wander: {
    learnRate: 0.02,
    recallGain: 0.8,
    replayBudget: 1,
    forgetRate: 0.001,
    separation: 0.05,
    gamma: 'slow',
    dialogue: 'spontaneous',
  },
  prospect: {
    learnRate: 0.04,
    recallGain: 1.0,
    replayBudget: 2,
    forgetRate: 0.0005,
    separation: 0.04,
    gamma: 'fast',
    dialogue: 'preplay',
  },
}

/** Default modulator posture, matching the historical engine. */
export const DEFAULT_MODULATORS = {
  da: 0.5,
  ach: 0.6,
  ne: 0.3,
  serotonin: 0.6,
  cortisol: 0.2,
  amygdala: 0.3,
}

/**
 * Modulator posture per phase. Deeper than the old table: 5-HT and cortisol are
 * now part of the decision, because they gate consolidation and pruning.
 */
export const PHASE_MODULATORS = {
  encode: { da: 0.55, ach: 0.85, ne: 0.4, serotonin: 0.7, cortisol: 0.2, amygdala: 0.3 },
  retrieve: { da: 0.5, ach: 0.6, ne: 0.55, serotonin: 0.7, cortisol: 0.25, amygdala: 0.32 },
  reconsolidate: { da: 0.65, ach: 0.5, ne: 0.7, serotonin: 0.6, cortisol: 0.35, amygdala: 0.45 },
  offline: { da: 0.4, ach: 0.3, ne: 0.2, serotonin: 0.8, cortisol: 0.15, amygdala: 0.2 },
  forget: { da: 0.3, ach: 0.35, ne: 0.3, serotonin: 0.55, cortisol: 0.5, amygdala: 0.35 },
  wander: { da: 0.45, ach: 0.45, ne: 0.25, serotonin: 0.75, cortisol: 0.2, amygdala: 0.28 },
  prospect: { da: 0.7, ach: 0.55, ne: 0.45, serotonin: 0.65, cortisol: 0.3, amygdala: 0.4 },
}

/**
 * How long each phase wants to last, in milliseconds.
 *
 * A single 24s dwell for all seven phases is the reason the phase log read as a
 * random walk: offline needs minutes to replay anything meaningful, while
 * encode should hand over as soon as the input stops arriving. These numbers are
 * the v0.4 target durations, not measured ones.
 */
export const PHASE_DWELL = {
  encode: 60000,
  retrieve: 30000,
  reconsolidate: 45000,
  offline: 180000,
  forget: 60000,
  wander: 120000,
  prospect: 90000,
}

/** Phase transition table: which phase naturally follows which. */
export const TRANSITIONS = {
  encode: ['retrieve', 'consolidate', 'reconsolidate'],
  retrieve: ['reconsolidate', 'wander', 'encode'],
  reconsolidate: ['encode', 'offline', 'retrieve'],
  offline: ['wander', 'prospect', 'encode'],
  forget: ['wander', 'encode', 'offline'],
  wander: ['prospect', 'encode', 'offline'],
  prospect: ['encode', 'wander', 'offline'],
}

/** A phase is "idle" when no user input is driving it. */
export const IDLE_PHASES = ['wander', 'prospect', 'offline']

/** Parameters for a phase, with a safe fallback. */
export function paramsFor(phase) {
  return PHASE_PARAMS[phase] ?? PHASE_PARAMS.wander
}

/** Modulator posture for a phase. */
export function modulatorsFor(phase) {
  return { ...DEFAULT_MODULATORS, ...(PHASE_MODULATORS[phase] ?? {}) }
}

/**
 * The state machine. Holds the current phase, how long it has been there, and
 * the live modulator vector, and decides when to move on.
 */
export class StateMachine {
  constructor(options = {}) {
    this.phase = PHASES.includes(options.phase) ? options.phase : 'encode'
    this.since = Date.now()
    this.modulators = { ...DEFAULT_MODULATORS, ...(options.modulators ?? {}) }
    this.history = []
    // Fallback dwell for phases missing from PHASE_DWELL; per-phase values win.
    this.dwellMs = Number(options.dwellMs ?? 24000)
    this.lastForcedAt = 0
    this.dialogue = []
  }

  /** Current parameters — what every other scale should read instead of constants. */
  get params() {
    return paramsFor(this.phase)
  }

  /** How long this phase has been running. */
  get elapsed() {
    return Date.now() - this.since
  }

  /**
   * Move to a phase. Rejects unknown names and no-op moves, so callers cannot
   * spam the phase log by accident.
   */
  setPhase(next, reason = 'manual') {
    if (!PHASES.includes(next) || next === this.phase) return this.phase
    this.history.push({ from: this.phase, to: next, at: new Date().toISOString(), reason })
    if (this.history.length > 200) this.history = this.history.slice(-200)
    this.phase = next
    this.since = Date.now()
    this.modulators = modulatorsFor(next)
    this.dialogue.push({ at: new Date().toISOString(), phase: next, mode: paramsFor(next).dialogue })
    if (this.dialogue.length > 60) this.dialogue = this.dialogue.slice(-60)
    return this.phase
  }

  /**
   * Automatic drift. Only fires when the phase has been held long enough, and it
   * only picks from the declared successors — so the machine can never jump into
   * a state that makes no sense from where it is.
   */
  maybeAdvance(options = {}) {
    // Drift is what happens when nothing is driving the brain. If a caller says
    // the session is busy, holding the current phase is the honest answer: the
    // phase is supposed to follow the work, not a wall clock.
    if (options.idle === false) return null
    const dwell = Number(options.dwellMs ?? PHASE_DWELL[this.phase] ?? this.dwellMs)
    if (this.elapsed < dwell) return null
    const successors = TRANSITIONS[this.phase] ?? PHASES
    let usable = successors.filter((p) => PHASES.includes(p))
    if (usable.length === 0) return null
    // When nobody is driving the brain, drift should move *towards* rest, not
    // take a uniform random walk. The old uniform choice could circle between
    // encode and retrieve forever while the user was asleep — the phase log
    // showed exactly that for eighteen days. Bias only picks among declared
    // successors, so the transition table still governs what is reachable.
    if (options.idle === true) {
      const resting = usable.filter((p) => IDLE_PHASES.includes(p))
      if (resting.length > 0) usable = resting
    }
    const next = usable[Math.floor(Math.random() * usable.length)]
    return this.setPhase(next, options.idle === true ? 'auto-drift-idle' : 'auto-drift')
  }

  /**
   * Event-driven transition: something real happened, so the phase should change
   * now instead of waiting out the dwell. Debounced so a burst of events cannot
   * thrash the machine between phases within the same second.
   */
  force(next, reason = 'event') {
    const now = Date.now()
    if (now - this.lastForcedAt < 3000) return this.phase
    if (!PHASES.includes(next) || next === this.phase) return this.phase
    this.lastForcedAt = now
    return this.setPhase(next, reason)
  }

  /** Nudge a single modulator toward a target, with clamping. */
  nudge(key, target, alpha = 0.25) {
    if (!MODULATORS.includes(key)) return this.modulators
    const current = this.modulators[key] ?? 0.5
    this.modulators[key] = round(clamp(current + (target - current) * clamp(alpha)), 4)
    return this.modulators
  }

  /**
   * The hippocampal–cortical dialogue. In encoding the hippocampus leads; in
   * retrieval the cortex queries it; offline it transfers to cortex. This is the
   * decision the rest of the engine asks about instead of guessing.
   */
  dialogueMode() {
    return this.params.dialogue
  }

  /** Whether the brain should be replaying right now. */
  shouldReplay() {
    return this.params.replayBudget > 0
  }

  /** Whether pruning is allowed right now (only in forget / offline). */
  shouldPrune() {
    return this.params.forgetRate > 0
  }

  /** Full state for the status surface. */
  snapshot() {
    return {
      phase: this.phase,
      since: new Date(this.since).toISOString(),
      elapsedMs: this.elapsed,
      modulators: this.modulators,
      params: this.params,
      dialogue: this.dialogueMode(),
      history: this.history.slice(-8),
    }
  }
}
