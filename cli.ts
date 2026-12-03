#!/usr/bin/env node
/**
 * 通用 CLI：不依赖 Pi，任何能跑 shell 的 agent 都能调用。
 *
 * 只复用上游 wire / 目录 / 探测 / 档位这几层纯逻辑，不碰 pi-ai。
 * 设计成单文件 bundle 后可直接放进 skill 的 scripts/ 里。
 *
 *   free-models list [--provider zen|kilo] [--json] [--offline]
 *   free-models probe [id...] [--provider zen|kilo] [--json]
 *   free-models chat --model <provider:id> --prompt <text> [--system <text>]
 *                    [--thinking off|minimal|low|medium|high|xhigh|max]
 *                    [--max-tokens N] [--session name] [--json] [--show-thinking]
 *
 * @module cli
 */
import { homedir } from "node:os";
import { join } from "node:path";

import { buildCatalog, buildKiloCatalog, KILO_BASE, parseListing, type CatalogEntry, type KiloEntry } from "./catalog.ts";
import { budgetFor, effortForLevel, normalizeLevel } from "./effort.ts";
import { imagePartFor, type ImagePart } from "./image.ts";
import { probeCatalog, STATE, type ProbeState } from "./probe.ts";
import { loadSnapshot, saveSnapshot } from "./snapshot.ts";
import {
	applyFingerprint,
	baseModelId,
	mintRequestId,
	sessionForConversation,
	wireFor,
	ZEN_BASE,
	zenHeaders,
} from "./upstream.ts";

type Provider = "zen" | "kilo";
type AnyEntry = CatalogEntry | KiloEntry;
type ArgValue = string | boolean | string[];
type Args = Record<string, ArgValue>;

/** 可重复的 flag（目前只有 --image）存成数组，其余保持标量。 */
function argList(value: ArgValue | undefined): string[] {
	if (value === undefined || typeof value === "boolean") return [];
	return Array.isArray(value) ? value : [value];
}

const CACHE = process.env.FREE_MODELS_CACHE ?? join(homedir(), ".cache", "free-models", "catalog.json");
const TIMEOUT_MS = Number(process.env.FREE_MODELS_TIMEOUT_MS ?? 20000);

interface Cache {
	zen: CatalogEntry[];
	kilo: KiloEntry[];
}

function readCache(): Cache {
	const saved = loadSnapshot(CACHE);
	return { zen: (saved?.zen ?? []) as CatalogEntry[], kilo: (saved?.kilo ?? []) as KiloEntry[] };
}

function writeCache(cache: Cache): void {
	saveSnapshot(CACHE, { zen: cache.zen, kilo: cache.kilo, verdicts: {} });
}

