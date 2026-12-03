/**
 * 离线快照。
 *
 * 上游名单只能联网拿到，而 Pi 启动时默认 `allowNetwork: false`，
 * legacy 形式的 `refreshModels` 也不会自己落盘。所以名单必须自己留一份：
 * 不清空、重启后 picker 不是空的 —— 即项目里"远端目录保留一份快照以供离线启动"。
 *
 * 刻意不 import pi-ai，好让这条链路能脱离 Pi 进程直接自测。
 *
 * @module snapshot
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Snapshot {
	zen: unknown[];
	kilo: unknown[];
	verdicts: Record<string, unknown>;
	/** 探测暂停到什么时候；重启后仍生效，避免一启动就白烧一轮额度。 */
	probeBackoffUntil?: number;
	probeThrottleStreak?: number;
	at?: number;
}

export function loadSnapshot(path: string): Snapshot | undefined {
	try {
		const saved = JSON.parse(readFileSync(path, "utf8"));
		return {
			zen: Array.isArray(saved.zen) ? saved.zen : [],
			kilo: Array.isArray(saved.kilo) ? saved.kilo : [],
			verdicts: saved.verdicts && typeof saved.verdicts === "object" ? saved.verdicts : {},
			...(typeof saved.probeBackoffUntil === "number" ? { probeBackoffUntil: saved.probeBackoffUntil } : {}),
			...(typeof saved.probeThrottleStreak === "number" ? { probeThrottleStreak: saved.probeThrottleStreak } : {}),
			at: saved.at,
		};
	} catch {
		// 没有快照就是第一次跑；这不是错误。
		return undefined;
	}
}

export function saveSnapshot(path: string, snapshot: Snapshot): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ ...snapshot, at: Date.now() }));
	} catch {
		// 只读环境下不影响本次会话。
	}
}
