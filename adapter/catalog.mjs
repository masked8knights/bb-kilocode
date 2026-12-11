// bb-kilocode — the Kilo model catalog as bb picker rows.
//
// `kilo models --verbose` prints one block per model: an id line, then the
// model's JSON — display name, description, cost, context limits and, when
// the model has reasoning knobs, a `variants` map keyed by effort name
// (low / medium / high / xhigh / max / none / thinking / …). This module
// turns that output into the rows host.ts answers `model/list` with, so the
// picker shows Kilo's real catalog instead of the five Kilo Auto presets.
//
// The model option values kilo's own `session/new` reports are exactly
// `kilo/<id>` for these ids, which is what the ACP bridge forwards to
// `session/set_config_option` — so a row id of `kilo/<id>` selects the model
// natively, and a reasoning level whose name matches a variant key is
// applied by the bridge as the session's thought-level config option.
//
// The spawn is slow (hundreds of models) and `model/list` must still answer
// when it fails, so rows are cached briefly and a failure returns null for
// the caller to fall back on.
import { spawn } from "node:child_process";

import { kiloSpawnTarget, resolveKiloBin } from "./kilo-bin.mjs";

/** BB reasoning levels we can advertise, in ladder order. */
const BB_REASONING_ORDER = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultracode",
  "max",
  "ultra",
];
const BB_REASONING = new Set(BB_REASONING_ORDER);

const EFFORT_DESCRIPTIONS = {
  none: "No extended thinking",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  ultracode: "Extra high plus multi-agent workflow",
  max: "Maximum",
  ultra: "Maximum with task delegation",
};

// Kilo Auto entries are routers, not models: their variants map is empty and
// the session runs at the gateway's default. They keep their hand-written
// descriptions and their single "provider default" effort.
const AUTO_DESCRIPTIONS = {
  "kilo-auto/free":
    "Kilo's automatic router on the free tier — runs without signing in.",
  "kilo-auto/balanced":
    "Automatic routing balanced across cost and capability.",
  "kilo-auto/frontier":
    "Automatic routing to Kilo's strongest available models.",
  "kilo-auto/efficient":
    "Automatic routing biased toward speed and low cost.",
  "kilo-auto/small": "Automatic routing to small, fast models.",
};
const AUTO_ORDER = [
  "kilo-auto/free",
  "kilo-auto/balanced",
  "kilo-auto/frontier",
  "kilo-auto/efficient",
  "kilo-auto/small",
];

/**
 * Parse `kilo models --verbose` output into its JSON model objects.
 *
 * Each block is an id line followed by a pretty-printed JSON object; blocks
 * are recovered by accumulating lines from the first `{` until the buffer
 * parses, which survives braces inside strings and nested objects alike.
 *
 * @param {string} text
 * @returns {Array<Record<string, any>>} the parsed model objects, catalog order
 */
export function parseVerboseCatalog(text) {
  const models = [];
  let buffer = null;
  const tryComplete = () => {
    try {
      const parsed = JSON.parse(buffer);
      if (parsed && typeof parsed === "object" && typeof parsed.id === "string") {
        models.push(parsed);
      }
      buffer = null;
    } catch {
      // not a complete object yet — keep accumulating
    }
  };
  for (const line of String(text).split(/\r?\n/)) {
    if (buffer === null) {
      if (line.trim().startsWith("{")) {
        buffer = line;
        tryComplete();
      }
      continue;
    }
    buffer += "\n" + line;
    tryComplete();
  }
  return models;
}

function firstLine(text) {
  const line = String(text ?? "").split("\n", 1)[0].trim();
  return line.length > 0 ? line : null;
}

function costLine(cost) {
  if (!cost || typeof cost !== "object") return null;
  const fmt = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return n >= 1 ? `$${Math.round(n)}/M` : `$${n.toFixed(2)}/M`;
  };
  const inCost = fmt(cost.input);
  const outCost = fmt(cost.output);
  if (inCost === null && outCost === null) return null;
  return `Costs ${inCost ?? "?"} in / ${outCost ?? "?"} out per million tokens.`;
}

