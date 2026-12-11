/**
 * Extension-host side of query tables: an in-memory index of the workspace's
 * Markdown files (stat + frontmatter) kept fresh by a file watcher, and the
 * query runner over it.
 */

import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import YAML from 'yaml';
import {
  compareRecords,
  compareValues,
  effectiveColumns,
  evaluate,
  fromMatcher,
  groupSortTerm,
  groupStartsOpen,
  parseQuery,
  isComputedField,
  isEmpty,
  resolveField,
  resolveFieldHits,
  type FileRecord,
  type Query,
  type Resolver,
} from './lang';
import type { CompletionContext } from './complete';
import { optionsFor, relationKey, relationsFor, resolveOption, type Relation, type RelationSource } from './relations';
import { SearchIndex, matchLines, type MatchLine } from './search';

/** Bytes read from the head of a file to find its frontmatter. */
const HEAD_BYTES = 4096;
const MAX_HEAD_BYTES = 64 * 1024;
/** Files larger than this are indexed by frontmatter only, not full text. */
/** Matching lines reported per file in search results. */
const MAX_MATCH_LINES = 8;

const MAX_TEXT_BYTES = 1024 * 1024;

export type Cell =
  | { kind: 'null' }
  | { kind: 'string'; value: string }
  | { kind: 'url'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'bool'; value: boolean }
  | { kind: 'date'; value: string }
  | { kind: 'array'; value: string[] }
  | { kind: 'object'; value: string }
  | {
      kind: 'relation';
      /** `hidden` values (`$hidden: true` on the linked file) are kept so edits preserve them, but not drawn. */
      items: { value: string; label?: string; path?: string; colour?: string; icon?: string; hidden?: boolean }[];
      relation: Relation;
    }
  /** Values read through a relation (`tasks.title`); each links to the file it came from. */
  | { kind: 'links'; items: { value: string; path: string }[] };

export interface QueryResult {
  columns: string[];
  /** Columns that read through relations or aggregate, so their cells cannot be edited in place. */
  readonly?: boolean[];
  /** `path` is empty for `distinct` rows, which do not stand for a file. */
  rows: { path: string; cells: Cell[] }[];
  total: number;
  /**
   * Present when the query has `group:`; indexes into `rows`, in display
   * order. `open` says whether the group starts unfolded (`expand:`).
   */
  groups?: { value: Cell; rows: number[]; open: boolean }[];
  /** Top-level frontmatter fields the matched files use, for the "Group by" menu. */
  fields: string[];
}

const RECONCILE_MS = 3000;

function isMarkdown(uri: vscode.Uri): boolean {
  return /\.(md|markdown)$/i.test(uri.path);
}

export interface SearchResult {
  path: string;
  name: string;
  title?: string;
  folder: string;
  score: number;
  /** Best matching lines, document order. */
  matches: MatchLine[];
  /** Total number of matching lines. */
  matchCount: number;
}

export class FileIndex implements vscode.Disposable {
  private readonly entries = new Map<string, FileRecord>();
  private readonly search = new SearchIndex();
  /** Body text of each indexed file and the line it starts on, for snippets. */
  private readonly texts = new Map<string, { body: string; line: number }>();
  private building: Promise<void> | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  /** Fires (debounced) when the index changes after a build. */
  readonly onDidChange = this.changeEmitter.event;
  private changeTimer: NodeJS.Timeout | undefined;

  constructor(readonly folder: vscode.WorkspaceFolder) {
    // Watch everything, not just `*.md`: when a folder is moved or deleted
    // VS Code only reports the folder, so a markdown-only pattern would
    // never hear about the files inside it.
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**'));
    watcher.onDidCreate((uri) => this.onCreated(uri));
    watcher.onDidChange((uri) => (isMarkdown(uri) ? this.refresh(uri) : undefined));
    watcher.onDidDelete((uri) => this.remove(uri));
    this.disposables.push(watcher, this.changeEmitter);
  }

  private lastReconcile = 0;

