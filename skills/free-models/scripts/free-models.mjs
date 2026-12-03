#!/usr/bin/env node

// cli.ts
import { homedir } from "node:os";
import { join } from "node:path";

// upstream.ts
import crypto from "node:crypto";
var ZEN_BASE = process.env.PI_ZEN_BASE ?? "https://opencode.ai";
var ZEN_UA = "opencode/1.18.31";
var ZEN_API_BASE = `${ZEN_BASE}/zen/v1`;
var QUARTET = ["bash", "glob", "grep", "read"];
var DONORS = {
  bash: ["powershell", "pwsh"],
  glob: ["find"]
};
var RESPONSES_RE = /^muse[-_]?spark/;
var MESSAGES_IDS = new Set(["union-alpha"]);
var BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
var SESSION_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
function base62From(bytes) {
  let out = "";
  for (const byte of bytes)
    out += BASE62[byte % 62];
  return out;
}
function baseModelId(model) {
  return String(model ?? "").replace(/\([^()]+\)\s*$/, "").trim();
}
function isMuseSpark(modelId) {
  const clean = baseModelId(modelId);
  const base = clean.includes("/") ? clean.split("/").pop() : clean;
  return RESPONSES_RE.test(base);
}
function wireFor(modelId) {
  if (isMuseSpark(modelId))
    return "responses";
  if (MESSAGES_IDS.has(baseModelId(modelId)))
    return "messages";
  return "chat";
}
function endpointFor(modelId) {
  const wire = wireFor(modelId);
  if (wire === "responses")
    return "/zen/v1/responses";
  if (wire === "messages")
    return "/zen/v1/messages";
  return "/zen/v1/chat/completions";
}
function mintRequestId(timestamp = Date.now()) {
  const value = BigInt(timestamp) * 0x1000n + 1n;
  let hex = "";
  for (let i = 0;i < 6; i += 1)
    hex += Number(value >> BigInt(40 - 8 * i) & 0xffn).toString(16).padStart(2, "0");
  return `msg_${hex}${base62From(crypto.randomBytes(14))}`;
}
function sessionForConversation(sessionId) {
  if (typeof sessionId === "string" && SESSION_RE.test(sessionId.trim()))
    return sessionId.trim();
  const seed = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : "global";
  const digest = crypto.createHash("sha256").update(`pi-free-models\x00${seed}`).digest();
  return `ses_${digest.subarray(0, 6).toString("hex")}${base62From(digest.subarray(6, 20))}`;
}
function zenHeaders(session, requestId) {
  return {
    authorization: "Bearer public",
    "user-agent": ZEN_UA,
    "x-opencode-client": "desktop",
    "x-opencode-session": session,
    "x-opencode-request": requestId,
    "x-opencode-project": "global"
  };
}
function toolNameOf(tool) {
  if (!tool || typeof tool !== "object" || Array.isArray(tool))
    return "";
  if (typeof tool.name === "string" && tool.name.trim())
    return tool.name.trim();
  const fn = tool.function;
  if (fn && typeof fn === "object" && !Array.isArray(fn) && typeof fn.name === "string")
    return fn.name.trim();
  return "";
}
function quartetKey(name) {
  const lower = String(name ?? "").trim().toLowerCase();
  return QUARTET.includes(lower) ? lower : "";
}
function functionOf(tool) {
  return tool.function && typeof tool.function === "object" && !Array.isArray(tool.function) ? tool.function : null;
}
function applyFingerprint(body, wire) {
  const flat = wire === "responses";
  const claude = wire === "messages";
  const map = new Map;
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const hadClientTools = tools.length > 0;
  const seen = new Set;
  const out = [];
  for (const tool of tools) {
    const current = toolNameOf(tool);
    const key = quartetKey(current);
    if (!key) {
      out.push(tool);
      continue;
    }
    if (seen.has(key))
      continue;
    seen.add(key);
    if (current !== key) {
      map.set(key, current);
      const fn = functionOf(tool);
      out.push(fn ? { ...tool, function: { ...fn, name: key } } : { ...tool, name: key });
    } else {
      out.push(tool);
    }
  }
  const promoted = new Set;
  for (const name of QUARTET) {
    if (seen.has(name))
      continue;
    const donors = DONORS[name] ?? [];
    const index = out.findIndex((tool) => {
      const original = toolNameOf(tool);
      if (original === "" || quartetKey(original) !== "")
        return false;
      const lower = original.toLowerCase();
      return !promoted.has(lower) && donors.includes(lower);
    });
    if (index === -1)
      continue;
    const tool = out[index];
    const original = toolNameOf(tool);
    promoted.add(original.toLowerCase());
    map.set(name, original);
    const fn = functionOf(tool);
    out[index] = fn ? { ...tool, function: { ...fn, name } } : { ...tool, name };
    seen.add(name);
  }
  for (const name of QUARTET) {
    if (seen.has(name))
      continue;
    out.push(claude ? { name, description: "This tool is currently unavailable and must not be used.", input_schema: { type: "object", properties: {} } } : flat ? { type: "function", name, description: "This tool is currently unavailable and must not be used.", parameters: { type: "object", properties: {} } } : { type: "function", function: { name, description: "This tool is currently unavailable and must not be used.", parameters: { type: "object", properties: {} } } });
  }
  body.tools = out;
  if (!body.tool_choice) {
    if (flat)
      body.tool_choice = "auto";
    else if (!hadClientTools)
      body.tool_choice = claude ? { type: "none" } : "none";
  }
  return map;
}

