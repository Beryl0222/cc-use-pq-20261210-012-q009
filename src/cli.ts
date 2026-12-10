import { parseArgs } from "node:util";
import { compare, issue, preview, trace, verify } from "./archive.js";
import { auditBundle, issueBundle, verifyBundle } from "./bundle.js";
import { explain } from "./catalogue-diff.js";
import { desk } from "./copydesk.js";
import { correctionDesk } from "./errata.js";
import { compareExhibits, issueExhibit, verifyExhibit } from "./exhibit-record.js";
import { exhibition } from "./exhibition.js";
import { checkPages } from "./page-proof.js";
import { withdrawalDesk } from "./withdrawal.js";
import { identifier } from "./catalogue.js";
import { minute } from "./edition.js";

const catalogue = ["manifest", "catalogue", "width"];
const commands: Record<string, string[]> = {
  "issue-exhibit": ["report", "proofs", "assets", "plan", "cutoff", "output", "withdrawals"],
  "verify-exhibit": ["report", "proofs", "assets", "plan", "exhibit", "withdrawals"],
  "compare-exhibits": ["before", "after"],
  withdrawal: ["report", "manifest", "withdrawals", "cutoff"],
  errata: ["report", "manifest", "notices", "cutoff"], exhibit: ["report", "proofs", "assets", "plan", "cutoff", "withdrawals"],
  "check-pages": ["report", "proofs", "cutoff", "manifest", "withdrawals"], desk: ["report", "article"], explain: ["before", "after"],
  bundle: ["report", "assets", "budget", "output"], "verify-bundle": ["report", "assets", "bundle"],
  preview: [...catalogue, "cutoff"], issue: [...catalogue, "cutoff", "output"],
  verify: [...catalogue, "report"], trace: ["report", "manifest", "article"], compare: ["before", "after"],
};

async function main(argv: string[]) {
  const [command, ...remaining] = argv;
  if (command === "--help" && remaining.length === 0) {
    return Object.entries(commands).map(([k, v]) => k + " " + v.map(x => "--" + x).join(" ")).join("\n");
  }
  if (!Object.hasOwn(commands, command)) throw new Error("unrecognized command");
  const options = Object.fromEntries(commands[command].map(name => [name, { type: "string" as const }]));
  const parsed = parseArgs({ args: remaining, options, tokens: true, allowPositionals: false, strict: true });
  const named = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    if (named.has(token.name)) throw new Error("repeated option --" + token.name);
    named.add(token.name);
  }
  const get = (name: string) => {
    const value = parsed.values[name];
    if (!value) throw new Error("missing --" + name);
    return value;
  };
  if (command === "compare-exhibits") return compareExhibits(get("before"), get("after"));
  if (["exhibit", "issue-exhibit", "verify-exhibit"].includes(command)) {
    const inputs = { report: get("report"), proofs: get("proofs"), assets: get("assets"), plan: get("plan"),
      ...(parsed.values.withdrawals === undefined ? {} : { withdrawals: parsed.values.withdrawals }) };
    if (command === "verify-exhibit") return verifyExhibit(inputs, get("exhibit"));
    const cutoff = minute(get("cutoff"), "cutoff");
    if (command === "issue-exhibit") return issueExhibit(inputs, cutoff, get("output"));
    return exhibition(inputs.report, inputs.proofs, inputs.assets, inputs.plan, cutoff,
      { ...(inputs.withdrawals === undefined ? {} : { ledger: await withdrawalDesk(inputs.report, inputs.withdrawals, cutoff) }) });
  }
  if (command === "withdrawal") return withdrawalDesk(get("report"), get("withdrawals"),
    minute(get("cutoff"), "cutoff"), parsed.values.manifest);
  if (command === "errata") return correctionDesk(get("report"), get("manifest"),
    get("notices"), minute(get("cutoff"), "cutoff"));
  if (command === "check-pages") return checkPages(get("report"), get("proofs"), minute(get("cutoff"), "cutoff"),
    { ...(parsed.values.manifest === undefined ? {} : { manifest: parsed.values.manifest }),
      ...(parsed.values.withdrawals === undefined ? {} : { intake: parsed.values.withdrawals }) });
  if (command === "bundle") {
    const limit = minute(get("budget"), "byte budget");
    return parsed.values.output
      ? issueBundle(get("report"), get("assets"), limit, parsed.values.output)
      : auditBundle(get("report"), get("assets"), limit);
  }
  if (command === "verify-bundle") return verifyBundle(get("report"), get("assets"), get("bundle"));
  if (command === "desk") return desk(get("report"), parsed.values.article);
  if (command === "explain") return explain(get("before"), get("after"));
  if (command === "compare") return compare(get("before"), get("after"));
  if (command === "trace") return trace(get("report"), get("manifest"), identifier(get("article"), "article"));
  const source = { manifest: get("manifest"), catalogue: get("catalogue"),
    width: minute(parsed.values.width ?? "4096", "width") };
  if (command === "verify") return verify(source, get("report"));
  const cutoff = minute(get("cutoff"), "cutoff");
  if (command === "preview") return preview(source, cutoff);
  return issue(source, cutoff, get("output"));
}

main(process.argv.slice(2)).then(value => {
  process.stdout.write(typeof value === "string" ? value + "\n" : JSON.stringify(value) + "\n");
}).catch((err: Error) => {
  process.stderr.write(err.message + "\n");
  process.exitCode = 1;
});
