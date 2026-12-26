/**
 * The periodic refresh both monitors share.
 *
 * A monitor is inert until `start(ctx)`; it then refreshes once immediately, renders the result, and
 * schedules the same refresh every `intervalMs` with a timer that is `unref()`d so the monitor never
 * keeps the process alive. `stop()` cancels the timer and clears the status and widget lines. Any
 * failure of the refresh becomes a single "no disponible" line: the monitor stays active and the
 * session is never broken. A monitor given `deliver` hands every result to the session as a message
 * instead of painting the status and widget lines, so nothing stays on screen.
 */

export interface MonitorUI {
	notify(message: string, level?: "info" | "warning" | "error"): void
	setStatus(key: string, text: string | undefined): void
	setWidget(key: string, lines: string[] | undefined): void
}

/** The part of `ExtensionCommandContext` a monitor reads. */
export interface MonitorContext {
	ui: MonitorUI
	cwd: string
	sessionManager?: {
		getSessionDir?(): string
		getCwd?(): string
		getSessionId?(): string
	}
}

export interface MonitorTimer {
	unref?(): void
}

export interface MonitorTimers {
	setInterval(callback: () => void, ms: number): MonitorTimer
	clearInterval(handle: MonitorTimer): void
}

export const nodeTimers: MonitorTimers = {
	setInterval(callback, ms) {
		return setInterval(callback, ms)
	},
	clearInterval(handle) {
		clearInterval(handle as ReturnType<typeof setInterval>)
	},
}

export interface MonitorOptions<Ctx extends MonitorContext> {
	/** Command name; also the status and widget key. */
	key: string
	intervalMs: number
	refresh(ctx: Ctx): Promise<string[]>
	timers?: MonitorTimers
	/**
	 * What an empty refresh paints. `degrade` (the default) is the historical behaviour: a read that produced
	 * nothing is reported as `no disponible: sin datos`. `clear` paints nothing at all, for a monitor whose only
	 * content is conditional (a pending-prompt mark or a degradation line) and that must not invent a line.
	 */
	emptyMode?: "degrade" | "clear"
	/**
	 * When given, every refresh hands its lines here instead of painting the status and widget lines: the monitor
	 * announces through the session's messages and leaves no line on screen.
	 */
	deliver?(ctx: Ctx, lines: string[]): void
}

export interface Monitor<Ctx extends MonitorContext> {
	start(ctx: Ctx): Promise<void>
	stop(): void
	/** Whether the monitor is running: started, and not stopped since. */
	isActive(): boolean
	/**
	 * Refresh and render again right away, for state that changed outside the timer (a blocking prompt that started
	 * or ended). A no-op while the monitor is stopped, so it can never add a line after `off`.
	 */
	renderNow(): Promise<void>
}

/** First non-empty line of a message: everything shown to the human stays on one line. */
export function firstLine(text: string): string {
	return (
		text
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? ""
	)
}

/** The cause of a thrown value as a single line. */
export function errorCause(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error)
	return firstLine(message) || "causa desconocida"
}

/** `pr-monitor · no disponible: <cause>`, the one line every failure degrades to. */
export function degradedLine(key: string, cause: string): string {
	return `${key} · no disponible: ${firstLine(cause) || "causa desconocida"}`
}

/**
 * The bracketed header a delivered monitor message starts with: `[session-<persona>]` for a session carrying a
 * persona, and `[session-<id corto>]` when it carries none. The body follows after one blank line, the same shape as
 * the runtime notices.
 */
export function sessionHeader(persona: string | undefined, sessionId: string): string {
	const named = persona === undefined ? "" : firstLine(persona)
	const name = named.length > 0 ? named : sessionId.slice(0, 8)
	return `[session-${name}]`
}

/** One monitor message: the session header, a blank line, and the body. */
export function sessionMessage(persona: string | undefined, sessionId: string, body: string): string {
	return `${sessionHeader(persona, sessionId)}\n\n${body}`
}

export function createMonitor<Ctx extends MonitorContext>(options: MonitorOptions<Ctx>): Monitor<Ctx> {
	const timers = options.timers ?? nodeTimers
	let current: Ctx | undefined
	let lastUI: MonitorUI | undefined
	let timer: MonitorTimer | undefined
	let generation = 0
	let refreshing = false

	function render(ctx: Ctx, lines: string[]): void {
		if (options.deliver !== undefined) {
			const announced = lines.length > 0 ? lines : [degradedLine(options.key, "sin datos")]
			try {
				options.deliver(ctx, announced)
			} catch {
				// Same reason as below: an announcement must never throw into the session.
			}
			return
		}
		if (lines.length === 0 && options.emptyMode === "clear") {
			try {
				ctx.ui.setStatus(options.key, undefined)
				ctx.ui.setWidget(options.key, undefined)
			} catch {
				// Same reason as below: clearing must not throw into the session.
			}
			return
		}
		const shown = lines.length > 0 ? lines : [degradedLine(options.key, "sin datos")]
		try {
			ctx.ui.setStatus(options.key, shown[0])
			ctx.ui.setWidget(options.key, shown.length > 1 ? shown.slice(1) : undefined)
		} catch {
			// A broken UI is not worth breaking the session over.
		}
	}

	async function refresh(ctx: Ctx): Promise<void> {
		if (refreshing) return
		refreshing = true
		const mine = generation
		let lines: string[]
		try {
			lines = await options.refresh(ctx)
		} catch (error) {
			lines = [degradedLine(options.key, errorCause(error))]
		} finally {
			refreshing = false
		}
		// `off` while the refresh was in flight: neither render nor schedule.
		if (mine !== generation || current !== ctx) return
		render(ctx, lines)
	}

	function schedule(ctx: Ctx): void {
		timer = timers.setInterval(() => {
			void refresh(ctx)
		}, options.intervalMs)
		timer.unref?.()
	}

	async function start(ctx: Ctx): Promise<void> {
		if (current !== undefined) return
		current = ctx
		lastUI = ctx.ui
		generation += 1
		const mine = generation
		await refresh(ctx)
		if (mine !== generation || current !== ctx) return
		schedule(ctx)
	}

	function stop(): void {
		generation += 1
		current = undefined
		refreshing = false
		if (timer !== undefined) {
			timers.clearInterval(timer)
			timer = undefined
		}
		const ui = lastUI
		lastUI = undefined
		if (ui === undefined || options.deliver !== undefined) return
		try {
			ui.setStatus(options.key, undefined)
			ui.setWidget(options.key, undefined)
		} catch {
			// Same reason as above: clearing status must not throw into the session.
		}
	}

	return {
		start,
		stop,
		isActive() {
			return current !== undefined
		},
		async renderNow() {
			const ctx = current
			if (ctx === undefined) return
			await refresh(ctx)
		},
	}
}
