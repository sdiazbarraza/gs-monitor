/**
 * The one registry of the package: every monitor entry point registers a named start/stop pair, and every command —
 * the monitor's own and `/gs-monitor` — drives that same pair, so there is exactly one code path per monitor.
 *
 * The registry holds the pairs of the current process, in registration order, and `register` replaces the pair of a
 * name: a second activation of the same extension (a `/reload`, or a test) takes over that monitor instead of
 * stacking another one. Starting is idempotent because the pair delegates to `createMonitor`, whose `start` returns
 * early when the monitor is already running; stopping a monitor that never started is a no-op.
 *
 * `startAll` is the aggregator's entry: one monitor that cannot start — an unreadable store, a timer that refuses —
 * is reported on its own status line as `no disponible` with the cause, and the remaining monitors still start.
 *
 * Pi loads each extension file with its own module loader instance, so `registry.ts` is evaluated once per entry point
 * (and `gs-monitor.ts` cannot see the pairs registered by `session-monitor.ts` if the map is a module local). The
 * registry therefore lives on `globalThis` under one process-wide symbol key: every copy of this module, and every
 * `/reload`, drives the same pairs.
 */

import { degradedLine, errorCause, type MonitorContext } from "./monitor.ts"

export interface MonitorPair {
	/** The command name, which is also the status and widget key. */
	name: string
	start(ctx: MonitorContext): Promise<void>
	stop(): void
}

export interface MonitorStartOutcome {
	name: string
	ok: boolean
	/** Why the monitor could not start; present only when `ok` is false. */
	cause?: string
}

export interface MonitorRegistry {
	/** Register, or replace, the pair of one monitor. */
	register(pair: MonitorPair): void
	get(name: string): MonitorPair | undefined
	/** Every registered name, in registration order. */
	names(): string[]
	/** Start one registered monitor; an unknown name does nothing. */
	start(name: string, ctx: MonitorContext): Promise<void>
	/** Stop one registered monitor; an unknown or stopped one does nothing. */
	stop(name: string): void
	/** Start every registered monitor, one failure at a time. */
	startAll(ctx: MonitorContext): Promise<MonitorStartOutcome[]>
	/** Stop every registered monitor and answer their names. */
	stopAll(): string[]
}

export function createMonitorRegistry(): MonitorRegistry {
	const pairs = new Map<string, MonitorPair>()
	return {
		register(pair) {
			pairs.set(pair.name, pair)
		},
		get(name) {
			return pairs.get(name)
		},
		names() {
			return [...pairs.keys()]
		},
		async start(name, ctx) {
			const pair = pairs.get(name)
			// A monitor that is not loaded is not an error: nothing was registered for that name.
			if (pair === undefined) return
			await pair.start(ctx)
		},
		stop(name) {
			pairs.get(name)?.stop()
		},
		async startAll(ctx) {
			const outcomes: MonitorStartOutcome[] = []
			for (const pair of pairs.values()) {
				try {
					await pair.start(ctx)
					outcomes.push({ name: pair.name, ok: true })
				} catch (error) {
					const cause = errorCause(error)
					outcomes.push({ name: pair.name, ok: false, cause })
					// A monitor that cannot start still says so on its own line, and never stops the others.
					try {
						ctx.ui.setStatus(pair.name, degradedLine(pair.name, cause))
						ctx.ui.setWidget(pair.name, undefined)
					} catch {
						// A broken UI is not worth failing the activation over.
					}
				}
			}
			return outcomes
		},
		stopAll() {
			const names = [...pairs.keys()]
			for (const pair of pairs.values()) pair.stop()
			return names
		},
	}
}

const REGISTRY_KEY = Symbol.for("gs-monitor.monitor-registry/v1")

/** The registry every entry point of the package shares by default, across isolated module evaluations. */
export const monitorRegistry: MonitorRegistry = sharedMonitorRegistry()

function sharedMonitorRegistry(): MonitorRegistry {
	const host = globalThis as typeof globalThis & { [key: symbol]: MonitorRegistry | undefined }
	const existing = host[REGISTRY_KEY]
	if (existing !== undefined) return existing
	const created = createMonitorRegistry()
	host[REGISTRY_KEY] = created
	return created
}