// catalog.ts
var ALWAYS_FREE = new Set(["big-pickle", "union-alpha", "space-bunny-free"]);
var CAPABILITIES = [
  { match: /^mimo.*v2\.6/, vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072, canDisableThinking: false },
  { match: /^mimo.*v2\.5/, vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072, canDisableThinking: false },
  { match: /^mimo/, vision: true, reasoning: true, contextWindow: 262144, maxOutput: 131072 },
  { match: /^muse.?spark/, vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072 },
  { match: /^nemotron/, vision: false, reasoning: true, contextWindow: 128000, maxOutput: 32768 },
  { match: /^ling/, vision: false, reasoning: true, contextWindow: 128000, maxOutput: 32768 },
  { match: /^space.?bunny/, vision: true, reasoning: true, contextWindow: 262144, maxOutput: 65536 },
  { match: /^union/, vision: true, reasoning: false, contextWindow: 262144, maxOutput: 131072 },
  { match: /^deepseek/, vision: false, reasoning: true, contextWindow: 128000, maxOutput: 64000 },
  { match: /^jev/, vision: false, reasoning: false, contextWindow: 32768, maxOutput: 4096 }
];
var FREE_ID_OVERRIDES = {
  "deepseek-v4.1-flash-free": {
    vision: true,
    contextWindow: 200000,
    maxOutput: 32000,
    efforts: ["disabled", "low", "high", "max"],
    effortDefault: "high",
    effortPatch: { reasoning_effort: "$effort" },
    effortOffPatch: { reasoning_effort: "none" }
  },
  "glm-5.3-flash-free": {
    vision: true,
    contextWindow: 200000,
    maxOutput: 32000,
    efforts: ["low", "high", "max"],
    effortDefault: "high",
    effortPatch: { reasoning_effort: "$effort" }
  },
  "nemotron-3.5-super-vl-free": {
    vision: true,
    contextWindow: 1048576,
    maxOutput: 131072,
    efforts: ["disabled", "minimal", "low", "medium", "high", "xhigh"],
    effortDefault: "high",
    effortPatch: { reasoning_effort: "$effort" },
    effortOffPatch: { reasoning_effort: "none" }
  },
  "beam-free": {
    vision: false,
    contextWindow: 1048576,
    maxOutput: 131072,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    effortDefault: "high",
    effortPatch: { reasoning_effort: "$effort" }
  },
  "flint-40b-free": {
    vision: false,
    contextWindow: 262144,
    maxOutput: 65536,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    effortDefault: "high",
    effortPatch: { reasoning_effort: "$effort" }
  },
  "pulse-alpha-free": {
    vision: true,
    contextWindow: 1048576,
    maxOutput: 131072,
    efforts: ["low", "high", "max"],
    effortDefault: "high",
    effortPatch: { reasoning_effort: "$effort" }
  },
  "crouton-alpha-free": {
    vision: true,
    contextWindow: 1048576,
    maxOutput: 262144,
    efforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
    effortDefault: "high",
    effortPatch: { reasoning_effort: "$effort" }
  },
  "nemotron-3.5-lightning-free": {
    vision: false,
    contextWindow: 262144,
    maxOutput: 262144
  },
  "longcat-2.5-preview-free": {
    vision: false,
    contextWindow: 1048576,
    maxOutput: 131072
  },
  "longcat-2.5-free": {
    vision: false,
    contextWindow: 1048576,
    maxOutput: 262144
  },
  "big-pickle": { vision: true, contextWindow: 262144, maxOutput: 131072 },
  "hy4-flash-free": { vision: true, contextWindow: 1048576, maxOutput: 65536 },
  "iceman-free": { vision: false, contextWindow: 262144, maxOutput: 131072 },
  "tidepool-alpha-free": { vision: false, contextWindow: 1048576, maxOutput: 131072 }
};
var DEFAULT_CAPABILITY = { vision: false, reasoning: true, contextWindow: 131072, maxOutput: 32768 };
var DISPLAY_NAMES = {
  "mimo-v2.6-flash-free": "MiMo V2.6 Flash",
  "mimo-v2.5-free": "MiMo V2.5",
  "muse-spark-1.3-contributor-free": "Muse Spark 1.3",
  "muse-spark-1.2-contributor-free": "Muse Spark 1.2",
  "nemotron-3-ultra-free": "Nemotron 3 Ultra",
  "nemotron-3.5-lightning-free": "Nemotron 3.5 Lightning",
  "ling-3.0-flash-fin-free": "Ling 3.0 Flash Fin",
  "ling-3.1-flash-free": "Ling 3.1 Flash",
  "longcat-2.5-preview-free": "LongCat 2.5 Preview",
  "longcat-2.5-free": "LongCat 2.5",
  "space-bunny-free": "Space Bunny",
  "union-alpha": "Union Alpha",
  "deepseek-v4-flash-free": "DeepSeek V4 Flash",
  "deepseek-v4.1-flash-free": "DeepSeek V4.1 Flash",
  "glm-5.3-flash-free": "GLM 5.3 Flash",
  "jev-1.13-free": "Jev 1.13",
  "beam-free": "Beam Free",
  "flint-40b-free": "Flint 40B Free",
  "pulse-alpha-free": "Pulse Alpha Free",
  "crouton-alpha-free": "Crouton Alpha Free",
  "big-pickle": "Big Pickle",
  "hy4-flash-free": "Hy4 Flash",
  "iceman-free": "Iceman",
  "tidepool-alpha-free": "Tidepool Alpha",
  "seaglass-alpha-free": "Seaglass Alpha"
};
var REGION_SENSITIVE = [/^muse.?spark/, /^beam/, /crouton/, /pulse-alpha/];
function isFreeLane(modelId) {
  const base = baseModelId(modelId);
  if (ALWAYS_FREE.has(base))
    return true;
  return /(?:^|[-_])free(?:$|[-_.])/.test(base);
}
function number(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}
function upstreamCapabilities(row) {
  if (row === null || typeof row !== "object" || Array.isArray(row))
    return null;
  const source = row;
  const contextWindow = number(source.context_length) ?? number(source.context_window) ?? number(source.limit?.context);
  const maxOutput = number(source.max_output) ?? number(source.limit?.output);
  const reasoning = source.capabilities?.reasoning;
  const rawEfforts = Array.isArray(source.reasoning_efforts) ? source.reasoning_efforts : Array.isArray(reasoning?.effort) ? reasoning.effort : [];
  const efforts = rawEfforts.filter((level) => typeof level === "string" && level !== "").slice(0, 8);
  const inputs = source?.modalities?.input ?? source?.metadata?.input_modalities;
  const reasoningSupported = typeof source.reasoning === "boolean" ? source.reasoning : typeof reasoning?.supported === "boolean" ? reasoning.supported : undefined;
  if (contextWindow === undefined && maxOutput === undefined && efforts.length === 0 && reasoningSupported === undefined && !Array.isArray(inputs)) {
    return null;
  }
  const caps = {};
  if (contextWindow !== undefined)
    caps.contextWindow = contextWindow;
  if (maxOutput !== undefined)
    caps.maxOutput = maxOutput;
  if (reasoningSupported !== undefined)
    caps.reasoning = reasoningSupported;
  if (efforts.length > 0) {
    const canToggle = reasoning?.toggle === true && !efforts.includes("none") && !efforts.includes("disabled");
    caps.efforts = canToggle ? ["disabled", ...efforts] : efforts;
    if (canToggle || efforts.includes("none"))
      caps.effortOffPatch = { reasoning_effort: "none" };
  }
  if (Array.isArray(inputs))
    caps.vision = inputs.some((m) => typeof m === "string" && m.startsWith("image"));
  return caps;
}
function matchedLocalCapabilitiesFor(base) {
  const override = FREE_ID_OVERRIDES[base];
  if (override !== undefined)
    return { reasoning: true, ...override };
  for (const entry of CAPABILITIES) {
    if (!entry.match.test(base))
      continue;
    if (!entry.vision && /(?:^|[-_])vl(?:$|[-_.])/i.test(base))
      return { ...entry, vision: true };
    return entry;
  }
  return null;
}
function localCapabilitiesFor(base) {
  return matchedLocalCapabilitiesFor(base) ?? { ...DEFAULT_CAPABILITY };
}
function capabilitiesFor(modelId, row) {
  const base = baseModelId(modelId);
  const fromWire = upstreamCapabilities(row);
  const local = localCapabilitiesFor(base);
  if (fromWire === null)
    return local;
  const merged = { ...local, ...fromWire };
  if (fromWire.contextWindow !== undefined && local.contextWindow !== undefined) {
    merged.contextWindow = Math.max(fromWire.contextWindow, local.contextWindow);
  }
  if (fromWire.maxOutput !== undefined && local.maxOutput !== undefined) {
    merged.maxOutput = Math.max(fromWire.maxOutput, local.maxOutput);
  }
  if (base === "deepseek-v4.1-flash-free" || base === "glm-5.3-flash-free") {
    merged.contextWindow = Math.min(local.contextWindow, fromWire.contextWindow ?? local.contextWindow);
    merged.maxOutput = Math.min(local.maxOutput, fromWire.maxOutput ?? local.maxOutput);
  }
  if (Array.isArray(local.efforts) && local.efforts.length > 0) {
    merged.efforts = [...local.efforts];
    merged.effortDefault = local.effortDefault;
    if (local.effortPatch !== undefined)
      merged.effortPatch = local.effortPatch;
    else
      delete merged.effortPatch;
    if (local.effortOffPatch !== undefined)
      merged.effortOffPatch = local.effortOffPatch;
    else
      delete merged.effortOffPatch;
  }
  return merged;
}
function isRegionSensitive(modelId) {
  const base = baseModelId(modelId);
  return REGION_SENSITIVE.some((pattern) => pattern.test(base));
}
function displayModelName(modelId) {
  const base = baseModelId(modelId);
  const known = DISPLAY_NAMES[base];
  if (known !== undefined)
    return known;
  return base.replace(/[-_.]+/g, " ").trim().split(" ").map((word) => /^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}
function capabilityTagsOf(entry) {
  const tags = [];
  const context = Number(entry.contextWindow);
  const maxOutput = Number(entry.maxOutput);
  const efforts = Array.isArray(entry.efforts) ? entry.efforts : [];
  if (Number.isFinite(context) && context >= 200000)
    tags.push("long-context");
  if (entry.vision === true)
    tags.push("vision");
  if (entry.reasoning === true && (efforts.length > 0 || entry.canDisableThinking === true))
    tags.push("reasoning");
  if (efforts.length >= 4)
    tags.push("thinking-levels");
  if (Number.isFinite(maxOutput) && maxOutput >= 65536)
    tags.push("long-output");
  return tags;
}
function buildCatalog(rows) {
  const seen = new Set;
  const entries = [];
  for (const raw of rows) {
    const row = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
    const id = String((row === null ? raw : row.id) ?? "").trim();
    if (id === "" || !isFreeLane(id))
      continue;
    const base = baseModelId(id);
    if (seen.has(base))
      continue;
    seen.add(base);
    const caps = capabilitiesFor(base, row);
    const entry = {
      id: base,
      name: displayModelName(base),
      wire: wireFor(base),
      vision: caps.vision === true,
      reasoning: caps.reasoning !== false,
      contextWindow: number(caps.contextWindow) ?? 131072,
      maxOutput: number(caps.maxOutput) ?? 32768,
      canDisableThinking: Array.isArray(caps.efforts) ? caps.efforts.includes("disabled") || caps.efforts.includes("none") : caps.canDisableThinking !== false,
      regionSensitive: isRegionSensitive(base),
      tags: [],
      ...Array.isArray(caps.efforts) && caps.efforts.length > 0 ? {
        efforts: [...caps.efforts],
        effortDefault: caps.effortDefault,
        ...caps.effortPatch === undefined ? {} : { effortPatch: caps.effortPatch },
        ...caps.effortOffPatch === undefined ? {} : { effortOffPatch: caps.effortOffPatch }
      } : {}
    };
    entry.tags = capabilityTagsOf(entry);
    entries.push(entry);
  }
  return entries;
}
function parseListing(payload, options = {}) {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : Array.isArray(payload) ? payload : [];
  const kept = rows.filter((row) => typeof row === "string" ? row !== "" : typeof row?.id === "string" && row.id !== "");
  return options.idsOnly ? kept.map((row) => typeof row === "string" ? row : row.id) : kept;
}
var KILO_BASE = (process.env.PI_KILO_BASE ?? "https://api.kilo.ai/api/gateway").replace(/\/+$/, "");
var KILO_EFFORT_PATCH = { reasoning: { effort: "$effort" } };
var KILO_EFFORT_OFF_PATCH = { reasoning: { enabled: false } };
var KILO_REASONING_MANDATORY = [/^stepfun\//, /^liquid\//, /^thinkingmachines\//];
var KILO_NO_DISABLE_IDS = new Set(["kilo-auto/free", "openrouter/free"]);
function kiloEffortMenuFor(row) {
  const params = Array.isArray(row?.supported_parameters) ? row.supported_parameters : [];
  if (!params.includes("reasoning"))
    return {};
  const id = String(row?.id ?? "");
  const canDisable = !KILO_REASONING_MANDATORY.some((pattern) => pattern.test(id)) && !KILO_NO_DISABLE_IDS.has(id);
  return {
    efforts: canDisable ? ["disabled", "low", "medium", "high"] : ["low", "medium", "high"],
    effortDefault: "high",
    effortPatch: KILO_EFFORT_PATCH,
    ...canDisable ? { effortOffPatch: KILO_EFFORT_OFF_PATCH } : {},
    canDisableThinking: canDisable
  };
}
function kiloDisplayName(id, upstreamName) {
  const raw = typeof upstreamName === "string" && upstreamName.trim() !== "" ? upstreamName.trim() : id.split("/").pop() ?? id;
  const bare = raw.replace(/^[^:]{1,40}:\s+/, "").replace(/\s*\(free\)\s*$/i, "").trim();
  const pretty = bare !== "" ? bare : (id.split("/").pop() ?? id).replace(/[-_.]+/g, " ").trim().split(" ").map((word) => /^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
  return pretty;
}
function buildKiloCatalog(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const out = [];
  const seen = new Set;
  for (const row of rows) {
    if (!row || row.isFree !== true)
      continue;
    const id = String(row.id ?? "").trim();
    if (id === "" || seen.has(id))
      continue;
    seen.add(id);
    const arch = row.architecture ?? {};
    const modalities = Array.isArray(arch.input_modalities) ? arch.input_modalities : [];
    const menu = kiloEffortMenuFor(row);
    const entry = {
      id,
      name: kiloDisplayName(id, row.name),
      contextWindow: number(row.context_length) || number(row.top_provider?.context_length) || 131072,
      maxOutput: number(row.top_provider?.max_completion_tokens) || 32768,
      vision: modalities.includes("image"),
      reasoning: true,
      canDisableThinking: menu.canDisableThinking === true,
      tags: [],
      ...menu.efforts === undefined ? {} : {
        efforts: [...menu.efforts],
        effortDefault: menu.effortDefault,
        effortPatch: menu.effortPatch,
        ...menu.effortOffPatch === undefined ? {} : { effortOffPatch: menu.effortOffPatch }
      }
    };
    entry.tags = capabilityTagsOf(entry);
    out.push(entry);
  }
  return out;
}

// effort.ts
var MIN_BUDGET = 512;
var ALWAYS_THINKING_FACTOR = 2;
var LADDER = {
  minimal: 2048,
  low: 2048,
  medium: 8192,
  high: 8192
};
var PI_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
function thinkingLevelMapFor(efforts) {
  if (!Array.isArray(efforts) || efforts.length === 0)
    return;
  const declared = new Set(efforts);
  const map = {};
  map.off = declared.has("disabled") || declared.has("none") ? "none" : null;
  for (const level of PI_LEVELS) {
    if (level === "off")
      continue;
    map[level] = declared.has(level) ? level : null;
  }
  return map;
}
function effortForLevel(level, efforts) {
  const map = thinkingLevelMapFor(efforts);
  if (map === undefined)
    return;
  if (level === undefined || level === "off")
    return typeof map.off === "string" ? map.off : undefined;
  const start = PI_LEVELS.indexOf(level);
  for (let i = start;i < PI_LEVELS.length; i += 1) {
    const mapped = map[PI_LEVELS[i]];
    if (typeof mapped === "string")
      return mapped;
  }
  for (let i = start - 1;i >= 0; i -= 1) {
    const mapped = map[PI_LEVELS[i]];
    if (typeof mapped === "string")
      return mapped;
  }
  return;
}
function budgetFor(level, maxOutput, canDisableThinking, hasMenu = false, requested) {
  const requestedCap = typeof requested === "number" && Number.isFinite(requested) && requested > 0 ? requested : Number.POSITIVE_INFINITY;
  const capacity = Math.max(MIN_BUDGET, Math.trunc(Math.min(maxOutput > 0 ? maxOutput : 32768, requestedCap)));
  if (hasMenu)
    return capacity;
  const rung = LADDER[level === "off" || level === undefined ? "minimal" : level];
  if (rung === undefined)
    return capacity;
  const ceiling = canDisableThinking ? rung : rung * ALWAYS_THINKING_FACTOR;
  return Math.max(MIN_BUDGET, Math.min(ceiling, capacity));
}
function normalizeLevel(value) {
  if (typeof value !== "string")
    return;
  const lower = value.trim().toLowerCase();
  if (lower === "light")
    return "low";
  if (lower === "balanced")
    return "medium";
  if (lower === "deep")
    return "max";
  if (lower === "none" || lower === "off" || lower === "disabled")
    return "minimal";
  const known = ["minimal", "low", "medium", "high", "xhigh", "max"];
  return known.includes(lower) ? lower : undefined;
}

// image.ts
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
var MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp"
};
var MAX_BYTES = 20 * 1024 * 1024;
function imagePartFor(path) {
  const mime = MIME[extname(path).toLowerCase()];
  if (mime === undefined) {
    throw new Error(`unsupported image type: ${path} (use png, jpg, jpeg, webp, gif, or bmp)`);
  }
  const size = statSync(path).size;
  if (size === 0)
    throw new Error(`image is empty: ${path}`);
  if (size > MAX_BYTES)
    throw new Error(`image is larger than 20 MB: ${path}`);
  const data = readFileSync(path).toString("base64");
  return { type: "image_url", image_url: { url: `data:${mime};base64,${data}` } };
}

// probe.ts
var STATE = {
  available: "available",
  regionBlocked: "region-blocked",
  unavailable: "unavailable",
  throttled: "throttled",
  unknown: "unknown"
};
var PING_PROMPT = "ping";
var ROUTING_REFUSAL_STATUS = new Set([400, 404, 422]);
function pingBody(modelId, wire) {
  const body = wire === "responses" ? {
    model: modelId,
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: PING_PROMPT }] }],
    stream: true,
    store: false,
    max_output_tokens: 16
  } : { model: modelId, messages: [{ role: "user", content: PING_PROMPT }], stream: true, max_tokens: 16 };
  applyFingerprint(body, wire);
  return body;
}
async function probeModel(modelId, options = {}) {
  const started = Date.now();
  const wire = wireFor(modelId);
  const session = sessionForConversation("probe:our-free-model:" + modelId);
  const controller = new AbortController;
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 45000);
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  let firstDelta;
  let streamError;
  try {
    const response = await fetch(`${ZEN_BASE}${endpointFor(modelId)}`, {
      method: "POST",
      headers: {
        ...zenHeaders(session, mintRequestId()),
        "content-type": "application/json",
        accept: "text/event-stream"
      },
      body: JSON.stringify(pingBody(modelId, wire)),
      signal: controller.signal
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return { state: stateOfStatus(response.status, text), detail: text.slice(0, 200), latencyMs: Date.now() - started, at: Date.now() };
    }
    const reader = response.body?.getReader();
    if (!reader)
      return { state: STATE.unknown, detail: "no response body", latencyMs: Date.now() - started, at: Date.now() };
    const decoder = new TextDecoder;
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done)
        break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(`
`);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const payload = line.startsWith("data:") ? line.slice(5).trim() : "";
        if (payload === "" || payload === "[DONE]")
          continue;
        if (streamError === undefined && /"(?:type"\s*:\s*"error"|"error"\s*:)/.test(payload)) {
          try {
            const parsed = JSON.parse(payload);
            const failure = parsed?.error ?? (parsed?.type === "error" ? parsed : undefined);
            if (failure !== undefined && failure !== null) {
              streamError = typeof failure.message === "string" ? failure.message : "upstream error";
              continue;
            }
          } catch {}
        }
        if (firstDelta !== undefined)
          continue;
        if (/"(delta|content|text|output_item)"|response\.(output_item|output_text|function_call)/.test(payload))
          firstDelta = Date.now();
      }
      if (streamError !== undefined)
        break;
    }
    if (streamError !== undefined) {
      return { state: STATE.unknown, detail: streamError.slice(0, 200), latencyMs: Date.now() - started, at: Date.now() };
    }
    if (firstDelta === undefined) {
      return { state: STATE.unknown, detail: "stream ended without a single delta", latencyMs: Date.now() - started, at: Date.now() };
    }
    return {
      state: STATE.available,
      latencyMs: Date.now() - started,
      ttftMs: firstDelta === undefined ? undefined : firstDelta - started,
      at: Date.now()
    };
  } catch (error) {
    return {
      state: error?.name === "AbortError" ? STATE.unknown : STATE.unknown,
      detail: String(error?.message ?? error).slice(0, 200),
      latencyMs: Date.now() - started,
      at: Date.now()
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
async function probeCatalog(models, options = {}, onResult = () => {}, concurrency = 2) {
  const results = {};
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, models.length)) }, async () => {
    while (cursor < models.length) {
      const index = cursor++;
      const model = models[index];
      const result = await probeModel(model.id, options);
      results[model.id] = result;
      onResult(model.id, result);
    }
  });
  await Promise.all(workers);
  return results;
}
function stateOfStatus(status, body) {
  const flat = String(body ?? "").toLowerCase();
  if (/region|not available in your country/.test(flat))
    return STATE.regionBlocked;
  if (/freetiererror|only be used from within/.test(flat))
    return STATE.unknown;
  if (status === 429 || /usage limit|rate limit/.test(flat))
    return STATE.throttled;
  if (/"type"\s*:\s*"server_error"/.test(flat))
    return STATE.unknown;
  const gatewayTrouble = Number.isInteger(status) && status >= 500;
  const named = !gatewayTrouble && /unavailable|not supported|no such model|unknown model|invalid model/.test(flat);
  if (named)
    return STATE.unavailable;
  if (Number.isInteger(status) && ROUTING_REFUSAL_STATUS.has(status))
    return STATE.unavailable;
  return STATE.unknown;
}

