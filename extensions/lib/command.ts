/** `/session-monitor on|off` and `/pr-monitor on|off` share this argument grammar. */

export interface MonitorAction {
	action: "on" | "off"
}

export interface MonitorUsage {
	usage: string
}

/** One line, ready for `ctx.ui.notify`: what the command accepts and what each word does. */
export function monitorUsage(command: string): string {
	return `Uso: /${command} on|off — "on" activa el monitor y "off" lo desactiva.`
}

/**
 * Classifies the command argument. `on` and `off` (trimmed, any case) are actions; anything else,
 * including no argument, is the usage, so the command changes no state.
 */
export function parseMonitorArgument(command: string, raw: string | undefined): MonitorAction | MonitorUsage {
	const value = (raw ?? "").trim().toLowerCase()
	if (value === "on") return { action: "on" }
	if (value === "off") return { action: "off" }
	if (value.length === 0) return { usage: monitorUsage(command) }
	return { usage: `Argumento desconocido "${value}". ${monitorUsage(command)}` }
}