  /**
   * Re-lists the workspace and fixes any drift (files the watcher missed),
   * at most once per `RECONCILE_MS`. Cheap enough to run before each query.
   */
  async reconcile(force = false): Promise<void> {
    await this.ensure();
    const now = Date.now();
    if (!force && now - this.lastReconcile < RECONCILE_MS) return;
    this.lastReconcile = now;
    const uris = await this.list();
    const seen = new Set<string>();
    const loads: Promise<void>[] = [];
    for (const uri of uris) {
      const rel = this.relative(uri);
      seen.add(rel);
      if (!this.entries.has(rel)) loads.push(this.load(uri));
    }
    let changed = loads.length > 0;
    for (const rel of [...this.entries.keys()]) {
      if (!seen.has(rel)) {
        this.drop(rel);
        changed = true;
      }
    }
    await Promise.all(loads);
    if (changed) this.emitChange();
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    clearTimeout(this.changeTimer);
  }

  async ensure(): Promise<void> {
    if (!this.building) this.building = this.build();
    await this.building;
  }

  async rebuild(): Promise<void> {
    this.entries.clear();
    this.search.clear();
    this.texts.clear();
    this.building = this.build();
    await this.building;
    this.emitChange();
  }

  records(): FileRecord[] {
    return [...this.entries.values()];
  }

  /** Stems a query highlights, flattened (for the editor's find bar). */
  searchTerms(query: string): string[] {
    return [...new Set(this.search.queryTerms(query).flat())];
  }

  /** BM25-ranked files for a free-text query, each with its best matching lines. */
  find(query: string, limit = 50): SearchResult[] {
    const groups = this.search.queryTerms(query);
    return this.search.search(query, limit).map(({ id, score }) => {
      const rec = this.entries.get(id)!;
      const title = typeof rec.fm.title === 'string' ? rec.fm.title : undefined;
      return {
        path: id,
        name: rec.file.name,
        title,
        folder: rec.file.folder,
        score,
        ...this.bodyMatches(id, groups),
      };
    });
  }

  record(relPath: string): FileRecord | undefined {
    return this.entries.get(relPath);
  }

