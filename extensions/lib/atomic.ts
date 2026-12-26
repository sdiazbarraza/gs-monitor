import { closeSync, existsSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs"
import { dirname } from "node:path"

/** Crash-consistent write: temporary file, fsync and atomic rename, never writing the destination in place (S17). */
export function writeFileAtomicSync(target: string, content: string, mode = 0o600): void {
	const temp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
	let fd: number | undefined
	try {
		fd = openSync(temp, "wx", mode)
		const data = Buffer.from(content, "utf8")
		let offset = 0
		while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset)
		fsyncSync(fd)
		closeSync(fd)
		fd = undefined
		renameSync(temp, target)
		try {
			const dirFd = openSync(dirname(target), "r")
			try {
				fsyncSync(dirFd)
			} finally {
				closeSync(dirFd)
			}
		} catch {
			// Directory fsync is best-effort on platforms that do not support it.
		}
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd)
			} catch {
				// Ignore cleanup failures while surfacing the original error.
			}
		}
		try {
			if (existsSync(temp)) unlinkSync(temp)
		} catch {
			// Same as above: never hide the failure that aborted the write.
		}
		throw error
	}
}
