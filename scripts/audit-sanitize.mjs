import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SKIP_DIRS = new Set(["node_modules", "state", ".git"]);
const SKIP_REL_PATHS = new Set(["tests/screenshots"]);

const ALLOWED_DEMO_UUIDS = new Set([
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
  "11111111-2222-3333-4444-555555555555",
  "22222222-3333-4444-5555-666666666666",
  "aaaaaaaa-1111-4111-8111-111111111111",
  "bbbbbbbb-2222-4222-8222-222222222222",
  "99999999-8888-4777-8666-555555555555"
]);

const STRUCTURAL_RULES = [
  { name: "windows_user_path", re: /[A-Za-z]:[\\/]Users[\\/]/ },
  { name: "non_system_drive_literal", re: /\b[EFGH]:[\\/]/ },
  { name: "personal_email", re: /\b[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com\b|example\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { name: "api_secret_sk", re: /\bsk-[A-Za-z0-9]{16,}\b/ },
  { name: "github_pat", re: /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ }
];

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildExtraRules() {
  const raw = process.env.AGY_EXTRA_FORBIDDEN || "";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((term, idx) => ({
      name: `extra_forbidden_${idx + 1}`,
      re: new RegExp(escapeRegExp(term), "i")
    }));
}

function collectFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(ROOT_DIR, full).replace(/\\/g, "/");
    if (SKIP_DIRS.has(entry.name) || SKIP_REL_PATHS.has(rel)) continue;
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (entry.isFile()) {
      out.push({ full, rel });
    }
  }
  return out;
}

function main() {
  const files = collectFiles(ROOT_DIR);
  const rules = [...STRUCTURAL_RULES, ...buildExtraRules()];
  const findings = [];

  for (const { full, rel } of files) {
    let text;
    try {
      text = fs.readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of rules) {
        if (rule.re.test(line)) {
          findings.push({ rel, line: i + 1, rule: rule.name, snippet: line.trim().slice(0, 140) });
        }
      }
      const uuids = line.match(UUID_RE);
      if (uuids) {
        for (const uuid of uuids) {
          if (!ALLOWED_DEMO_UUIDS.has(uuid.toLowerCase())) {
            findings.push({ rel, line: i + 1, rule: "non_synthetic_uuid", snippet: line.trim().slice(0, 140) });
          }
        }
      }
    }
  }

  if (findings.length > 0) {
    console.error(`FAIL sanitize audit: ${findings.length} finding(s)`);
    for (const f of findings) {
      console.error(`  ${f.rel}:${f.line} [${f.rule}] ${f.snippet}`);
    }
    process.exit(1);
  }

  console.log(`PASS sanitize audit (0 findings across ${files.length} files)`);
}

main();