  /**
   * The record for an open document, using `frontmatterText` (the unsaved
   * frontmatter from the editor) in place of what is on disk.
   */
  selfRecord(uri: vscode.Uri, frontmatterText?: string | null): FileRecord {
    const rel = this.relative(uri);
    const indexed = this.entries.get(rel);
    const file = indexed?.file ?? {
      path: rel,
      name: path.basename(rel, path.extname(rel)),
      folder: path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel),
      modified: 0,
      created: 0,
      size: 0,
    };
    const fm = typeof frontmatterText === 'string' ? parseYaml(frontmatterText) : indexed?.fm ?? {};
    return { file, fm };
  }

  completionContext(): CompletionContext {
    const fields = new Set<string>();
    const values = new Map<string, Set<string>>();
    const folders = new Set<string>();
    for (const rec of this.entries.values()) {
      if (rec.file.folder) {
        const parts = rec.file.folder.split('/');
        for (let i = 1; i <= parts.length; i++) folders.add(parts.slice(0, i).join('/'));
      }
      collectFields(rec.fm, '', fields, values);
    }
    const valuesObj: { [k: string]: string[] } = {};
    for (const [k, v] of values) valuesObj[k] = [...v].sort().slice(0, 50);
    return {
      fields: [...fields].sort(),
      values: valuesObj,
      folders: [...folders].sort(),
      relationFields: this.relationFields(),
    };
  }

  /** For each relation field declared anywhere, the frontmatter keys of the files in its folder. */
  private relationFields(): { [field: string]: string[] } {
    const folders = new Map<string, Set<string>>();
    for (const rec of this.entries.values()) {
      for (const [field, rel] of relationsFor(this, rec.file.path)) {
        let set = folders.get(field);
        if (!set) folders.set(field, (set = new Set()));
        set.add(rel.folder);
      }
    }
    const out: { [field: string]: string[] } = {};
    for (const [field, set] of folders) {
      const keys = new Set<string>();
      for (const rec of this.entries.values()) {
        if (![...set].some((f) => !f || rec.file.path.startsWith(`${f}/`))) continue;
        for (const k of Object.keys(rec.fm)) if (!k.startsWith('$')) keys.add(k);
      }
      out[field] = [...keys].sort();
    }
    return out;
  }

  private list(): Thenable<vscode.Uri[]> {
    return vscode.workspace.findFiles(
      new vscode.RelativePattern(this.folder, '**/*.{md,markdown}'),
      '**/node_modules/**'
    );
  }

  private async build(): Promise<void> {
    this.lastReconcile = Date.now();
    const uris = await this.list();
    await Promise.all(uris.map((uri) => this.load(uri)));
  }

  private async refresh(uri: vscode.Uri): Promise<void> {
    if (!this.building) return;
    await this.load(uri);
    this.emitChange();
  }

  /** A created path may be a folder moved in: index every markdown file under it. */
  private async onCreated(uri: vscode.Uri): Promise<void> {
    if (!this.building) return;
    if (isMarkdown(uri)) return this.refresh(uri);
    try {
      if (!(await fs.stat(uri.fsPath)).isDirectory()) return;
    } catch {
      return;
    }
    const uris = await vscode.workspace.findFiles(
      new vscode.RelativePattern(uri, '**/*.{md,markdown}'),
      '**/node_modules/**'
    );
    if (uris.length === 0) return;
    await Promise.all(uris.map((u) => this.load(u)));
    this.emitChange();
  }

  /** Drops the file, or every file under the path when a folder went away. */
  private remove(uri: vscode.Uri): void {
    const rel = this.relative(uri);
    let changed = this.drop(rel);
    if (!isMarkdown(uri)) {
      const prefix = `${rel}/`;
      for (const key of [...this.entries.keys()]) {
        if (key.startsWith(prefix)) {
          this.drop(key);
          changed = true;
        }
      }
    }
    if (changed) this.emitChange();
  }

  private bodyMatches(rel: string, groups: string[][]): { matches: MatchLine[]; matchCount: number } {
    const entry = this.texts.get(rel);
    if (!entry) return { matches: [], matchCount: 0 };
    const all = matchLines(entry.body, groups, Infinity);
    const matches = all
      .slice(0, MAX_MATCH_LINES)
      .sort((a, b) => a.line - b.line)
      .map((m) => ({ ...m, line: m.line + entry.line }));
    return { matches, matchCount: all.length };
  }

  private drop(rel: string): boolean {
    this.search.delete(rel);
    this.texts.delete(rel);
    return this.entries.delete(rel);
  }

  private emitChange(): void {
    clearTimeout(this.changeTimer);
    this.changeTimer = setTimeout(() => this.changeEmitter.fire(), 150);
  }

  private relative(uri: vscode.Uri): string {
    return path.relative(this.folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
  }

  private async load(uri: vscode.Uri): Promise<void> {
    const rel = this.relative(uri);
    if (rel.startsWith('..') || rel.includes('/.git/') || rel.startsWith('.git/')) return;
    try {
      const stat = await fs.stat(uri.fsPath);
      if (!stat.isFile()) return;
      const base = path.posix.basename(rel);
      const name = base.replace(/\.(md|markdown)$/i, '');
      let fm: { [k: string]: unknown };
      if (stat.size <= MAX_TEXT_BYTES) {
        const text = await fs.readFile(uri.fsPath, 'utf8');
        const split = splitFrontmatter(text);
        fm = split.fm;
        this.texts.set(rel, { body: split.body, line: text.slice(0, text.length - split.body.length).split('\n').length - 1 });
        const title = typeof fm.title === 'string' ? fm.title : '';
        this.search.set(rel, `${name} ${title}`, split.body);
      } else {
        fm = await readFrontmatter(uri.fsPath, stat.size);
        this.texts.delete(rel);
        this.search.delete(rel);
      }
      this.entries.set(rel, {
        file: {
          path: rel,
          name,
          folder: path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel),
          modified: stat.mtimeMs,
          created: stat.birthtimeMs || stat.mtimeMs,
          size: stat.size,
        },
        fm,
      });
    } catch {
      this.drop(rel);
    }
  }
}

