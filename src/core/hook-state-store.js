import fs from "fs";
import path from "path";

/**
 * Reads per-session runtime telemetry written by hooks/hook-handler.mjs under state/hooks/*.json.
 */
export class HookStateStore {
  constructor(stateDir) {
    this.hooksDir = path.join(stateDir, "hooks");
    fs.mkdirSync(this.hooksDir, { recursive: true });
  }

  readAll() {
    const map = new Map();
    let entries = [];
    try {
      entries = fs.readdirSync(this.hooksDir, { withFileTypes: true });
    } catch {
      return map;
    }

    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      const fullPath = path.join(this.hooksDir, ent.name);
      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
        if (parsed && parsed.conversationId) {
          map.set(parsed.conversationId, parsed);
        }
      } catch {
        // ignore transient write race
      }
    }
    return map;
  }
}