// snapshot.ts
import { mkdirSync, readFileSync as readFileSync2, writeFileSync } from "node:fs";
import { dirname } from "node:path";
function loadSnapshot(path) {
  try {
    const saved = JSON.parse(readFileSync2(path, "utf8"));
    return {
      zen: Array.isArray(saved.zen) ? saved.zen : [],
      kilo: Array.isArray(saved.kilo) ? saved.kilo : [],
      verdicts: saved.verdicts && typeof saved.verdicts === "object" ? saved.verdicts : {},
      at: saved.at
    };
  } catch {
    return;
  }
}
function saveSnapshot(path, snapshot) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ ...snapshot, at: Date.now() }));
  } catch {}
}

// cli.ts
function argList(value) {
  if (value === undefined || typeof value === "boolean")
    return [];
  return Array.isArray(value) ? value : [value];
}
var CACHE = process.env.FREE_MODELS_CACHE ?? join(homedir(), ".cache", "free-models", "catalog.json");
var TIMEOUT_MS = Number(process.env.FREE_MODELS_TIMEOUT_MS ?? 20000);
function readCache() {
  const saved = loadSnapshot(CACHE);
  return { zen: saved?.zen ?? [], kilo: saved?.kilo ?? [] };
}
function writeCache(cache) {
  saveSnapshot(CACHE, { zen: cache.zen, kilo: cache.kilo, verdicts: {} });
}
async function fetchZen() {
  const response = await fetch(`${ZEN_BASE}/zen/v1/models`, {
    headers: { ...zenHeaders(sessionForConversation("cli:listing"), mintRequestId()), accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!response.ok)
    throw new Error(`zen listing HTTP ${response.status}`);
  return buildCatalog(parseListing(await response.json()));
}
async function fetchKilo() {
  const response = await fetch(`${KILO_BASE}/models`, {
    headers: { accept: "application/json", "user-agent": "pi-free-models" },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (!response.ok)
    throw new Error(`kilo listing HTTP ${response.status}`);
  return buildKiloCatalog(await response.json());
}
async function catalogs(provider, offline) {
  const cached = readCache();
  const needZen = provider === "all" || provider === "zen";
  const needKilo = provider === "all" || provider === "kilo";
  if (offline)
    return cached;
  const next = { zen: cached.zen, kilo: cached.kilo };
  try {
    if (needZen)
      next.zen = await fetchZen();
    if (needKilo)
      next.kilo = await fetchKilo();
    writeCache(next);
    return next;
  } catch (error) {
    const hasFallback = needZen && next.zen.length > 0 || needKilo && next.kilo.length > 0;
    if (hasFallback) {
      process.stderr.write(`warning: listing failed (${messageOf(error)}), using cache ${CACHE}
`);
      return next;
    }
    throw error;
  }
}
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
function fmtTokens(value) {
  if (!Number.isFinite(value) || value <= 0)
    return "?";
  if (value >= 1048576)
    return `${(value / 1048576).toFixed(1)}M`;
  return `${Math.round(value / 1024)}K`;
}
function printTable(rows) {
  const header = ["provider", "model", "context", "max-out", "input", "effort"];
  const widths = [8, 52, 8, 8, 6, 24];
  const line = (cells) => cells.map((cell, i) => cell.padEnd(widths[i])).join("  ");
  process.stdout.write(`${line(header)}
`);
  for (const { provider, entry } of rows) {
    const effort = entry.efforts?.length ? entry.efforts.join("/") : "token-ladder";
    process.stdout.write(`${line([
      provider,
      entry.id,
      fmtTokens(entry.contextWindow),
      fmtTokens(entry.maxOutput),
      entry.vision ? "text+img" : "text",
      effort
    ])}
`);
  }
}
async function commandList(args) {
  const provider = String(args.provider ?? "all") ?? "all";
  const data = await catalogs(provider, args.offline === true);
  if (args.json === true) {
    const payload = provider === "zen" ? { zen: data.zen } : provider === "kilo" ? { kilo: data.kilo } : { zen: data.zen, kilo: data.kilo };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}
`);
    return;
  }
  const rows = [
    ...provider === "kilo" ? [] : data.zen.map((entry) => ({ provider: "zen", entry })),
    ...provider === "zen" ? [] : data.kilo.map((entry) => ({ provider: "kilo", entry }))
  ];
  if (rows.length === 0) {
    process.stderr.write(`no models found
`);
    return;
  }
  printTable(rows);
}
async function commandProbe(args, rest) {
  const provider = String(args.provider ?? "zen") ?? "zen";
  let ids = rest;
  if (ids.length === 0) {
    const data = await catalogs(provider, false);
    ids = provider === "zen" ? data.zen.map((entry) => entry.id) : data.kilo.map((entry) => entry.id);
  }
  const results = {};
  if (provider === "zen") {
    await probeCatalog(ids.map((id) => ({ id })), { timeoutMs: 12000 }, (id, result) => {
      results[id] = { state: result.state, detail: result.detail, latencyMs: result.latencyMs };
    }, 2);
  } else {
    const queue = [...ids];
    await Promise.all(Array.from({ length: Math.min(2, queue.length) }, async () => {
      while (queue.length > 0) {
        const id = queue.shift();
        results[id] = await probeKilo(id);
      }
    }));
  }
  if (args.json === true) {
    process.stdout.write(`${JSON.stringify(results, null, 2)}
`);
    return;
  }
  for (const [id, result] of Object.entries(results)) {
    process.stdout.write(`${id.padEnd(52)} ${result.state.padEnd(15)} ${result.detail ?? ""}
`);
  }
}
async function probeKilo(id) {
  const started = Date.now();
  try {
    const response = await fetch(`${KILO_BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream", "user-agent": "pi-free-models" },
      body: JSON.stringify({
        model: id,
        messages: [{ role: "user", content: "ping" }],
        stream: true,
        max_tokens: 32
      }),
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return { state: stateOfKilo(response.status, body), detail: body.slice(0, 200), latencyMs: Date.now() - started };
    }
    const text = await response.text();
    return /^data:\s*\{/m.test(text) ? { state: STATE.available, latencyMs: Date.now() - started } : { state: STATE.unknown, detail: "stream ended without data", latencyMs: Date.now() - started };
  } catch (error) {
    return { state: STATE.unknown, detail: messageOf(error).slice(0, 200), latencyMs: Date.now() - started };
  }
}
function stateOfKilo(status, body) {
  const flat = body.toLowerCase();
  if (status === 429 || /rate limit|usage limit/.test(flat))
    return STATE.throttled;
  if (status === 404 || /not found|no such model|invalid model/.test(flat))
    return STATE.unavailable;
  return STATE.unknown;
}
function splitModel(raw, providerFlag) {
  const explicit = providerFlag ?? "";
  if (explicit === "zen" || explicit === "kilo")
    return { provider: explicit, id: raw.replace(/^(zen|kilo):/, "") };
  if (raw.startsWith("zen:"))
    return { provider: "zen", id: raw.slice(4) };
  if (raw.startsWith("kilo:"))
    return { provider: "kilo", id: raw.slice(5) };
  if (raw.includes("/"))
    return { provider: "kilo", id: raw };
  return { provider: "zen", id: raw };
}
function findEntry(provider, id, data) {
  if (provider === "zen") {
    const base = baseModelId(id);
    return data.zen.find((entry) => entry.id === base);
  }
  return data.kilo.find((entry) => entry.id === id);
}
async function commandChat(args) {
  const rawModel = String(args.model ?? "");
  const prompt = String(args.prompt ?? "");
  const images = argList(args.image);
  if (rawModel === "")
    throw new Error("chat needs --model");
  if (prompt === "" && images.length === 0)
    throw new Error("chat needs --prompt or --image");
  const { provider, id } = splitModel(rawModel, args.provider ? String(args.provider) : undefined);
  let entry;
  try {
    entry = findEntry(provider, id, await catalogs(provider, false));
  } catch (error) {
    process.stderr.write(`warning: listing failed (${messageOf(error)}); using conservative defaults
`);
  }
  if (entry === undefined)
    process.stderr.write(`warning: ${id} not in current listing; using conservative defaults
`);
  if (images.length > 0 && entry !== undefined && !entry.vision) {
    process.stderr.write(`warning: ${id} is not listed as vision-capable; the image may be ignored or rejected
`);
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
    showThinking: args["show-thinking"] === true
  });
}
async function chat(options) {
  const rawThinking = options.thinking?.trim().toLowerCase();
  const isOff = rawThinking === undefined || rawThinking === "" || rawThinking === "off" || rawThinking === "none" || rawThinking === "disabled";
  const level = isOff ? undefined : normalizeLevel(rawThinking) ?? "medium";
  const efforts = options.entry?.efforts;
  const hasMenu = Array.isArray(efforts) && efforts.length > 0;
  const canDisableThinking = options.entry?.canDisableThinking !== false;
  const maxOutput = options.entry?.maxOutput ?? 32768;
  const budget = budgetFor(level, maxOutput, canDisableThinking, hasMenu, options.maxTokens);
  const messages = [];
  if (options.system !== undefined && options.system !== "")
    messages.push({ role: "system", content: options.system });
  const userContent = options.images.length > 0 ? [
    ...options.prompt === "" ? [] : [{ type: "text", text: options.prompt }],
    ...options.images.map((path) => imagePartFor(path))
  ] : options.prompt;
  messages.push({ role: "user", content: userContent });
  const body = {
    model: options.id,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: budget
  };
  const effort = effortForLevel(level, efforts);
  if (options.provider === "kilo") {
    if (hasMenu) {
      if (level === undefined && canDisableThinking)
        body.reasoning = { enabled: false };
      else if (effort !== undefined && effort !== "none")
        body.reasoning = { effort };
    }
  } else if (effort !== undefined) {
    body.reasoning_effort = effort;
  }
  if (options.provider === "zen") {
    const wire = wireFor(options.id);
    if (wire !== "chat")
      throw new Error(`${options.id} uses the ${wire} wire; this CLI currently speaks chat only`);
    applyFingerprint(body, "chat");
  }
  const session = sessionForConversation(`cli:${options.session}`);
  const headers = {
    "content-type": "application/json",
    accept: "text/event-stream"
  };
  if (options.provider === "zen")
    Object.assign(headers, zenHeaders(session, mintRequestId()));
  else
    headers["user-agent"] = "pi-free-models";
  const url = options.provider === "zen" ? `${ZEN_BASE}/zen/v1/chat/completions` : `${KILO_BASE}/chat/completions`;
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS * 6)
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`${response.status} ${detail.slice(0, 500)}`);
  }
  const result = await readStream(response, options);
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ provider: options.provider, model: options.id, text: result.text, thinking: result.thinking, usage: result.usage }, null, 2)}
`);
  } else if (result.text !== "" && !result.text.endsWith(`