function collectFields(
  obj: unknown,
  prefix: string,
  fields: Set<string>,
  values: Map<string, Set<string>>
): void {
  if (obj === null || typeof obj !== 'object' || obj instanceof Date) return;
  for (const [key, value] of Object.entries(obj as { [k: string]: unknown })) {
    const name = prefix ? `${prefix}.${key}` : key;
    fields.add(name);
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) {
      collectFields(value, name, fields, values);
      continue;
    }
    const scalars = Array.isArray(value) ? value : [value];
    for (const s of scalars) {
      if (s === null || s === undefined || typeof s === 'object') continue;
      const str = String(s);
      if (str.length > 60) continue;
      let set = values.get(name);
      if (!set) values.set(name, (set = new Set()));
      if (set.size < 50) set.add(str);
    }
  }
}

/** Frontmatter object and the Markdown body of a whole file's text. */
function splitFrontmatter(text: string): { fm: { [k: string]: unknown }; body: string } {
  if (!/^\uFEFF?---[ \t]*\r?\n/.test(text)) return { fm: {}, body: text };
  const close = /\r?\n(---|\.\.\.)[ \t]*(\r?\n|$)/.exec(text.slice(4));
  if (!close) return { fm: {}, body: text };
  const yamlText = text.slice(text.indexOf('\n') + 1, 4 + close.index);
  const body = text.slice(4 + close.index + close[0].length);
  return { fm: parseYaml(yamlText), body };
}

async function readFrontmatter(file: string, size: number): Promise<{ [k: string]: unknown }> {
  if (size === 0) return {};
  const handle = await fs.open(file, 'r');
  try {
    let length = Math.min(HEAD_BYTES, size);
    let text = '';
    for (;;) {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, 0);
      text = buf.subarray(0, bytesRead).toString('utf8');
      if (!/^\uFEFF?---[ \t]*\r?\n/.test(text)) return {};
      const close = /\r?\n(---|\.\.\.)[ \t]*(\r?\n|$)/.exec(text.slice(4));
      if (close) {
        const yamlText = text.slice(text.indexOf('\n') + 1, 4 + close.index);
        return parseYaml(yamlText);
      }
      if (length >= size || length >= MAX_HEAD_BYTES) return {};
      length = Math.min(length * 4, size, MAX_HEAD_BYTES);
    }
  } finally {
    await handle.close();
  }
}

