// bb-kilocode — locating the Kilo Code CLI.
//
// One resolution order, shared by the adapter that spawns `kilo acp` and by
// host.ts's health probe: an explicit `KILO_BIN` is honored exactly (a wrong
// path must fail loudly instead of silently running a different kilo), then
// the CLI's install directory, the XDG data directory, and finally PATH.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function isExecutable(candidate) {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * How to spawn the kilo CLI on this platform.
 *
 * Windows cannot exec the extensionless npm shim (a sh script), and Node
 * refuses to spawn a .cmd/.bat without a shell; a KILO_BIN pointing at a
 * real executable keeps spawning directly. Returns the file to spawn and
 * whether it needs a shell.
 *
 * @param {string} bin resolved kilo path
 * @returns {{ file: string, shell: boolean }}
 */
export function kiloSpawnTarget(bin) {
  if (process.platform !== "win32") return { file: bin, shell: false };
  const lower = bin.toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    return { file: bin, shell: true };
  }
  if (lower.endsWith(".exe") || !fs.existsSync(`${bin}.cmd`)) {
    return { file: bin, shell: false };
  }
  // The npm shim's sibling .cmd needs a shell; quote it in case the path
  // ever carries spaces, since a shell spawn joins command and unquoted.
  const file = bin.includes(" ") ? `"${bin}.cmd"` : `${bin}.cmd`;
  return { file, shell: true };
}

/**
 * Absolute path of the kilo CLI, or null when this machine has none.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [homedir]
 * @returns {string | null}
 */
export function resolveKiloBin(env = process.env, homedir = os.homedir()) {
  const override = (env.KILO_BIN || "").trim();
  // An explicit override is honored exactly: a wrong path must fail loudly
  // instead of silently running a different kilo than the operator named.
  if (override !== "") return isExecutable(override) ? override : null;
  const dataHome = (env.XDG_DATA_HOME || "").trim() || path.join(homedir, ".local", "share");
  const candidates = [
    path.join(homedir, ".kilo", "bin", "kilo"),
    path.join(dataHome, "kilo", "bin", "kilo"),
  ];
  for (const candidate of candidates) if (isExecutable(candidate)) return candidate;
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    if (dir === "") continue;
    const candidate = path.join(dir, "kilo");
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}