/**
 * BB picker rows for the parsed catalog.
 *
 * @param {Array<Record<string, any>>} models parsed model objects
 * @returns {Array<Record<string, any>>} rows for the model/list result, Kilo Auto first
 */
export function pickerRows(models) {
  const autos = [];
  const others = [];
  for (const model of models) {
    if (!model || model.status !== "active" || typeof model.id !== "string") {
      continue;
    }
    const id = `kilo/${model.id}`;
    const isAuto = model.id.startsWith("kilo-auto");

    const variants =
      model.variants && typeof model.variants === "object"
        ? Object.keys(model.variants)
        : [];
    let efforts = variants
      .filter((key) => BB_REASONING.has(key))
      .sort(
        (a, b) => BB_REASONING_ORDER.indexOf(a) - BB_REASONING_ORDER.indexOf(b),
      )
      .map((key) => ({
        reasoningEffort: key,
        description: EFFORT_DESCRIPTIONS[key],
      }));
    let defaultEffort;
    if (efforts.length === 0) {
      // No BB-named variants (routers, image models, unknown keys): the
      // session runs at the gateway's default, so advertise exactly that.
      efforts = [{ reasoningEffort: "medium", description: "Provider default" }];
      defaultEffort = "medium";
    } else {
      for (const prefer of ["medium", "high", "low", "xhigh", "max"]) {
        if (efforts.some((e) => e.reasoningEffort === prefer)) {
          defaultEffort = prefer;
          break;
        }
      }
      defaultEffort ??= efforts[0].reasoningEffort;
    }

    const description = isAuto
      ? (AUTO_DESCRIPTIONS[model.id] ??
        firstLine(model.options?.description) ??
        "")
      : (firstLine(model.options?.description) ??
        costLine(model.cost) ??
        "");

    const row = {
      id,
      model: id,
      displayName: typeof model.name === "string" && model.name.length > 0 ? model.name : id,
      description,
      supportedReasoningEfforts: efforts,
      defaultReasoningEffort: defaultEffort,
      isDefault: id === "kilo/kilo-auto/free",
    };
    (isAuto ? autos : others).push(row);
  }
  autos.sort((a, b) => AUTO_ORDER.indexOf(a.id.slice(5)) - AUTO_ORDER.indexOf(b.id.slice(5)));
  return [...autos, ...others];
}

// ---------------------------------------------------------------------------
// cached fetch — one `kilo models --verbose` spawn per TTL, shared by every
// concurrent model/list that arrives while it runs.
// ---------------------------------------------------------------------------
const CACHE_TTL_MS = 10 * 60 * 1000;
const SPAWN_TIMEOUT_MS = 30_000;

let cache = { rows: null, at: 0 };
let pending = null;

function runKiloModels(bin, env) {
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish(null);
    }, SPAWN_TIMEOUT_MS);
    const target = kiloSpawnTarget(bin);
    const child = spawn(target.file, ["models", "--verbose"], {
      stdio: ["ignore", "pipe", "ignore"],
      env,
      shell: target.shell,
    });
    child.on("error", () => finish(null));
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.on("close", (code) => {
      finish(code === 0 && out.includes("{") ? out : null);
    });
  });
}

/**
 * The catalog as picker rows, or null when it could not be loaded.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<Array<object> | null>}
 */
export async function getPickerRows(env = process.env) {
  if (cache.rows !== null && Date.now() - cache.at < CACHE_TTL_MS) {
    return cache.rows;
  }
  if (pending === null) {
    pending = (async () => {
      try {
        const bin = resolveKiloBin(env);
        if (bin === null) return;
        const text = await runKiloModels(bin, env);
        if (text === null) return;
        const rows = pickerRows(parseVerboseCatalog(text));
        if (rows.length > 0) cache = { rows, at: Date.now() };
      } catch {
        // The catalog is an enhancement; any failure here keeps the caller's
        // fallback list in the picker instead of breaking model/list.
      } finally {
        pending = null;
      }
    })();
  }
  await pending;
  return cache.rows;
}