function parseYaml(text: string): { [k: string]: unknown } {
  try {
    const value = YAML.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------

export function runQuery(
  text: string,
  records: FileRecord[],
  source?: RelationSource,
  self?: FileRecord
): QueryResult | { error: string } {
  const { query, errors } = parseQuery(text);
  if (errors.length) {
    return { error: errors.map((e) => `Line ${e.line + 1}: ${e.message}`).join('\n') };
  }
  const matches = fromMatcher(query.from);
  const resolver = source ? makeResolver(source) : undefined;
  const filtered = records.filter(
    (r) => matches(r.file.path) && query.where.every((e) => evaluate(e, r, self, resolver))
  );
  if (query.distinct) return runDistinct(query, filtered, resolver, source);

  filtered.sort(compareRecords(query, resolver));
  const columns = effectiveColumns(query);
  const limited = filtered.slice(0, query.limit);
  const readonly = columns.map(isComputedField);
  const rows = limited.map((r) => {
    const rels = source ? relationsFor(source, r.file.path) : undefined;
    return {
      path: r.file.path,
      cells: columns.map((c, i) => {
        const rel = rels?.get(c);
        if (rel && source) return relationCell(source, rel, resolveField(r, c));
        if (!resolver) return toCell(resolveField(r, c));
        const hits = resolveFieldHits(r, c, resolver);
        if (hits.joined) readonly[i] = true;
        if (!hits.plural) return toCell(hits.values[0]);
        if (!hits.joined) return toCell(resolveField(r, c, resolver));
        return linksCell(hits);
      }),
    };
  });
  const fields = new Set<string>();
  for (const r of filtered) for (const k of Object.keys(r.fm)) if (!k.startsWith('$')) fields.add(k);
  const base = {
    columns,
    rows,
    total: filtered.length,
    fields: [...fields].sort(),
    ...(readonly.some(Boolean) ? { readonly } : {}),
  };
  if (!query.group) return base;

  // Group the limited rows; a file with an array value lands in every group.
  const field = query.group;
  const buckets = new Map<string, { value: unknown; rel?: Relation; rows: number[]; first: FileRecord }>();
  limited.forEach((r, i) => {
    // A relation value becomes a pill in the group header (with the linked file's title).
    const rel = source ? relationsFor(source, r.file.path).get(field) : undefined;
    const values = shownValues(resolveField(r, field, resolver), source, rel);
    for (const v of values) {
      const k = groupKey(v);
      let b = buckets.get(k);
      if (!b) buckets.set(k, (b = { value: v, rel, rows: [], first: r }));
      b.rows.push(i);
    }
  });
  const term = groupSortTerm(query);
  const dir = term?.dir ?? 'asc';
  // `sort: status.order` orders `group: status` by each group's linked file:
  // read the path from a copy of a row holding just that group's value.
  const through = term && term.field !== field ? term.field : undefined;
  const sortKey = (b: { value: unknown; first: FileRecord }) =>
    through ? resolveField({ file: b.first.file, fm: { ...b.first.fm, [field]: b.value } }, through, resolver) : b.value;
  const groups = [...buckets.values()]
    .map((b) => ({ ...b, key: sortKey(b) }))
    .sort((a, b) => {
      const c = compareValues(a.key, b.key) || compareValues(a.value, b.value);
      return dir === 'asc' ? c : -c;
    })
    .map((b) => ({
      value: b.rel && source && !isEmpty(b.value) ? relationCell(source, b.rel, b.value) : toCell(b.value),
      rows: b.rows,
      open: groupStartsOpen(query.expand, storedText(b.value)),
    }));
  return { ...base, groups };
}

/** One line of a tree block, in display order (pre-order, children after their parent). */
export interface TreeNode {
  path: string;
  cells: Cell[];
  depth: number;
  /** An ancestor shown only so a match keeps its place; it did not match `where`. */
  context: boolean;
  /** Paths from the root down to this node, joined: identifies a node that appears under several parents. */
  key: string;
  hasChildren: boolean;
}

export interface TreeResult {
  columns: string[];
  /** Columns that read through relations or aggregate, so their cells cannot be edited in place. */
  readonly?: boolean[];
  nodes: TreeNode[];
  /** Files that matched `where`. */
  total: number;
}

/** Safety cap on rendered lines; a file under several parents is drawn once per parent. */
const MAX_TREE_NODES = 2000;

/**
 * Runs a ```tree block: the files under `from` that match `where`, nested by
 * the relations between them. A relation field from one file under `from`
 * to another makes the first a child of the second; `from` decides which
 * files, and so which relations, take part. Ancestors that do not match stay as context so every match keeps
 * its real depth.
 */
export function runTree(
  text: string,
  records: FileRecord[],
  source: RelationSource,
  self?: FileRecord
): TreeResult | { error: string } {
  const { query, errors } = parseQuery(text);
  if (errors.length) {
    return { error: errors.map((e) => `Line ${e.line + 1}: ${e.message}`).join('\n') };
  }
  if (query.group || query.distinct) return { error: 'Tree blocks do not support "group" or "distinct"' };
  const matchesFrom = fromMatcher(query.from);
  const resolver = makeResolver(source);
  const universe = new Map<string, FileRecord>();
  for (const r of records) if (matchesFrom(r.file.path)) universe.set(r.file.path, r);
  const matched = new Set<string>();
  for (const r of universe.values()) {
    if (query.where.every((e) => evaluate(e, r, self, resolver))) matched.add(r.file.path);
  }

  const parents = new Map<string, Set<string>>();
  const children = new Map<string, Set<string>>();
  for (const r of universe.values()) {
    const rels = relationsFor(source, r.file.path);
    for (const field of rels.keys()) {
      for (const target of resolver.related(r, field) ?? []) {
        const p = target.file.path;
        if (p === r.file.path || !universe.has(p)) continue;
        let up = parents.get(r.file.path);
        if (!up) parents.set(r.file.path, (up = new Set()));
        up.add(p);
        let down = children.get(p);
        if (!down) children.set(p, (down = new Set()));
        down.add(r.file.path);
      }
    }
  }

  // Shown: every match plus its ancestors. A file with a parent that matches
  // already has its place, so its other parents are not pulled in as context.
  const shown = new Set<string>();
  const stack = [...matched];
  while (stack.length) {
    const p = stack.pop()!;
    if (shown.has(p)) continue;
    shown.add(p);
    const ups = [...(parents.get(p) ?? [])];
    const matchedUps = ups.filter((u) => matched.has(u));
    for (const up of matchedUps.length ? matchedUps : ups) stack.push(up);
  }

  const compare = compareRecords(query, resolver);
  const ordered = (paths: Iterable<string>) =>
    [...paths]
      .filter((p) => shown.has(p))
      .map((p) => universe.get(p)!)
      .sort(compare);
  const columns = effectiveColumns(query);
  const readonly = columns.map(isComputedField);
  const nodes: TreeNode[] = [];
  const drawn = new Set<string>();
  const visit = (r: FileRecord, depth: number, trail: string[]) => {
    if (nodes.length >= MAX_TREE_NODES) return;
    const path = r.file.path;
    drawn.add(path);
    const trailHere = [...trail, path];
    // A cycle back to an ancestor on this branch stops here.
    const kids = ordered(children.get(path) ?? []).filter((k) => !trailHere.includes(k.file.path));
    const rels = relationsFor(source, path);
    nodes.push({
      path,
      depth,
      context: !matched.has(path),
      key: trailHere.join('>'),
      hasChildren: kids.length > 0,
      cells: columns.map((c) => {
        const rel = rels.get(c);
        if (rel) return relationCell(source, rel, resolveField(r, c));
        const hits = resolveFieldHits(r, c, resolver);
        if (hits.joined) readonly[columns.indexOf(c)] = true;
        if (!hits.plural) return toCell(hits.values[0]);
        if (!hits.joined) return toCell(resolveField(r, c, resolver));
        return linksCell(hits);
      }),
    });
    for (const k of kids) visit(k, depth + 1, trailHere);
  };
  const roots = ordered(shown).filter((r) => ![...(parents.get(r.file.path) ?? [])].some((p) => shown.has(p)));
  for (const r of roots) visit(r, 0, []);
  // Files caught in a cycle with no root above them.
  for (const r of ordered(shown)) if (!drawn.has(r.file.path)) visit(r, 0, []);
  return { columns, nodes, total: matched.size, ...(readonly.some(Boolean) ? { readonly } : {}) };
}

/**
 * Relation lookups for one query run: each file's declarations and each
 * relation's option set are read once.
 */
function makeResolver(source: RelationSource): Resolver {
  const decls = new Map<string, Map<string, Relation>>();
  const byValue = new Map<string, Map<string, string>>();
  const relationsOf = (path: string) => {
    let m = decls.get(path);
    if (!m) decls.set(path, (m = relationsFor(source, path)));
    return m;
  };
  const pathFor = (rel: Relation, value: string): string | undefined => {
    if (!rel.field) return resolveOption(source, rel, value)?.path;
    const key = relationKey(rel);
    let m = byValue.get(key);
    if (!m) {
      m = new Map();
      for (const o of optionsFor(source, rel)) if (!m.has(o.value)) m.set(o.value, o.path);
      byValue.set(key, m);
    }
    return m.get(value);
  };
  return {
    related(record, field) {
      const rel = relationsOf(record.file.path).get(field);
      if (!rel) return undefined;
      const raw = record.fm[field];
      const values = Array.isArray(raw) ? raw : [raw];
      const out: FileRecord[] = [];
      for (const v of values) {
        if (v === null || v === undefined || typeof v === 'object') continue;
        const p = pathFor(rel, String(v));
        const rec = p ? source.record(p) : undefined;
        if (rec) out.push(rec);
      }
      return out;
    },
  };
}

function linksCell(hits: { values: unknown[]; sources: FileRecord[] }): Cell {
  const items: { value: string; path: string }[] = [];
  hits.values.forEach((v, i) => {
    const path = hits.sources[i].file.path;
    for (const x of Array.isArray(v) ? v : [v]) {
      if (x === undefined || x === null || x === '') continue;
      items.push({ value: x instanceof Date ? x.toISOString().slice(0, 10) : String(x), path });
    }
  });
  return items.length ? { kind: 'links', items } : { kind: 'null' };
}

function runDistinct(query: Query, filtered: FileRecord[], resolver?: Resolver, source?: RelationSource): QueryResult {
  const field = query.distinct!;
  const buckets = new Map<string, { value: unknown; count: number }>();
  for (const r of filtered) {
    const rel = source ? relationsFor(source, r.file.path).get(field) : undefined;
    const values = shownValues(resolveField(r, field, resolver), source, rel);
    for (const v of new Set(values.map((x) => (x instanceof Date ? x.toISOString() : x)))) {
      const k = groupKey(v);
      const b = buckets.get(k);
      if (b) b.count++;
      else buckets.set(k, { value: v, count: 1 });
    }
  }
  const sort = query.sort[0];
  const byCount = sort.field === 'count';
  const list = [...buckets.values()].sort((a, b) => {
    const c = byCount ? a.count - b.count : compareValues(a.value, b.value);
    const d = sort.dir === 'asc' ? c : -c;
    return d !== 0 ? d : compareValues(a.value, b.value);
  });
  const rows = list.slice(0, query.limit).map((b) => ({
    path: '',
    cells: [toCell(b.value), { kind: 'number', value: b.count } as Cell],
  }));
  return { columns: [field, 'count'], rows, total: list.length, fields: [] };
}

/** A group's stored value as `expand:` terms spell it; `null` for the empty group. */
function storedText(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) {
    const iso = v.toISOString();
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
  }
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function groupKey(v: unknown): string {
  if (v === undefined || v === null) return '\u0000null';
  if (v instanceof Date) return `d:${v.toISOString()}`;
  if (typeof v === 'object') return `o:${JSON.stringify(v)}`;
  return `${typeof v}:${String(v)}`;
}

/**
 * A field's values as groups and `distinct` count them: a list spreads out,
 * relation values whose linked file is `$hidden` drop out, and nothing left
 * becomes the empty value.
 */
function shownValues(raw: unknown, source?: RelationSource, rel?: Relation): unknown[] {
  let values = Array.isArray(raw) ? raw : [raw];
  if (rel && source) {
    values = values.filter((v) => isEmpty(v) || typeof v === 'object' || !resolveOption(source, rel, String(v))?.hidden);
  }
  return values.length ? values : [undefined];
}

function relationCell(source: RelationSource, rel: Relation, v: unknown): Cell {
  if (v === undefined || v === null) return { kind: 'relation', items: [], relation: rel };
  const values = Array.isArray(v) ? v : [v];
  return {
    kind: 'relation',
    relation: rel,
    items: values
      .filter((x) => x !== null && x !== undefined && typeof x !== 'object')
      .map((x) => {
        const opt = resolveOption(source, rel, String(x));
        return {
          value: String(x),
          path: opt?.path,
          ...(opt && opt.label !== String(x) ? { label: opt.label } : {}),
          ...(opt?.colour ? { colour: opt.colour } : {}),
          ...(opt?.icon ? { icon: opt.icon } : {}),
          ...(opt?.hidden ? { hidden: true } : {}),
        };
      }),
  };
}

function toCell(v: unknown): Cell {
  if (v === undefined || v === null) return { kind: 'null' };
  if (v instanceof Date) return { kind: 'date', value: v.toISOString() };
  if (typeof v === 'boolean') return { kind: 'bool', value: v };
  if (typeof v === 'number') return { kind: 'number', value: v };
  if (typeof v === 'string') {
    if (/^https?:\/\/\S+$/i.test(v)) return { kind: 'url', value: v };
    return { kind: 'string', value: v };
  }
  if (Array.isArray(v)) {
    return { kind: 'array', value: v.map((x) => (x instanceof Date ? x.toISOString().slice(0, 10) : String(x))) };
  }
  return { kind: 'object', value: JSON.stringify(v) };
}
