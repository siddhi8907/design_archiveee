import { MODES, type Mode, type Search } from "./search";

export interface EvalQuery {
  query: string;
  /** Node ids a designer would accept as an answer. */
  relevant: string[];
}

export interface EvalRow {
  mode: Mode;
  "recall@1": number;
  "recall@5": number;
  MRR: number;
  "p50 ms": number;
  misses: string[];
}

/** recall@k is the share of relevant items in the top k, capped at k. MRR looks at the top 10. */
export async function evaluate(search: Search, tenant: string, queries: EvalQuery[]): Promise<EvalRow[]> {
  const rows: EvalRow[] = [];
  for (const mode of MODES) {
    await search.byText(tenant, "warm up", mode); // keep model loading out of the latency figures
    let r1 = 0, r5 = 0, mrr = 0;
    const times: number[] = [];
    const misses: string[] = [];
    for (const { query, relevant } of queries) {
      const started = performance.now();
      const ids = (await search.byText(tenant, query, mode, {}, 10)).map((r) => r.source.nodeId);
      times.push(performance.now() - started);
      const recall = (k: number) =>
        ids.slice(0, k).filter((id) => relevant.includes(id)).length / Math.min(k, relevant.length);
      r1 += recall(1);
      r5 += recall(5);
      const first = ids.findIndex((id) => relevant.includes(id));
      if (first >= 0) mrr += 1 / (first + 1);
      if (first !== 0) misses.push(`${query} (${first < 0 ? "not in top 10" : `rank ${first + 1}`})`);
    }
    const mean = (x: number) => Number((x / queries.length).toFixed(3));
    times.sort((a, b) => a - b);
    rows.push({
      mode, "recall@1": mean(r1), "recall@5": mean(r5), MRR: mean(mrr),
      "p50 ms": Math.round(times[Math.floor(times.length / 2)]), misses,
    });
  }
  return rows;
}
