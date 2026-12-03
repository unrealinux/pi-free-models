---
name: free-models
description: Call free, no-key LLM endpoints (OpenCode Zen public lane and Kilo free pool) for one-off text or reasoning tasks, model comparison, or cheap offload. Use when the user asks to use, test, or compare free models, or when a task can run on a free model without API keys.
compatibility: Requires Node.js >=18 (or bun) and network access to opencode.ai and api.kilo.ai.
license: MIT
---

# Free models

This skill wraps two no-credential providers:

- `zen` — OpenCode Zen public lane (`Bearer public` plus desktop fingerprint headers)
- `kilo` — Kilo AI free pool (no credentials; prompts may be logged upstream)

It is a **tool**, not a replacement for the agent's own model. The agent's main loop keeps its configured model; this skill lets it call a free model for a single task.

## Commands

Run from this skill directory:

```bash
# Current roster. Always do this first: ids and capabilities change weekly.
node scripts/free-models.mjs list
node scripts/free-models.mjs list --provider kilo --json

# Availability verdicts (zen only; kilo is checked with a small chat ping).
node scripts/free-models.mjs probe --provider zen --json
node scripts/free-models.mjs probe deepseek-v4.1-flash-free --provider zen

# One-shot chat. stdout is the answer; stderr is warnings/thinking.
node scripts/free-models.mjs chat --model zen:deepseek-v4.1-flash-free --prompt "Explain QUIC in one sentence" --json
node scripts/free-models.mjs chat --model kilo:nvidia/nemotron-3.5-lightning:free --prompt "hi"

# Vision. Check `list` for models whose input column says text+img.
node scripts/free-models.mjs chat --model kilo:nvidia/nemotron-3.5-super-vl:free \
  --prompt "Describe this image" --image ./photo.png --json
```

`--image` can be repeated for multiple images in one message.

## Options

| Option | Meaning |
|---|---|
| `--image <path>` | Attach an image (repeatable). PNG, JPEG, WebP, GIF, BMP; max 20 MB each |
| `--thinking <level>` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (default `medium`) |
| `--max-tokens <n>` | Override the generation ceiling |
| `--session <name>` | Quota window. Reuse one name for a conversation; use a new name for a fresh window |
| `--system <text>` | System prompt |
| `--json` | Structured output: `{provider, model, text, thinking, usage}` |
| `--show-thinking` | Stream reasoning deltas to stderr |
| `--offline` | `list` only: use the local cache instead of the network |

Model ids:

- Zen: `zen:deepseek-v4.1-flash-free` or the bare id
- Kilo: `kilo:nvidia/nemotron-3.5-lightning:free` or the raw id (it contains `/`)

If `node` is too old, run the same script with `bun`.

## Rules

1. **List first.** The roster changes; an id from last week may be gone.
2. **Prefer Kilo for reliability.** Zen frequently answers `429`, `503`, or a stream with no content.
3. **On `429` / `throttled`, wait or switch model.** Do not retry in a tight loop; quota is per upstream session.
4. **Use `--json` when parsing.** Plain mode writes only the answer to stdout.
5. **Never send secrets.** Kilo's free pool may record prompts and use them to improve its service.
6. **Chat wire only.** Zen models on the `responses` or `messages` wire are rejected by this CLI; pick a chat model from `list`.

## Choosing a model

- Long context or long output: `kilo:scaledown/toolcall:free`, `kilo:baidu/ernie-5.5-flash-preview:free`
- Vision: `kilo:nvidia/nemotron-3.5-super-vl:free`, `kilo:nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` (pass `--image`)
- Strong reasoning: `zen:deepseek-v4.1-flash-free`, `kilo:nvidia/nemotron-3-ultra-550b-a55b:free`
- Fast and small: `kilo:liquid/lfm-3-1.7b:free`, `kilo:nvidia/nemotron-3.5-lightning:free`
- Unknown provider support: `kilo:openrouter/free` or `kilo:kilo-auto/free`

## Reporting results

When the task matters, report which model answered and whether it was throttled. Free models can silently fall back or return empty content; do not treat an empty answer as a real result.
