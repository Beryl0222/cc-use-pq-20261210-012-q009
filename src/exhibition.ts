import { digest, readReport } from "./archive.js";
import { fields, identifier, integer, order, rows } from "./catalogue.js";
import { checkPages } from "./page-proof.js";
import { auditBundle } from "./bundle.js";
import { jsonInput } from "./inputs.js";

interface Route {
  id: string;
  pages: number[];
  required: boolean;
  panels: { page: number; panel: string }[];
}
interface Request {
  programme: string;
  budget: number;
  routes: Route[];
}
type Audit = Awaited<ReturnType<typeof checkPages>>;
type Assets = Awaited<ReturnType<typeof auditBundle>>;
type Panel = Audit["pages"][number]["panels"][number];

async function request(path: string): Promise<Request> {
  const data = fields(await jsonInput(path), ["schema", "programme", "routes", "budget"], "exhibit request");
  if (data.schema !== "gazette-exhibit/1") throw new Error("invalid exhibit request version");
  const routes = rows(data.routes, 800, item => {
    const raw = fields(item, ["id", "pages", "required", "panels"], "route");
    const pages = rows(raw.pages, 500, page => integer(page, "page", 1, 50_000));
    if (typeof raw.required !== "boolean" || !pages.length || new Set(pages).size !== pages.length) {
      throw new Error("invalid route plan");
    }
    const membership = new Set(pages);
    const panels = raw.panels === undefined ? [] : rows(raw.panels, 20_000, value => {
      const panel = fields(value, ["page", "panel"], "required panel");
      const page = integer(panel.page, "page", 1, 50_000);
      if (!membership.has(page)) throw new Error("required panel must be on the route");
      return { page, panel: identifier(panel.panel, "panel") };
    });
    if (new Set(panels.map(({ page, panel }) => page + "/" + panel)).size !== panels.length) {
      throw new Error("duplicate required panel");
    }
    return { id: identifier(raw.id, "route"), pages, required: raw.required, panels };
  });
  if (!routes.length || new Set(routes.map(row => row.id)).size !== routes.length) throw new Error("invalid routes");
  return { programme: identifier(data.programme, "programme"), routes,
    budget: integer(data.budget, "asset budget", 0, 512 * 1024 * 1024) };
}

function priority(a: Route, b: Route) {
  return Number(b.required) - Number(a.required) || order(a.id, b.id);
}

function context(audit: Audit, assets: Assets) {
  const verified = new Map(assets.available.map(row => [row.medium, row]));
  const deferred = new Map(assets.deferred.map(row => [row.medium, row.reason]));
  const pages = new Map<number, Panel[]>();
  for (const item of audit.pages) pages.set(item.page, item.panels);
  return { verified, deferred, pages };
}

export async function exhibition(report: string, proofs: string, inventory: string, plan: string, cutoff: number) {
  const { programme, budget, routes } = await request(plan);
  const [issued, audit, assets] = await Promise.all([
    readReport(report), checkPages(report, proofs, cutoff), auditBundle(report, inventory, 512 * 1024 * 1024),
  ]);
  const { verified, deferred, pages } = context(audit, assets);
  if (audit.report !== issued.checksum || assets.report !== issued.checksum || audit.cutoff !== cutoff) {
    throw new Error("edition report changed during preparation");
  }
  const selected = new Set<string>();
  let remaining = budget;
  const stops = [];
  for (const route of routes.slice().sort(priority)) {
    const unresolved: { page: number; medium?: string; reason: string }[] = [];
    const clips = new Set<string>();
    for (const page of route.pages) {
      const panels = pages.get(page);
      if (!panels) {
        unresolved.push({ page, reason: "no_verified_panel" });
        continue;
      }
      for (const panel of panels) {
        if (!verified.has(panel.medium)) {
          unresolved.push({ page, medium: panel.medium, reason: deferred.get(panel.medium) ?? "not_available" });
        } else clips.add(panel.medium);
      }
    }
    for (const panel of route.panels) {
      if (!pages.get(panel.page)?.some(item => item.panel === panel.panel)) {
        unresolved.push({ page: panel.page, reason: "missing_panel_" + panel.panel });
      }
    }
    const additional = [...clips].filter(item => !selected.has(item)).sort(order);
    const size = additional.reduce((sum, id) => sum + verified.get(id)!.length, 0);
    const approved = unresolved.length === 0 && size <= remaining;
    if (approved) {
      remaining -= size;
      for (const id of additional) selected.add(id);
    }
    stops.push({ id: route.id, pages: route.pages, required: route.required, approved,
      committedBytes: approved ? size : 0, media: [...clips].sort(order), unresolved,
      reason: approved ? "ready" : unresolved.length ? "missing_proof_or_asset" : "byte_budget" });
  }
  const programState = stops.every(stop => stop.approved || !stop.required) ? "ready" : "required_route_pending";
  return { book: issued.report.book, programme, report: issued.checksum, cutoff, programState, budget,
    consumed: budget - remaining, proof: audit.proofChecksum, selection: [...selected].sort(order),
    assets: digest(assets), stops };
}
