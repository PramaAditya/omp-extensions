import { spawn } from "node:child_process";
import { constants, existsSync, readFileSync } from "node:fs";
import { access, mkdir, stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";

export type ProgressCallback = (message: string) => void;

export interface RunCommandOptions {
	cwd?: string;
	env?: Record<string, string | undefined>;
	signal?: AbortSignal;
	timeoutMs?: number;
	onStderrLine?: (line: string) => void;
}

export interface RunCommandResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

const EXTENSION_DIR = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")));

export function getExtensionDir(): string {
	return EXTENSION_DIR;
}

/**
 * Load key=value pairs from .env files (extension dir -> agent dir -> cwd)
 * without overriding already-set process.env variables.
 */
export function loadEnvConfig(cwd?: string): Record<string, string> {
	const merged: Record<string, string> = {};
	const candidates = [
		join(EXTENSION_DIR, ".env"),
		join(EXTENSION_DIR, "..", "..", ".env"),
		...(cwd ? [join(cwd, ".env")] : []),
	];

	for (const filePath of candidates) {
		if (!existsSync(filePath)) continue;
		try {
			const raw = readFileSync(filePath, "utf8");
			for (const line of raw.split(/\r?\n/)) {
				const trimmed = line.trim();
				if (!trimmed || trimmed.startsWith("#")) continue;
				const eqIdx = trimmed.indexOf("=");
				if (eqIdx <= 0) continue;
				const key = trimmed.slice(0, eqIdx).trim();
				let val = trimmed.slice(eqIdx + 1).trim();
				if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
					val = val.slice(1, -1);
				}
				if (key && !(key in merged)) {
					merged[key] = val;
				}
			}
		} catch {
			// Ignore unreadable .env files
		}
	}

	return merged;
}

export function getEnvValue(key: string, cwd?: string): string | undefined {
	if (process.env[key] && process.env[key]!.trim().length > 0) {
		return process.env[key]!.trim();
	}
	const fileEnv = loadEnvConfig(cwd);
	return fileEnv[key]?.trim() || undefined;
}

export async function resolveExistingFile(inputPath: string, cwd?: string): Promise<string> {
	const resolved = resolve(cwd || process.cwd(), inputPath);
	await access(resolved, constants.R_OK);
	const info = await stat(resolved);
	if (!info.isFile()) {
		throw new Error(`Path is not a file: ${resolved}`);
	}
	return resolved;
}

export async function ensureParentDir(filePath: string): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
}

export function buildDefaultOutputPath(inputPath: string, suffix: string, ext: string): string {
	const dir = dirname(inputPath);
	const base = basename(inputPath, extname(inputPath));
	const cleanExt = ext.startsWith(".") ? ext : `.${ext}`;
	return join(dir, `${base}_${suffix}${cleanExt}`);
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function runCommand(
	command: string,
	args: string[],
	options: RunCommandOptions = {},
): Promise<RunCommandResult> {
	const { promise, resolve: resolvePromise, reject: rejectPromise } = Promise.withResolvers<RunCommandResult>();
	const child = spawn(command, args, {
		cwd: options.cwd,
		env: options.env ? { ...process.env, ...options.env } : process.env,
		windowsHide: true,
	});

	let stdout = "";
	let stderr = "";
	let stderrBuffer = "";
	let settled = false;

	let timeoutHandle: NodeJS.Timeout | undefined;
	if (options.timeoutMs && options.timeoutMs > 0) {
		timeoutHandle = setTimeout(() => {
			if (!settled) {
				settled = true;
				child.kill("SIGTERM");
				rejectPromise(new Error(`Command timed out after ${Math.round(options.timeoutMs! / 1000)}s: ${command}`));
			}
		}, options.timeoutMs);
	}

	const onAbort = () => {
		if (!settled) {
			settled = true;
			child.kill("SIGTERM");
			rejectPromise(new Error("Operation aborted by user"));
		}
	};

	if (options.signal) {
		if (options.signal.aborted) {
			onAbort();
			return promise;
		}
		options.signal.addEventListener("abort", onAbort, { once: true });
	}

	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.toString("utf8");
	});

	child.stderr.on("data", (chunk: Buffer) => {
		const text = chunk.toString("utf8");
		stderr += text;
		if (options.onStderrLine) {
			stderrBuffer += text;
			const lines = stderrBuffer.split(/\r?\n/);
			stderrBuffer = lines.pop() ?? "";
			for (const line of lines) {
				const trimmed = line.trim();
				if (trimmed) options.onStderrLine(trimmed);
			}
		}
	});

	child.on("error", (err) => {
		clearTimeout(timeoutHandle);
		options.signal?.removeEventListener("abort", onAbort);
		if (!settled) {
			settled = true;
			rejectPromise(err);
		}
	});

	child.on("close", (code) => {
		clearTimeout(timeoutHandle);
		options.signal?.removeEventListener("abort", onAbort);
		if (options.onStderrLine && stderrBuffer.trim()) {
			options.onStderrLine(stderrBuffer.trim());
		}
		if (!settled) {
			settled = true;
			resolvePromise({
				exitCode: code ?? 1,
				stdout,
				stderr,
			});
		}
	});

	return promise;
}

export interface TrimSegmentOptions {
	inputPath: string;
	outputPath: string;
	start?: number;
	end?: number;
	signal?: AbortSignal;
}

/**
 * Frame-accurate local FFmpeg trim for extracting a [start, end] segment
 * before uploading to Modal or running local inference.
 */
export async function trimVideoSegment(options: TrimSegmentOptions): Promise<void> {
	const { inputPath, outputPath, start, end, signal } = options;
	if (start !== undefined && start < 0) {
		throw new Error(`Invalid start time: ${start} (must be >= 0)`);
	}
	if (end !== undefined && end <= 0) {
		throw new Error(`Invalid end time: ${end} (must be > 0)`);
	}
	if (start !== undefined && end !== undefined && end <= start) {
		throw new Error(`Invalid time range: end (${end}s) must be greater than start (${start}s)`);
	}

	await ensureParentDir(outputPath);

	const args: string[] = ["-y", "-v", "error"];
	if (start !== undefined && start > 0) {
		args.push("-ss", String(start));
	}
	args.push("-i", inputPath);
	if (end !== undefined) {
		const duration = start !== undefined && start > 0 ? end - start : end;
		args.push("-t", String(duration));
	}
	args.push(
		"-c:v",
		"libx264",
		"-preset",
		"veryfast",
		"-crf",
		"16",
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"aac",
		"-b:a",
		"192k",
		"-movflags",
		"+faststart",
		outputPath,
	);

	const res = await runCommand("ffmpeg", args, { signal, timeoutMs: 10 * 60 * 1000 });
	if (res.exitCode !== 0) {
		throw new Error(`FFmpeg trim failed (exit ${res.exitCode}): ${res.stderr.trim().slice(-400)}`);
	}
}
