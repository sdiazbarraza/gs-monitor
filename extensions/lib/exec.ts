/** The command runner both monitors use: asynchronous, bounded, and never leaving a child alive. */

import { execFile } from "node:child_process"

/** Enough for a few hundred pull requests; `gh pr list` prints a small JSON document. */
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

export interface ExecError {
	/** `ENOENT` when the binary is missing; unset for a non-zero exit or a timeout. */
	code?: string
	message: string
	timedOut?: boolean
}

export interface ExecResult {
	/** Exit code, or `null` when the process could not start or was killed. */
	status: number | null
	stdout: string
	stderr: string
	error?: ExecError
}

export interface ExecOptions {
	cwd: string
	timeoutMs: number
}

export type Exec = (command: string, args: readonly string[], options: ExecOptions) => Promise<ExecResult>

/**
 * Runs one command with a timeout and returns its result instead of throwing, so every caller can
 * degrade to a one-line "no disponible" without a try/catch of its own.
 */
export const defaultExec: Exec = (command, args, options) =>
	new Promise<ExecResult>((resolve) => {
		execFile(
			command,
			[...args],
			{ cwd: options.cwd, timeout: options.timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true },
			(error, stdout, stderr) => {
				const output = typeof stdout === "string" ? stdout : ""
				const errors = typeof stderr === "string" ? stderr : ""
				if (error === null) {
					resolve({ status: 0, stdout: output, stderr: errors })
					return
				}
				const code = (error as NodeJS.ErrnoException).code
				resolve({
					status: typeof code === "number" ? code : null,
					stdout: output,
					stderr: errors,
					error: {
						code: typeof code === "string" ? code : undefined,
						message: error.message,
						timedOut: (error as { killed?: boolean }).killed === true,
					},
				})
			},
		)
	})
