// Looks for personal or machine details in every file Git would commit: absolute home paths,
// the current account name, private IP addresses, and e-mail addresses. Binaries are scanned
// by their printable strings; .aar, .jar, .apk and .zip are scanned entry by entry.
//   node tools/scan-private.mjs            exit 1 when anything is found
// Extra words to look for (other machines' account names, host names) go in tools/paths.json
// as "privateTerms": ["..."]; that file is not committed.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const paths = join(root, "tools/paths.json");
const extra = existsSync(paths) ? JSON.parse(readFileSync(paths, "utf8")).privateTerms ?? [] : [];
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// CI runners use shared account names such as "runner", which are ordinary words in this code.
const ciAccounts = new Set(["runner", "runneradmin", "builder"]);
const terms = [...new Set([userInfo().username, basename(homedir()), ...extra])]
  .filter((t) => t.length >= 3 && !ciAccounts.has(t.toLowerCase()));
// This checkout and the Cargo home, in both slash styles: build tools like to embed them.
const cargoHome = process.env.CARGO_HOME ?? join(homedir(), ".cargo");
const localPaths = [...new Set([root, cargoHome].flatMap((p) => [p.replaceAll("\\", "/"), p.replaceAll("/", "\\")]))];

const patterns = [
  ["home path", /[A-Za-z]:[\\/]Users[\\/](?!Public\b|Default\b|runner\b|<)[\w.-]+/],
  ["home path", /\/(?:Users|home)\/(?!runner\b|builder\b|<|\$)[\w.-]+\//],
  ...localPaths.map((p) => ["local path", new RegExp(escape(p), "i")]),
  ["private IP", /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/],
  ["e-mail", /\b[\w.+-]+@[\w-]+\.[\w.-]*[a-z]{2,}\b/i],
  ...terms.map((t) => ["account name", new RegExp(`\\b${escape(t)}\\b`, "i")]),
];
// Addresses that are part of the code on purpose.
const allowed = [/noreply@/i, /@(?:example|users\.noreply\.github)\.com/i, /git@github\.com/i];
// The copyright holder's name is meant to be there.
const allowedKinds = { LICENSE: ["account name"] };

function strings(buf) {
  const out = []; let cur = "";
  for (const b of buf) {
    if (b >= 0x20 && b < 0x7f) cur += String.fromCharCode(b);
    else { if (cur.length >= 6) out.push(cur); cur = ""; }
  }
  if (cur.length >= 6) out.push(cur);
  return out.concat(buf.toString("utf16le").match(/[\x20-\x7e]{6,}/g) ?? []);
}

const isText = (buf) => !buf.subarray(0, 8000).includes(0);
const archive = /\.(aar|jar|apk|zip)$/i;

function scan(name, buf) {
  const lines = isText(buf) ? buf.toString("utf8").split(/\r?\n/) : strings(buf);
  const hits = [];
  lines.forEach((line, i) => {
    for (const [kind, re] of patterns) {
      const m = line.match(re);
      if (m && !allowed.some((a) => a.test(m[0])) && !allowedKinds[name]?.includes(kind)) hits.push(`${kind}: ${m[0].slice(0, 80)}${isText(buf) ? ` (line ${i + 1})` : ""}`);
    }
  });
  return [...new Set(hits)].map((h) => `${name}  ${h}`);
}

const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0").filter(Boolean);
const found = [];
for (const f of files) {
  const full = join(root, f);
  if (!existsSync(full)) continue;
  if (archive.test(f)) {
    const list = execFileSync("unzip", ["-Z1", full], { encoding: "utf8" }).split(/\r?\n/).filter((e) => e && !e.endsWith("/"));
    for (const e of list) found.push(...scan(`${f}!${e}`, execFileSync("unzip", ["-p", full, e], { maxBuffer: 1 << 30 })));
  } else found.push(...scan(f, readFileSync(full)));
}
for (const line of found) console.log(line);
console.log(`${files.length} files scanned, ${found.length} findings`);
process.exit(found.length ? 1 : 0);
