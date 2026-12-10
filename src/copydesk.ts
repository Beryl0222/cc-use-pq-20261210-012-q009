import { readReport, digest, type Report } from "./archive.js";
import { order } from "./catalogue.js";

interface Coordinate {
  article: string;
  passage: string;
  from: number;
  to: number;
}
interface Publication extends Coordinate {
  revision: number;
  medium: string;
  start: number;
  stop: number;
  excerpt: string;
}
interface Work extends Coordinate {
  revision: number;
  reason: string;
  attempted: { id: string; status: string }[];
}

export function splitReport(report: Report) {
  const placements: Publication[] = [];
  const queue: Work[] = [];
  for (const article of report.articles) {
    for (const finding of article.outcomes) {
      const base = { article: article.article, revision: article.revision, passage: finding.passage,
        from: finding.from, to: finding.to };
      if (finding.status === "approved" || finding.status === "alternate") {
        if (!finding.selected || finding.quoted === undefined) throw new Error("incomplete approved position");
        placements.push({ ...base, medium: finding.selected, start: finding.start,
          stop: finding.stop, excerpt: finding.quoted });
      } else queue.push({ ...base, reason: finding.status,
        attempted: finding.review.map(row => ({ id: row.id, status: row.status })) });
    }
  }
  function sort(a: Coordinate, b: Coordinate) {
    return order(a.article, b.article) || order(a.passage, b.passage) || a.from - b.from || a.to - b.to;
  }
  return { placements: placements.sort(sort), queue: queue.sort(sort) };
}

export async function desk(path: string, focus?: string) {
  const { checksum, report } = await readReport(path);
  const { placements, queue } = splitReport(report);
  if (focus && !report.articles.some(row => row.article === focus)) throw new Error("article missing from report");
  const permitted = placements.filter(row => !focus || row.article === focus);
  const pending = queue.filter(row => !focus || row.article === focus);
  const groups = new Map<string, { count: number; articles: Set<string> }>();
  for (const row of pending) {
    const current = groups.get(row.reason) ?? { count: 0, articles: new Set<string>() };
    current.count++;
    current.articles.add(row.article);
    groups.set(row.reason, current);
  }
  return { book: report.book, cutoff: report.cutoff, checksum,
    placementChecksum: digest(permitted), placements: permitted, pending,
    totals: [...groups].sort(([a], [b]) => order(a, b)).map(([reason, counts]) => ({
      reason, count: counts.count, articles: [...counts.articles].sort(order),
    })) };
}
