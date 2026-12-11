/** The environment a monitor reads its configuration from. Injectable so tests never touch `process.env`. */
export type MonitorEnv = Record<string, string | undefined>

/**
 * A positive integer override from the environment, or `fallback` when the variable is absent, empty,
 * not a number, or not positive.
 */
export function readIntervalMs(env: MonitorEnv | undefined, name: string, fallback: number): number {
	const raw = env?.[name]?.trim()
	if (raw === undefined || raw.length === 0) return fallback
	const value = Number(raw)
	if (!Number.isFinite(value) || value <= 0) return fallback
	return Math.floor(value)
}
