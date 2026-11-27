import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

interface SubagentEvent {
	at: number;
	kind: "tool_start" | "tool_end" | "text" | "thinking" | "status";
	label: string;
	detail?: string;
	isError?: boolean;
}

interface SubagentRecord {
	id: string;
	name: string;
	agentType: string;
	status: "working" | "done" | "error";
	startedAt: number;
	updatedAt: number;
	finishedAt?: number;
	currentTool?: string;
	lastText?: string;
	streamingThinking?: string;
	streamingText?: string;
	events: SubagentEvent[];
}

interface TerminalState {
	terminal: string;
	pid: number;
	sessionId?: string;
	contextPercent?: number;
	updatedAt: number;
	subagents: Record<string, SubagentRecord>;
}

const MAX_EVENTS = 120;
const MAX_SUBAGENTS = 24;
const STATE_DIR = path.join(os.homedir(), ".omp", "run", "herdr-subagents");

function sanitizeId(raw: string): string {
	return raw.replace(/[^A-Za-z0-9._-]/g, "_");
}

function stateFilePath(terminalId: string): string {
	return path.join(STATE_DIR, `${sanitizeId(terminalId)}.json`);
}

function truncate(text: string, max = 180): string {
	const cleaned = text.replace(/\s+/g, " ").trim();
	return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function truncateBlock(text: string, max = 4000): string {
	const trimmed = text.trim();
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const item of content) {
			if (typeof item === "string") parts.push(item);
			else if (
				item &&
				typeof item === "object" &&
				(item as { type?: string }).type !== "thinking" &&
				"text" in item &&
				typeof (item as { text?: unknown }).text === "string"
			) {
				parts.push((item as { text: string }).text);
			}
		}
		return parts.join("\n");
	}
	return "";
}

function extractThinking(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		if (
			item &&
			typeof item === "object" &&
			(item as { type?: string }).type === "thinking" &&
			"thinking" in item &&
			typeof (item as { thinking?: unknown }).thinking === "string"
		) {
			parts.push((item as { thinking: string }).thinking);
		}
	}
	return parts.join("\n");
}

function summarizeArgs(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	const obj = args as Record<string, unknown>;
	if (typeof obj.i === "string" && obj.i.trim()) return truncate(obj.i, 90);
	if (typeof obj.path === "string") return truncate(obj.path, 90);
	if (typeof obj.command === "string") return truncate(obj.command, 90);
	if (typeof obj.pattern === "string") return truncate(obj.pattern, 90);
	if (typeof obj.query === "string") return truncate(obj.query, 90);
	return "";
}

function readState(file: string, terminal: string): TerminalState {
	try {
		const raw = fs.readFileSync(file, "utf8");
		const parsed = JSON.parse(raw) as TerminalState;
		if (parsed && typeof parsed === "object" && parsed.subagents && typeof parsed.subagents === "object") {
			return parsed;
		}
	} catch {
		// ignore missing or corrupt state
	}
	return { terminal, pid: process.pid, updatedAt: Date.now(), subagents: {} };
}

function writeState(file: string, state: TerminalState): void {
	try {
		fs.mkdirSync(STATE_DIR, { recursive: true });
		// Prune oldest finished subagents if exceeding MAX_SUBAGENTS
		const entries = Object.values(state.subagents);
		if (entries.length > MAX_SUBAGENTS) {
			entries.sort((a, b) => {
				if (a.status === "working" && b.status !== "working") return -1;
				if (b.status === "working" && a.status !== "working") return 1;
				return b.updatedAt - a.updatedAt;
			});
			state.subagents = Object.fromEntries(entries.slice(0, MAX_SUBAGENTS).map((s) => [s.id, s]));
		}
		state.updatedAt = Date.now();
		const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(state), "utf8");
		fs.renameSync(tmp, file);
	} catch {
		// never break OMP execution
	}
}

function getSubagentMeta(ctx: unknown): { id: string; name: string; agentType: string } | null {
	const c = ctx as {
		agent?: { kind?: string; id?: string; name?: string; agent?: string; type?: string };
		sessionManager?: { getSessionId?: () => string };
	};
	if (!c?.agent || c.agent.kind === "main") return null;
	const id = String(c.agent.id || c.sessionManager?.getSessionId?.() || `sub-${Date.now()}`);
	const name = String(c.agent.name || c.agent.id || "Subagent");
	const agentType = String(c.agent.agent || c.agent.type || c.agent.kind || "subagent");
	return { id, name, agentType };
}