async function fetchZen(): Promise<CatalogEntry[]> {
	const response = await fetch(`${ZEN_BASE}/zen/v1/models`, {
		headers: { ...zenHeaders(sessionForConversation("cli:listing"), mintRequestId()), accept: "application/json" },
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`zen listing HTTP ${response.status}`);
	return buildCatalog(parseListing(await response.json()));
}

async function fetchKilo(): Promise<KiloEntry[]> {
	const response = await fetch(`${KILO_BASE}/models`, {
		headers: { accept: "application/json", "user-agent": "pi-free-models" },
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`kilo listing HTTP ${response.status}`);
	return buildKiloCatalog(await response.json());
}

async function catalogs(provider: Provider | "all", offline: boolean): Promise<Cache> {
	const cached = readCache();
	const needZen = provider === "all" || provider === "zen";
	const needKilo = provider === "all" || provider === "kilo";
	if (offline) return cached;
	const next: Cache = { zen: cached.zen, kilo: cached.kilo };
	try {
		if (needZen) next.zen = await fetchZen();
		if (needKilo) next.kilo = await fetchKilo();
		writeCache(next);
		return next;
	} catch (error) {
		// 网络失败时用上一轮名单，保留离线可用性。
		const hasFallback = (needZen && next.zen.length > 0) || (needKilo && next.kilo.length > 0);
		if (hasFallback) {
			process.stderr.write(`warning: listing failed (${messageOf(error)}), using cache ${CACHE}\n`);
			return next;
		}
		throw error;
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function fmtTokens(value: number): string {
	if (!Number.isFinite(value) || value <= 0) return "?";
	if (value >= 1_048_576) return `${(value / 1_048_576).toFixed(1)}M`;
	return `${Math.round(value / 1024)}K`;
}

function printTable(rows: Array<{ provider: Provider; entry: AnyEntry }>): void {
	const header = ["provider", "model", "context", "max-out", "input", "effort"];
	const widths = [8, 52, 8, 8, 6, 24];
	const line = (cells: string[]) => cells.map((cell, i) => cell.padEnd(widths[i])).join("  ");
	process.stdout.write(`${line(header)}\n`);
	for (const { provider, entry } of rows) {
		const effort = entry.efforts?.length ? entry.efforts.join("/") : "token-ladder";
		process.stdout.write(
			`${line([
				provider,
				entry.id,
				fmtTokens(entry.contextWindow),
				fmtTokens(entry.maxOutput),
				entry.vision ? "text+img" : "text",
				effort,
			])}\n`,
		);
	}
}

async function commandList(args: Args): Promise<void> {
	const provider = (String(args.provider ?? "all") as Provider | "all") ?? "all";
	const data = await catalogs(provider, args.offline === true);
	if (args.json === true) {
		const payload =
			provider === "zen" ? { zen: data.zen } : provider === "kilo" ? { kilo: data.kilo } : { zen: data.zen, kilo: data.kilo };
		process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
		return;
	}
	const rows = [
		...(provider === "kilo" ? [] : data.zen.map((entry) => ({ provider: "zen" as const, entry }))),
		...(provider === "zen" ? [] : data.kilo.map((entry) => ({ provider: "kilo" as const, entry }))),
	];
	if (rows.length === 0) {
		process.stderr.write("no models found\n");
		return;
	}
	printTable(rows);
}

async function commandProbe(args: Args, rest: string[]): Promise<void> {
	const provider = (String(args.provider ?? "zen") as Provider) ?? "zen";
	// 显式给了 id 就不必先拿 listing；探测本来就该在 listing 不可用时也能跑。
	let ids = rest;
	if (ids.length === 0) {
		const data = await catalogs(provider, false);
		ids = provider === "zen" ? data.zen.map((entry) => entry.id) : data.kilo.map((entry) => entry.id);
	}
	const results: Record<string, { state: ProbeState; detail?: string; latencyMs?: number }> = {};
	if (provider === "zen") {
		await probeCatalog(
			ids.map((id) => ({ id })),
			{ timeoutMs: 12000 },
			(id, result) => {
				results[id] = { state: result.state, detail: result.detail, latencyMs: result.latencyMs };
			},
			2,
		);
	} else {
		const queue = [...ids];
		await Promise.all(
			Array.from({ length: Math.min(2, queue.length) }, async () => {
				while (queue.length > 0) {
					const id = queue.shift()!;
					results[id] = await probeKilo(id);
				}
			}),
		);
	}
	if (args.json === true) {
		process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
		return;
	}
	for (const [id, result] of Object.entries(results)) {
		process.stdout.write(`${id.padEnd(52)} ${result.state.padEnd(15)} ${result.detail ?? ""}\n`);
	}
}

async function probeKilo(id: string): Promise<{ state: ProbeState; detail?: string; latencyMs: number }> {
	const started = Date.now();
	try {
		const response = await fetch(`${KILO_BASE}/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "text/event-stream", "user-agent": "pi-free-models" },
			body: JSON.stringify({
				model: id,
				messages: [{ role: "user", content: "ping" }],
				stream: true,
				max_tokens: 32,
			}),
			signal: AbortSignal.timeout(15000),
		});
		if (!response.ok) {
			const body = await response.text().catch(() => "");
			return { state: stateOfKilo(response.status, body), detail: body.slice(0, 200), latencyMs: Date.now() - started };
		}
		const text = await response.text();
		// 32 token 可能只够思考，正文为空；只要流里有数据帧，就说明模型可达。
		return /^data:\s*\{/m.test(text)
			? { state: STATE.available, latencyMs: Date.now() - started }
			: { state: STATE.unknown, detail: "stream ended without data", latencyMs: Date.now() - started };
	} catch (error) {
		return { state: STATE.unknown, detail: messageOf(error).slice(0, 200), latencyMs: Date.now() - started };
	}
}

function stateOfKilo(status: number, body: string): ProbeState {
	const flat = body.toLowerCase();
	if (status === 429 || /rate limit|usage limit/.test(flat)) return STATE.throttled;
	if (status === 404 || /not found|no such model|invalid model/.test(flat)) return STATE.unavailable;
	return STATE.unknown;
}

function splitModel(raw: string, providerFlag?: string): { provider: Provider; id: string } {
	const explicit = providerFlag ?? "";
	if (explicit === "zen" || explicit === "kilo") return { provider: explicit, id: raw.replace(/^(zen|kilo):/, "") };
	if (raw.startsWith("zen:")) return { provider: "zen", id: raw.slice(4) };
	if (raw.startsWith("kilo:")) return { provider: "kilo", id: raw.slice(5) };
	// Kilo 的 id 带厂商前缀（nvidia/...），Zen 的不带。这是两条通道唯一可靠的区分。
	if (raw.includes("/")) return { provider: "kilo", id: raw };
	return { provider: "zen", id: raw };
}

function findEntry(provider: Provider, id: string, data: Cache): AnyEntry | undefined {
	if (provider === "zen") {
		const base = baseModelId(id);
		return data.zen.find((entry) => entry.id === base);
	}
	return data.kilo.find((entry) => entry.id === id);
}

interface ChatOptions {
	provider: Provider;
	id: string;
	entry?: AnyEntry;
	prompt: string;
	system?: string;
	images: string[];
	thinking?: string;
	maxTokens?: number;
	session: string;
	json: boolean;
	showThinking: boolean;
}

async function commandChat(args: Args): Promise<void> {
	const rawModel = String(args.model ?? "");
	const prompt = String(args.prompt ?? "");
	const images = argList(args.image);
	if (rawModel === "") throw new Error("chat needs --model");
	if (prompt === "" && images.length === 0) throw new Error("chat needs --prompt or --image");
	const { provider, id } = splitModel(rawModel, args.provider ? String(args.provider) : undefined);
	let entry: AnyEntry | undefined;
	try {
		entry = findEntry(provider, id, await catalogs(provider, false));
	} catch (error) {
		process.stderr.write(`warning: listing failed (${messageOf(error)}); using conservative defaults\n`);
	}
	if (entry === undefined) process.stderr.write(`warning: ${id} not in current listing; using conservative defaults\n`);
	if (images.length > 0 && entry !== undefined && !entry.vision) {
		process.stderr.write(`warning: ${id} is not listed as vision-capable; the image may be ignored or rejected\n`);
	}
	const thinking = args.thinking === undefined ? "medium" : String(args.thinking);
	await chat({
		provider,
		id: provider === "zen" ? baseModelId(id) : id,
		entry,
		prompt,
		system: args.system === undefined ? undefined : String(args.system),
		images,
		thinking,
		maxTokens: args["max-tokens"] === undefined ? undefined : Number(args["max-tokens"]),
		session: String(args.session ?? "default"),
		json: args.json === true,
		showThinking: args["show-thinking"] === true,
	});
}

async function chat(options: ChatOptions): Promise<void> {
	const rawThinking = options.thinking?.trim().toLowerCase();
	const isOff =
		rawThinking === undefined ||
		rawThinking === "" ||
		rawThinking === "off" ||
		rawThinking === "none" ||
		rawThinking === "disabled";
	// Pi 用 undefined 表示 off；不要让它先被 normalizeLevel 折成 minimal。
	// 未知拼写按默认 medium 处理，而不是悄悄变成 off。
	const level = isOff ? undefined : (normalizeLevel(rawThinking) ?? "medium");
	const efforts = options.entry?.efforts;
	const hasMenu = Array.isArray(efforts) && efforts.length > 0;
	const canDisableThinking = options.entry?.canDisableThinking !== false;
	const maxOutput = options.entry?.maxOutput ?? 32768;
	const budget = budgetFor(level, maxOutput, canDisableThinking, hasMenu, options.maxTokens);
	const messages: Array<Record<string, unknown>> = [];
	if (options.system !== undefined && options.system !== "") messages.push({ role: "system", content: options.system });
	// 有图片时用 chat 的多段 content；纯文本保持字符串，兼容性最好。
	const userContent =
		options.images.length > 0
			? [
					...(options.prompt === "" ? [] : [{ type: "text", text: options.prompt }]),
					...options.images.map((path) => imagePartFor(path)),
				]
			: options.prompt;
	messages.push({ role: "user", content: userContent });
	const body: Record<string, unknown> = {
		model: options.id,
		messages,
		stream: true,
		stream_options: { include_usage: true },
		max_tokens: budget,
	};
	const effort = effortForLevel(level, efforts);
	if (options.provider === "kilo") {
		if (hasMenu) {
			if (level === undefined && canDisableThinking) body.reasoning = { enabled: false };
			else if (effort !== undefined && effort !== "none") body.reasoning = { effort };
		}
	} else if (effort !== undefined) {
		body.reasoning_effort = effort;
	}
	if (options.provider === "zen") {
		const wire = wireFor(options.id);
		if (wire !== "chat") throw new Error(`${options.id} uses the ${wire} wire; this CLI currently speaks chat only`);
		applyFingerprint(body, "chat");
	}
	const session = sessionForConversation(`cli:${options.session}`);
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "text/event-stream",
	};
	if (options.provider === "zen") Object.assign(headers, zenHeaders(session, mintRequestId()));
	else headers["user-agent"] = "pi-free-models";
	const url = options.provider === "zen" ? `${ZEN_BASE}/zen/v1/chat/completions` : `${KILO_BASE}/chat/completions`;
	const response = await fetch(url, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(TIMEOUT_MS * 6),
	});
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new Error(`${response.status} ${detail.slice(0, 500)}`);
	}
	const result = await readStream(response, options);
	if (options.json) {
		process.stdout.write(
			`${JSON.stringify({ provider: options.provider, model: options.id, text: result.text, thinking: result.thinking, usage: result.usage }, null, 2)}\n`,
		);
	} else if (result.text !== "" && !result.text.endsWith("\n")) {
		process.stdout.write("\n");
	}
}

async function readStream(
	response: Response,
	options: ChatOptions,
): Promise<{ text: string; thinking: string; usage?: unknown }> {
	const contentType = response.headers.get("content-type") ?? "";
	if (contentType.includes("application/json")) {
		const data: any = await response.json();
		const text = String(data?.choices?.[0]?.message?.content ?? "");
		if (!options.json) process.stdout.write(text);
		return { text, thinking: "", usage: data?.usage };
	}
	const reader = response.body?.getReader();
	if (!reader) throw new Error("response has no body");
	const decoder = new TextDecoder();
	let buffer = "";
	let text = "";
	let thinking = "";
	let usage: unknown;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			const payload = line.startsWith("data:") ? line.slice(5).trim() : "";
			if (payload === "" || payload === "[DONE]") continue;
			let chunk: any;
			try {
				chunk = JSON.parse(payload);
			} catch {
				continue;
			}
			const failure = chunk?.error ?? (chunk?.type === "error" ? chunk : undefined);
			if (failure) throw new Error(String(failure.message ?? "upstream error"));
			const delta = chunk?.choices?.[0]?.delta ?? {};
			const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content : typeof delta.reasoning === "string" ? delta.reasoning : "";
			if (reasoning !== "") {
				thinking += reasoning;
				if (options.showThinking && !options.json) process.stderr.write(reasoning);
			}
			if (typeof delta.content === "string" && delta.content !== "") {
				text += delta.content;
				if (!options.json) process.stdout.write(delta.content);
			}
			if (chunk?.usage) usage = chunk.usage;
		}
	}
	return { text, thinking, usage };
}

function usage(): string {
	return `free-models — 免凭证调用 Zen / Kilo 免费模型

用法:
  free-models list [--provider zen|kilo] [--json] [--offline]
  free-models probe [id...] [--provider zen|kilo] [--json]
  free-models chat --model <provider:id> --prompt <text> [options]

chat 选项:
  --system <text>        系统提示
  --image <path>         附带图片（可重复；png/jpg/jpeg/webp/gif/bmp，≤20 MB）
  --thinking <level>     off|minimal|low|medium|high|xhigh|max（默认 medium）
  --max-tokens <n>       覆盖生成上限
  --session <name>       配额窗口（同一 name 共用上游 session，默认 default）
  --json                 输出结构化 JSON
  --show-thinking        把思考增量写到 stderr

示例:
  free-models list
  free-models chat --model zen:deepseek-v4.1-flash-free --prompt "用一句话解释 QUIC"
  free-models chat --model kilo:nvidia/nemotron-3.5-lightning:free --prompt "hi" --json
  free-models chat --model kilo:nvidia/nemotron-3.5-super-vl:free \\
    --prompt "描述这张图" --image ./photo.png
`;
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
		process.stdout.write(usage());
		return;
	}
	const command = argv.shift()!;
	const rest: string[] = [];
	const args: Args = {};
	// 只有 --image 可重复；其余重复时后者覆盖前者。
	const repeatable = new Set(["image"]);
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i];
		if (!token.startsWith("--")) {
			rest.push(token);
			continue;
		}
		const key = token.slice(2);
		const next = argv[i + 1];
		if (next !== undefined && !next.startsWith("--")) {
			if (repeatable.has(key)) {
				const list = argList(args[key]);
				args[key] = [...list, next];
			} else {
				args[key] = next;
			}
			i += 1;
		} else {
			args[key] = true;
		}
	}
	if (command === "list") return commandList(args);
	if (command === "probe") return commandProbe(args, rest);
	if (command === "chat") return commandChat(args);
	throw new Error(`unknown command: ${command}`);
}

main().catch((error) => {
	process.stderr.write(`error: ${messageOf(error)}\n`);
	process.exitCode = 1;
});
