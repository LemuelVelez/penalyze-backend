export type ResultPageOptions = {
  search?: string;
  sort?: string;
  order?: string;
  onTotal?: (total: number) => void;
};

export function addResultSearch(clauses: string[], params: unknown[], search: string | undefined, student: string, name: string) {
  if (!search?.trim()) return;
  params.push(`%${search.trim().replace(/[\\%_]/g, "\\$&")}%`);
  clauses.push(`(${student} ILIKE $${params.length} OR ${name} ILIKE $${params.length})`);
}

export function resultSort(options: ResultPageOptions, columns: Record<string, string>, fallback: string, id: string) {
  const column = options.sort && Object.prototype.hasOwnProperty.call(columns, options.sort) ? columns[options.sort] : undefined;
  return column ? `${column} ${options.order === "desc" ? "DESC" : "ASC"} NULLS LAST, ${id} ASC` : `${fallback}, ${id} ASC`;
}

export function resultPageRows<T>(rows: (T & { __page_total?: string })[], options: ResultPageOptions): T[] {
  if (!options.onTotal) return rows;
  options.onTotal(Number(rows[0]?.__page_total ?? 0));
  return rows.map(({ __page_total, ...row }) => row as T);
}
