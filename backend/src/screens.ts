import type { ElementV3 } from "../../plugin/src/types";
import type { Queryable } from "./db";
import { colourName, isGenericName, splitName } from "./document";
import { sha256 } from "./objects";

const MAX_TEXT = 1500;

/** Stable per (file, node), like element ids. */
export function screenUid(fileId: string, nodeId: string): string {
  return `scr_${sha256(`${fileId}\0${nodeId}`).slice(0, 32)}`;
}

/**
 * The screen an element sits in: the direct child of its page (e.g. a phone frame).
 * Null when the element is itself top-level, or when the path does not start at a page.
 */
export function screenNodeOf(element: ElementV3): string | null {
  const ids = element.nodePathIds;
  // The plugin walks up to the page, so ids[0] is the page when both lists line up.
  const startsAtPage = ids.length === element.nodePath.length;
  if (!startsAtPage || ids.length < 3) return null;
  return ids[1];
}

/** Recursive walk down `nodes` from a screen to every archived element under it. */
export const DESCENDANTS_SQL = `
  with recursive down as (
    select file_id, node_id from nodes where file_id = $1 and node_id = $2
    union all
    select n.file_id, n.node_id from nodes n join down d on n.file_id = d.file_id and n.parent_node_id = d.node_id)
  select e.* from elements e join down d on e.file_id = d.file_id and e.node_id = d.node_id
  where e.node_id <> $2
  order by e.node_id`;

/** Rebuilds a screen's searchable description from everything archived inside it. */
export async function refreshScreen(q: Queryable, tenant: string, fileId: string, nodeId: string): Promise<void> {
  const [node] = await q.query("select name from nodes where file_id = $1 and node_id = $2", [fileId, nodeId]);
  const elements = await q.query(DESCENDANTS_SQL, [fileId, nodeId]);
  const id = screenUid(fileId, nodeId);
  if (!node || !elements.length) {
    await q.query("delete from screens where id = $1", [id]);
    return;
  }
  const name: string = node.name ?? "Untitled screen";
  const pageName: string = elements[0].page_name;
  const unique = (values: string[]) => [...new Set(values.filter(Boolean))];

  const contains = unique(elements.map((e) => {
    const label = isGenericName(e.name) ? "" : splitName(e.name);
    const type = e.element_type === "unknown" ? "" : splitName(e.element_type);
    return label && type ? `${label} (${type})` : label || type;
  }));
  const types = unique(elements.map((e) => (e.element_type === "unknown" ? "" : splitName(e.element_type))));
  const colours = unique(elements.flatMap((e) => (e.palette as string[]).map(colourName)));
  const text = unique(elements.map((e) => e.text_content as string)).join(" ").slice(0, MAX_TEXT);
  const title = isGenericName(name) ? "" : splitName(name);

  const document = [
    ["Screen", title],
    ["Page", isGenericName(pageName) ? "" : splitName(pageName)],
    ["Contains", contains.join(", ")],
    ["Types", types.join(", ")],
    ["Colours", colours.join(", ")],
    ["Text", text],
  ].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join("\n");

  await q.query(
    `insert into screens (id, tenant_id, file_id, node_id, name, page_name, asset_count, document, tsv)
     values ($1, $2, $3, $4, $5, $6, $7, $8,
       setweight(to_tsvector('english', $9), 'A') ||
       setweight(to_tsvector('english', $10), 'B') ||
       setweight(to_tsvector('english', $11), 'C'))
     on conflict (id) do update set name = excluded.name, page_name = excluded.page_name,
       asset_count = excluded.asset_count, document = excluded.document, tsv = excluded.tsv, updated_at = now()`,
    [id, tenant, fileId, nodeId, name, pageName, elements.length, document,
      title, [...contains, ...types].join(" "), [...colours, text].join(" ")],
  );
}

/** Builds the screens that are missing, e.g. for elements archived before screens existed. */
export async function rebuildScreens(q: Queryable): Promise<number> {
  const rows = await q.query(
    `select distinct tenant_id, file_id, metadata->'nodePathIds'->>1 as node_id from elements
     where jsonb_array_length(metadata->'nodePathIds') >= 3
       and jsonb_array_length(metadata->'nodePathIds') = jsonb_array_length(metadata->'nodePath')
       and not exists (select 1 from screens s
                       where s.file_id = elements.file_id and s.node_id = elements.metadata->'nodePathIds'->>1)`,
  );
  for (const r of rows) await refreshScreen(q, r.tenant_id, r.file_id, r.node_id);
  return rows.length;
}