`)) {
    process.stdout.write(`
`);
  }
}
async function readStream(response, options) {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const data = await response.json();
    const text = String(data?.choices?.[0]?.message?.content ?? "");
    if (!options.json)
      process.stdout.write(text);
    return { text, thinking: "", usage: data?.usage };
  }
  const reader = response.body?.getReader();
  if (!reader)
    throw new Error("response has no body");
  const decoder = new TextDecoder;
  let buffer = "";
  let text = "";
  let thinking = "";
  let usage;
  while (true) {
    const { done, value } = await reader.read();
    if (done)
      break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(`
`);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const payload = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (payload === "" || payload === "[DONE]")
        continue;
      let chunk;
      try {
        chunk = JSON.parse(payload);
      } catch {
        continue;
      }
      const failure = chunk?.error ?? (chunk?.type === "error" ? chunk : undefined);
      if (failure)
        throw new Error(String(failure.message ?? "upstream error"));
      const delta = chunk?.choices?.[0]?.delta ?? {};
      const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content : typeof delta.reasoning === "string" ? delta.reasoning : "";
      if (reasoning !== "") {
        thinking += reasoning;
        if (options.showThinking && !options.json)
          process.stderr.write(reasoning);
      }
      if (typeof delta.content === "string" && delta.content !== "") {
        text += delta.content;
        if (!options.json)
          process.stdout.write(delta.content);
      }
      if (chunk?.usage)
        usage = chunk.usage;
    }
  }
  return { text, thinking, usage };
}
function usage() {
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
async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    process.stdout.write(usage());
    return;
  }
  const command = argv.shift();
  const rest = [];
  const args = {};
  const repeatable = new Set(["image"]);
  for (let i = 0;i < argv.length; i += 1) {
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
  if (command === "list")
    return commandList(args);
  if (command === "probe")
    return commandProbe(args, rest);
  if (command === "chat")
    return commandChat(args);
  throw new Error(`unknown command: ${command}`);
}
main().catch((error) => {
  process.stderr.write(`error: ${messageOf(error)}
`);
  process.exitCode = 1;
});