export default function herdrSubagentsExtension(pi: ExtensionAPI): void {
	const terminalId = process.env.HC_TERMINAL_ID?.trim();
	if (!terminalId) return;

	const file = stateFilePath(terminalId);

	const mutate = (fn: (state: TerminalState) => void) => {
		const state = readState(file, terminalId);
		fn(state);
		writeState(file, state);
	};

	const ensureRecord = (state: TerminalState, meta: { id: string; name: string; agentType: string }): SubagentRecord => {
		let rec = state.subagents[meta.id];
		if (!rec) {
			const now = Date.now();
			rec = {
				id: meta.id,
				name: meta.name,
				agentType: meta.agentType,
				status: "working",
				startedAt: now,
				updatedAt: now,
				events: [],
			};
			state.subagents[meta.id] = rec;
		}
		return rec;
	};

	const pushEvent = (rec: SubagentRecord, ev: SubagentEvent) => {
		rec.events.push(ev);
		if (rec.events.length > MAX_EVENTS) {
			rec.events = rec.events.slice(-MAX_EVENTS);
		}
		rec.updatedAt = ev.at;
	};

	pi.on("session_start", (_event, ctx) => {
		const meta = getSubagentMeta(ctx);
		if (!meta) {
			// Main session started: reset stale state and record main OMP session ID
			const sessionId = ctx.sessionManager?.getSessionId?.() ?? undefined;
			const pct = ctx.getContextUsage?.()?.percent;
			const contextPercent = typeof pct === "number" && Number.isFinite(pct) ? pct : undefined;
			writeState(file, { terminal: terminalId, pid: process.pid, sessionId, contextPercent, updatedAt: Date.now(), subagents: {} });
			return;
		}
		mutate((state) => {
			const rec = ensureRecord(state, meta);
			rec.status = "working";
			pushEvent(rec, { at: Date.now(), kind: "status", label: "Started" });
		});
	});

	const syncMainContext = (ctx: { getContextUsage?: () => { percent?: number | null } | undefined }) => {
		const pct = ctx.getContextUsage?.()?.percent;
		if (typeof pct === "number" && Number.isFinite(pct)) {
			mutate((state) => {
				state.contextPercent = pct;
			});
		}
	};

	pi.on("turn_end", (_event, ctx) => {
		if (!getSubagentMeta(ctx)) syncMainContext(ctx);
	});

	pi.on("session_switch", (_event, ctx) => {
		if (!getSubagentMeta(ctx)) syncMainContext(ctx);
	});

	pi.on("tool_execution_start", (event, ctx) => {
		const meta = getSubagentMeta(ctx);
		if (!meta) return;
		const toolName = String((event as { toolName?: string }).toolName ?? "tool");
		const detail = summarizeArgs((event as { args?: unknown }).args);
		mutate((state) => {
			const rec = ensureRecord(state, meta);
			rec.status = "working";
			rec.currentTool = detail ? `${toolName}: ${detail}` : toolName;
			pushEvent(rec, { at: Date.now(), kind: "tool_start", label: toolName, detail: detail || undefined });
		});
	});

	pi.on("tool_execution_end", (event, ctx) => {
		const meta = getSubagentMeta(ctx);
		if (!meta) return;
		const e = event as { toolName?: string; isError?: boolean; result?: { content?: unknown } };
		const toolName = String(e.toolName ?? "tool");
		const preview = truncateBlock(extractText(e.result?.content), 800);
		mutate((state) => {
			const rec = ensureRecord(state, meta);
			rec.currentTool = undefined;
			pushEvent(rec, {
				at: Date.now(),
				kind: "tool_end",
				label: toolName,
				detail: preview || undefined,
				isError: Boolean(e.isError),
			});
		});
	});

	const lastStreamFlush = new Map<string, number>();
	pi.on("message_update", (event, ctx) => {
		const meta = getSubagentMeta(ctx);
		if (!meta) return;
		const msg = (event as { message?: { role?: string; content?: unknown } }).message;
		if (!msg || msg.role !== "assistant") return;
		const now = Date.now();
		const prev = lastStreamFlush.get(meta.id) ?? 0;
		if (now - prev < 150) return;
		lastStreamFlush.set(meta.id, now);
		const thinking = truncateBlock(extractThinking(msg.content), 4000);
		const text = truncateBlock(extractText(msg.content), 4000);
		if (!thinking && !text) return;
		mutate((state) => {
			const rec = ensureRecord(state, meta);
			rec.status = "working";
			rec.streamingThinking = thinking || undefined;
			rec.streamingText = text || undefined;
			rec.updatedAt = now;
		});
	});

	pi.on("message_end", (event, ctx) => {
		const meta = getSubagentMeta(ctx);
		if (!meta) return;
		const msg = (event as { message?: { role?: string; content?: unknown } }).message;
		if (!msg || msg.role !== "assistant") return;
		lastStreamFlush.delete(meta.id);
		const thinking = truncateBlock(extractThinking(msg.content), 4000);
		const text = truncateBlock(extractText(msg.content), 4000);
		mutate((state) => {
			const rec = ensureRecord(state, meta);
			rec.streamingThinking = undefined;
			rec.streamingText = undefined;
			if (thinking) {
				pushEvent(rec, { at: Date.now(), kind: "thinking", label: "Thinking", detail: thinking });
			}
			if (text) {
				rec.lastText = truncate(text, 240);
				pushEvent(rec, { at: Date.now(), kind: "text", label: "Response", detail: text });
			}
		});
	});

	pi.on("agent_end", (_event, ctx) => {
		const meta = getSubagentMeta(ctx);
		if (!meta) {
			syncMainContext(ctx);
			return;
		}
		mutate((state) => {
			const rec = ensureRecord(state, meta);
			rec.status = "done";
			rec.currentTool = undefined;
			rec.finishedAt = Date.now();
			pushEvent(rec, { at: Date.now(), kind: "status", label: "Finished" });
		});
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const meta = getSubagentMeta(ctx);
		if (!meta) {
			try {
				fs.unlinkSync(file);
			} catch {
				// ignore
			}
			return;
		}
		mutate((state) => {
			const rec = ensureRecord(state, meta);
			if (rec.status === "working") rec.status = "done";
			rec.currentTool = undefined;
			rec.finishedAt = rec.finishedAt ?? Date.now();
		});
	});
}
