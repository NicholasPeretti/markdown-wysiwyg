/**
 * Query tables: renders ```query code blocks as live tables of workspace
 * files, with CodeMirror highlighting and completions for the query text.
 *
 * Crepe's code block shows a "preview" for a language when
 * `renderPreview` returns content for it. The preview DOM is copied in via
 * innerHTML (sanitised), so interaction is handled by delegation on the
 * editor root and state is kept here, keyed by a per-block id.
 */

import {
  LanguageDescription,
  LanguageSupport,
  StreamLanguage,
} from "@codemirror/language";
import type {
  CompletionContext as CmCompletionContext,
  CompletionResult,
} from "@codemirror/autocomplete";
import { commandsCtx, editorViewCtx } from "@milkdown/kit/core";
import {
  addBlockTypeCommand,
  clearTextInCurrentBlockCommand,
  codeBlockSchema,
} from "@milkdown/kit/preset/commonmark";
import type { SlashMenuBuilder } from "./callouts";
import type { Ctx } from "@milkdown/kit/ctx";
import type { EditorView } from "@milkdown/kit/prose/view";
import { complete, type CompletionContext } from "../query/complete";
import {
  AGGREGATES,
  FILE_FIELDS,
  OPERATORS,
  QUERY_KEYS,
  newFileFolder,
  parseQuery,
  usesSelf,
  validateName,
  withGroup,
  withGroupSort,
  withSortTerms,
  clickSort,
  shiftClickSort,
  type ColumnFormat,
  type Query,
  type SortDir,
} from "../query/lang";
import type { Relation } from "../query/relations";
import { openRelationPicker, type PickerOption } from "./relation_picker";
import { fetchOptions } from "./relation_options";
import { iconHtml } from "./icons";
import { isolateInput } from "./keys";

export type Cell =
  | { kind: "null" }
  | { kind: "string"; value: string }
  | { kind: "url"; value: string }
  | { kind: "number"; value: number }
  | { kind: "bool"; value: boolean }
  | { kind: "date"; value: string }
  | { kind: "array"; value: string[] }
  | { kind: "object"; value: string }
  | {
      kind: "relation";
      /** `hidden` values (`$hidden: true` on the linked file) are kept so edits preserve them, but not drawn. */
      items: { value: string; label?: string; path?: string; colour?: string; icon?: string; hidden?: boolean }[];
      relation: Relation;
    }
  | { kind: "links"; items: { value: string; path: string }[] };

interface Result {
  columns: string[];
  /** Columns read through relations or aggregated: shown, never edited. */
  readonly?: boolean[];
  rows: { path: string; cells: Cell[] }[];
  total: number;
  groups?: { value: Cell; rows: number[]; open?: boolean }[];
  fields?: string[];
}

/** One line of a ```tree block, as the host sends it (pre-order). */
interface TreeNode {
  path: string;
  cells: Cell[];
  depth: number;
  context: boolean;
  key: string;
  hasChildren: boolean;
}

interface TreeResult {
  columns: string[];
  readonly?: boolean[];
  nodes: TreeNode[];
  total: number;
}

interface BlockState {
  text: string;
  /** A ```tree block: `tree` holds its result instead of `result`. */
  isTree?: boolean;
  tree?: TreeResult;
  /** Scroll offset of a tree capped by `max_height`, kept across re-renders. */
  treeScroll?: number;
  result?: Result;
  error?: string;
  page: number;
  /** Free-text filter typed in the toolbar; never written to the file. */
  search: string;
  /** Group labels the user has folded. */
  collapsed: Set<string>;
  /** Groups start folded; set once the default fold has been applied. */
  foldInit?: boolean;
  /** Path of a row to highlight on the next render (a file just created). */
  focusPath?: string;
  /**
   * Set when `rewriteBlock` replaced this block's text. The entry lingers until
   * the node view re-renders with the new text; meanwhile refreshes must not
   * paint its stale result over the new block (they share the same DOM slot).
   */
  superseded?: boolean;
  apply: (el: HTMLElement) => void;
}

interface Host {
  post(message: unknown): void;
  ctx(): Ctx | undefined;
  /** Raw frontmatter of the current document, for `$.field` references. */
  frontmatter(): string | null;
}

const blocks = new Map<string, BlockState>();
const pending = new Map<string, string>(); // request id → block id
let seq = 0;
let host: Host | undefined;

/** Resolves pending completion-context requests. */
let contextPromise: Promise<CompletionContext> | undefined;
let contextResolve: ((c: CompletionContext) => void) | undefined;
let contextFetchedAt = 0;

export function installQueryTables(h: Host): void {
  host = h;
  document.addEventListener("click", onClick, true);
  document.addEventListener("dblclick", onDoubleClick, true);
  document.addEventListener("mousemove", onMouseMove, true);
  document.addEventListener("focusin", onFocusIn, true);
  document.addEventListener("input", onFilterInput, true);
  document.addEventListener("keydown", onFilterKeydown, true);
  document.addEventListener("contextmenu", onContextMenu, true);
  document.addEventListener("scroll", onTreeScroll, true);
}

function onTreeScroll(e: Event): void {
  const body = e.target as HTMLElement;
  if (!body.classList?.contains("mdw-tree-capped")) return;
  const id = body.closest<HTMLElement>(".mdw-qt")?.dataset.qid;
  const state = id ? blocks.get(id) : undefined;
  if (state) state.treeScroll = body.scrollTop;
}

/** Puts a capped tree back where the user had scrolled it. */
function restoreTreeScroll(id: string): void {
  const state = blocks.get(id);
  if (!state?.treeScroll) return;
  const body = document.querySelector<HTMLElement>(
    `.mdw-qt[data-qid="${id}"] .mdw-tree-capped`,
  );
  if (body) body.scrollTop = state.treeScroll;
}

/** `renderPreview` for Crepe's code block config. */
export function renderQueryPreview(
  language: string,
  content: string,
  apply: (el: HTMLElement | string | null) => void,
): undefined | null {
  const lang = language.toLowerCase();
  if (lang !== "query" && lang !== "tree") return null;
  // Identify the block by its text; identical blocks share state, which is fine.
  const id = blockId(content, lang);
  const state: BlockState = blocks.get(id) ?? {
    text: content,
    isTree: lang === "tree",
    page: 0,
    search: "",
    collapsed: new Set(),
    apply,
  };
  state.apply = apply;
  state.text = content;
  state.superseded = false;
  blocks.set(id, state);

  if (state.result || state.tree || state.error) {
    apply(render(id, state));
  } else {
    apply(renderShell(id, '<div class="mdw-qt-status">Querying…</div>', false));
  }
  run(id);
  return undefined;
}

/** Re-runs every rendered query; called when the host index changes. */
export function refreshQueryTables(): void {
  for (const id of liveBlocks()) run(id);
}

/** Re-runs the queries that read the current file's frontmatter via `$.field`. */
export function refreshSelfQueries(): void {
  for (const id of liveBlocks()) {
    const { query } = parseQuery(blocks.get(id)!.text);
    if (query.where.some(usesSelf)) run(id);
  }
}

/**
 * Ids of the query blocks still in the document. Blocks are keyed by text, so
 * typing in a block leaves an entry per intermediate text, all painting the
 * same preview slot; those are dropped here so they cannot overwrite it.
 */
function liveBlocks(): string[] {
  const live = documentBlockIds();
  if (!live) return [...blocks.keys()];
  for (const id of blocks.keys()) if (!live.has(id)) blocks.delete(id);
  return [...blocks.keys()];
}

/** Ids of the query code blocks in the editor's document; undefined before it is ready. */
function documentBlockIds(): Set<string> | undefined {
  const ctx = host?.ctx();
  if (!ctx) return undefined;
  let view: EditorView;
  try {
    view = ctx.get(editorViewCtx);
  } catch {
    return undefined;
  }
  const ids = new Set<string>();
  view.state.doc.descendants((node) => {
    const lang = String(node.attrs.language ?? "").toLowerCase();
    if (
      node.type.name === "code_block" &&
      (lang === "query" || lang === "tree")
    ) {
      ids.add(blockId(node.textContent, lang));
    }
    return true;
  });
  return ids;
}

/** Whether a result for `id` may still paint: its text is in the document. */
function isLive(id: string): boolean {
  return documentBlockIds()?.has(id) ?? true;
}

export function handleQueryMessage(
  message: { type: string; id?: string } & { [k: string]: unknown },
): boolean {
  switch (message.type) {
    case "queryResult": {
      const blockIdFor = pending.get(message.id as string);
      pending.delete(message.id as string);
      if (!blockIdFor) return true;
      const state = blocks.get(blockIdFor);
      if (!state || state.superseded || !isLive(blockIdFor)) return true;
      if (state.isTree) {
        state.tree = {
          columns: message.columns as string[],
          readonly: message.readonly as boolean[] | undefined,
          nodes: message.nodes as TreeNode[],
          total: message.total as number,
        };
        state.error = undefined;
        if (editingBlock === blockIdFor) {
          deferredRender.add(blockIdFor);
        } else {
          state.apply(render(blockIdFor, state));
          requestAnimationFrame(() => restoreTreeScroll(blockIdFor));
        }
        return true;
      }
      state.result = normalizeColumns({
        columns: message.columns as string[],
        readonly: message.readonly as boolean[] | undefined,
        rows: message.rows as Result["rows"],
        total: message.total as number,
        groups: message.groups as Result["groups"],
      });
      state.error = undefined;
      // Keep the current page so an edit-triggered refresh does not jump around.
      if (editingBlock === blockIdFor) {
        deferredRender.add(blockIdFor);
      } else {
        state.apply(render(blockIdFor, state));
        if (state.focusPath) revealFocusedRow(blockIdFor, state);
      }
      return true;
    }
    case "queryError": {
      const blockIdFor = pending.get(message.id as string);
      pending.delete(message.id as string);
      if (!blockIdFor) return true;
      const state = blocks.get(blockIdFor);
      if (!state || state.superseded || !isLive(blockIdFor)) return true;
      state.error = String(message.message);
      state.result = undefined;
      state.tree = undefined;
      state.apply(render(blockIdFor, state));
      return true;
    }
    case "queryContextResult": {
      contextResolve?.({
        fields: message.fields as string[],
        values: message.values as CompletionContext["values"],
        folders: message.folders as string[],
      });
      contextResolve = undefined;
      return true;
    }
    case "queryRefresh":
      refreshQueryTables();
      return true;
    case "newFileContextResult": {
      const resolve = newFileWaiters.get(message.id as string);
      newFileWaiters.delete(message.id as string);
      resolve?.(
        message.folder === null
          ? undefined
          : {
              folder: String(message.folder),
              names: message.names as string[],
            },
      );
      return true;
    }
    case "fileCreated": {
      const blockIdFor = pending.get(message.id as string);
      pending.delete(message.id as string);
      const state = blockIdFor ? blocks.get(blockIdFor) : undefined;
      if (!state || !blockIdFor) return true;
      if (typeof message.error === "string") {
        showNewFileError(blockIdFor, message.error);
      } else {
        state.focusPath = String(message.path);
        run(blockIdFor);
      }
      return true;
    }
  }
  return false;
}

/** Scrolls to the row just created and clears the highlight once it has been seen. */
function revealFocusedRow(id: string, state: BlockState): void {
  const path = state.focusPath;
  if (!path) return;
  requestAnimationFrame(() => {
    const row = document.querySelector<HTMLElement>(
      `.mdw-qt[data-qid="${id}"] tr.mdw-qt-focus`,
    );
    if (!row) {
      // Not in the results (yet): keep waiting for the index to catch up, but not forever.
      focusAttempts.set(id, (focusAttempts.get(id) ?? 0) + 1);
      if ((focusAttempts.get(id) ?? 0) > 3) {
        focusAttempts.delete(id);
        state.focusPath = undefined;
      }
      return;
    }
    focusAttempts.delete(id);
    row.scrollIntoView({ block: "nearest" });
    setTimeout(() => {
      if (state.focusPath === path) {
        state.focusPath = undefined;
        row.classList.remove("mdw-qt-focus");
      }
    }, 2500);
  });
}

const focusAttempts = new Map<string, number>();

interface NewFileContext {
  folder: string;
  names: string[];
}

const newFileWaiters = new Map<
  string,
  (c: NewFileContext | undefined) => void
>();

function fetchNewFileContext(
  text: string,
): Promise<NewFileContext | undefined> {
  return new Promise((resolve) => {
    if (!host) return resolve(undefined);
    const id = `n${++seq}`;
    newFileWaiters.set(id, resolve);
    host.post({ type: "newFileContext", id, text });
  });
}

function run(id: string): void {
  const state = blocks.get(id);
  if (!state || state.superseded || !host) return;
  // Validate locally first for instant feedback.
  const { errors } = parseQuery(state.text);
  if (errors.length) {
    state.error = errors
      .map((e) => `Line ${e.line + 1}: ${e.message}`)
      .join("\n");
    state.result = undefined;
    state.apply(render(id, state));
    return;
  }
  const reqId = `q${++seq}`;
  pending.set(reqId, id);
  host.post({
    type: "query",
    id: reqId,
    text: state.text,
    tree: !!state.isTree,
    frontmatter: host.frontmatter(),
  });
}

function blockId(text: string, lang = "query"): string {
  if (lang !== "query") text = `${lang}\n${text}`;
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return `b${(h >>> 0).toString(36)}`;
}

// ---------------------------------------------------------------------------
// Rendering

const EDIT_ICON =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M11.013 1.427a1.75 1.75 0 0 1 2.474 0l1.086 1.086a1.75 1.75 0 0 1 0 2.474l-8.61 8.61c-.21.21-.47.364-.756.445l-3.251.93a.75.75 0 0 1-.927-.928l.929-3.25c.081-.286.235-.547.445-.758l8.61-8.61Zm.176 4.823L9.75 4.81l-6.286 6.287a.253.253 0 0 0-.064.108l-.558 1.953 1.953-.558a.253.253 0 0 0 .108-.064Zm1.238-3.763a.25.25 0 0 0-.354 0L10.811 3.75l1.439 1.44 1.263-1.263a.25.25 0 0 0 0-.354Z"/></svg>';

const CHEVRON_ICON =
  '<svg class="mdw-qt-chevron" viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M10.072 8.024L5.715 3.667l.618-.62L11 7.716v.618L6.333 13l-.618-.619 4.357-4.357z"/></svg>';
const GROUP_ICON =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M2 2.5h12v3H2v-3zm1 1v1h10v-1H3zM2 6.5h12v3H2v-3zm1 1v1h10v-1H3zM2 10.5h12v3H2v-3zm1 1v1h10v-1H3z"/></svg>';
const CHECK_ICON =
  '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2.5"/><path d="M5 8.2l2 2 4-4.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const UNCHECK_ICON =
  '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2.5"/></svg>';

/** The `⊟ field ▾` chip, shown only on grouped tables: fold, sort and remove the groups. */
function groupChipHtml(field: string | undefined): string {
  if (!field) return "";
  return `<span class="mdw-qt-menu mdw-qt-group-chip">
    <button data-act="menu" class="mdw-qt-chip" title="Grouping options" aria-haspopup="menu">
      ${GROUP_ICON}<span>${escapeHtml(field)}</span><span class="mdw-qt-caret" aria-hidden="true">▾</span>
    </button>
    <span class="mdw-qt-menu-list" role="menu">
      <button data-act="group-expand" role="menuitem">Expand all</button>
      <button data-act="group-collapse" role="menuitem">Collapse all</button>
      <hr>
      <button data-act="group-sort" data-dir="asc" role="menuitem">Sort groups A → Z</button>
      <button data-act="group-sort" data-dir="desc" role="menuitem">Sort groups Z → A</button>
      <hr>
      <button data-act="group-remove" role="menuitem">Remove grouping</button>
    </span>
  </span>`;
}

/**
 * "Group by ▸" flyout for the ⋯ menu: every frontmatter field the matched
 * files use plus `file.folder`; the active one is ticked and removes the grouping.
 */
function groupBySubmenu(
  query: Query | undefined,
  result: Result | undefined,
): string {
  if (!query || query.distinct || !result) return "";
  const fields = new Set<string>(["file.folder", ...(result.fields ?? [])]);
  for (const c of result.columns) if (!c.startsWith("file.")) fields.add(c);
  if (query.group) fields.add(query.group);
  const items = [...fields]
    .sort((a, b) => a.localeCompare(b))
    .map((c) => {
      const active = query.group === c;
      return `<button data-act="${active ? "group-remove" : "group-set"}" data-field="${escapeAttr(c)}" role="menuitemcheckbox" aria-checked="${active}" class="${active ? "mdw-qt-checked" : ""}">${escapeHtml(c)}</button>`;
    })
    .join("");
  return `<hr>
    <span class="mdw-qt-submenu">
      <button data-act="submenu" role="menuitem" aria-haspopup="menu">Group by<span class="mdw-qt-submenu-arrow" aria-hidden="true">›</span></button>
      <span class="mdw-qt-menu-list" role="menu">${items}</span>
    </span>`;
}

const menuHtml = (
  filter: string,
  query?: Query,
  result?: Result,
) => `${filter}<span class="mdw-qt-actions">
  <button data-act="edit" class="mdw-qt-edit" title="Edit query" aria-pressed="false">${EDIT_ICON}</button>
  <span class="mdw-qt-menu">
    <button data-act="menu" class="mdw-qt-menu-btn" title="More actions" aria-haspopup="menu">⋯</button>
    <span class="mdw-qt-menu-list" role="menu">
      <button data-act="copy" role="menuitem">Copy as Markdown</button>
      <button data-act="copy-query" role="menuitem">Copy query</button>
      ${groupBySubmenu(query, result)}
    </span>
  </span>
  ${groupChipHtml(query?.group)}
</span>`;

function renderShell(
  id: string,
  inner: string,
  withMenu = true,
  filter = "",
  query?: Query,
  result?: Result,
): HTMLElement {
  const el = document.createElement("div");
  el.className = "mdw-qt";
  el.dataset.qid = id;
  el.innerHTML = inner;
  if (withMenu) {
    el.insertAdjacentHTML(
      "afterbegin",
      `<div class="mdw-qt-toolbar">${menuHtml(filter, query, result)}</div>`,
    );
  }
  return el;
}

function render(id: string, state: BlockState): HTMLElement {
  if (state.error) {
    return renderShell(
      id,
      `<div class="mdw-qt-error">${escapeHtml(state.error).replace(/\n/g, "<br>")}</div>`,
    );
  }
  if (state.isTree) return renderTree(id, state);
  const result = state.result!;
  const { query } = parseQuery(state.text);
  const grouped = !!result.groups;
  const visible = filterRows(result, state.search);
  const pageSize = grouped
    ? visible.rows.length
    : (query.page ?? visible.rows.length);
  const pageCount = Math.max(1, Math.ceil(visible.rows.length / pageSize));
  const page = Math.min(state.page, pageCount - 1);
  const start = page * pageSize;
  const rows = visible.rows.slice(start, start + pageSize);
  const noun = query.distinct ? "value" : "file";
  const plural = (n: number) => `${noun}${n === 1 ? "" : "s"}`;
  const count = state.search.trim()
    ? `${visible.rows.length} of ${result.total} ${plural(result.total)}`
    : result.total > result.rows.length
      ? `${result.rows.length} of ${result.total} ${noun}s`
      : `${result.total} ${plural(result.total)}`;
  const groupNote = visible.groups
    ? ` · ${visible.groups.length} group${visible.groups.length === 1 ? "" : "s"}`
    : "";
  const pager =
    pageCount > 1
      ? `<span class="mdw-qt-pager">
          <button data-act="prev" ${page === 0 ? "disabled" : ""} title="Previous page">‹</button>
          <span>${start + 1}–${Math.min(start + pageSize, visible.rows.length)}</span>
          <button data-act="next" ${page >= pageCount - 1 ? "disabled" : ""} title="Next page">›</button>
        </span>`
      : "";
  const filter = `<label class="mdw-qt-filter">
      ${FILTER_ICON}
      <input type="text" placeholder="Filter rows…" spellcheck="false" value="${escapeAttr(state.search)}" aria-label="Filter rows">
      <button data-act="clear-filter" title="Clear filter">×</button>
    </label>`;

  const head = result.columns
    .map((c) => {
      const i = query.sort.findIndex((s) => s.field === c);
      const term = query.sort[i];
      // Several sort terms: number each arrow by its priority.
      const rank =
        term && query.sort.length > 1
          ? `<sup class="mdw-qt-sort-rank">${i + 1}</sup>`
          : "";
      const arrow = term ? (term.dir === "asc" ? " ▲" : " ▼") + rank : "";
      return `<th data-act="sort" data-field="${escapeAttr(c)}" class="${term ? "mdw-qt-sorted" : ""}" title="Sort by ${escapeAttr(c)} (⇧-click to add to the sort)">${escapeHtml(c)}${arrow}</th>`;
    })
    .join("");

  const renderRow = (row: Result["rows"][number]) =>
    `<tr${row.path ? ` data-path="${escapeAttr(row.path)}"` : ""}${
      row.path && row.path === state.focusPath ? ' class="mdw-qt-focus"' : ""
    }>${row.cells
      .map((cell, i) => {
        const mode =
          row.path && !result.readonly?.[i]
            ? editMode(result.columns[i], cell)
            : null;
        const hint =
          mode === "field" || mode === "rename"
            ? ' title="Double-click to edit"'
            : "";
        const attrs = mode ? ` data-col="${i}" data-edit="${mode}"${hint}` : "";
        const format = query.columnFormats?.[i];
        return `<td${attrs}${format === "icon" ? ' class="mdw-qt-icon-cell"' : ""}>${mode ? renderEditableCell(cell, mode, format) : renderCell(cell, format)}</td>`;
      })
      .join("")}</tr>`;
  const empty = `<tbody><tr class="mdw-qt-empty"><td colspan="${result.columns.length}">${
    state.search.trim()
      ? `No rows match “${escapeHtml(state.search.trim())}”`
      : "No files match"
  }</td></tr></tbody>`;

  const canCreate = newFileFolder(query) !== undefined && !state.search.trim();
  let body: string;
  if (visible.groups) {
    if (!state.foldInit) {
      state.foldInit = true;
      visible.groups.forEach((g) => {
        if (!g.open) state.collapsed.add(groupLabel(g.value, query.group!));
      });
    }
    body = visible.groups.length
      ? visible.groups
          .map((g, gi) => {
            const label = groupLabel(g.value, query.group!);
            const folded = state.collapsed.has(label);
            // Files can only be seeded with a real value, so the null group has no "+ New".
            const newBtn =
              canCreate && !folded && groupSeedValue(g.value) !== undefined
                ? `<button data-act="new-file" data-gi="${gi}" class="mdw-qt-group-new" title="New file in this group">${PLUS_ICON}<span>New</span></button>`
                : "";
            return `<tbody class="mdw-qt-group${folded ? " mdw-qt-folded" : ""}" data-gi="${gi}">
              <tr class="mdw-qt-group-head" data-act="group" data-group="${escapeAttr(label)}" aria-expanded="${!folded}" title="Click to ${folded ? "expand" : "collapse"} · ⌥-click for all">
                <td colspan="${result.columns.length}"><div class="mdw-qt-band">
                  ${CHEVRON_ICON}
                  <span class="mdw-qt-group-label">${renderGroupValue(g.value, query.group!)}</span>
                  <span class="mdw-qt-group-count">${g.rows.length}</span>
                  ${newBtn}
                </div></td>
              </tr>
              ${folded ? "" : g.rows.map((i) => renderRow(visible.rows[i])).join("")}
            </tbody>`;
          })
          .join("")
      : empty;
  } else {
    body = rows.length
      ? `<tbody>${rows.map(renderRow).join("")}</tbody>`
      : empty;
    // Notion-style "+ New" row, only where a created file would land somewhere obvious.
    if (canCreate) {
      body += `<tbody class="mdw-qt-new"><tr><td colspan="${result.columns.length}">
        <button data-act="new-file" class="mdw-qt-new-btn" title="Create a new file matching this query">${PLUS_ICON}<span>New</span></button>
      </td></tr></tbody>`;
    }
  }

  return renderShell(
    id,
    `<div class="mdw-qt-scroll"><table><thead><tr>${head}</tr></thead>${body}</table></div>
    <div class="mdw-qt-footer">
      <span class="mdw-qt-count">${count}${groupNote}</span>
      ${pager}
    </div>`,
    true,
    filter,
    query,
    result,
  );
}

// ---------------------------------------------------------------------------
// Tree blocks

/** Height of one tree line; keep in sync with `.mdw-tree-node` in style.css. */
const TREE_LINE_PX = 22;

const COLLAPSE_ALL_ICON =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M9 9H4v1h5V9z"/><path fill-rule="evenodd" d="M5 3l1-1h7l1 1v7l-1 1h-2v2l-1 1H3l-1-1V6l1-1h2V3zm1 2h4l1 1v4h2V3H6v2zm4 1H3v7h7V6z"/></svg>';
const EXPAND_ALL_ICON =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M9 9H7V7H6v2H4v1h2v2h1v-2h2V9z"/><path fill-rule="evenodd" d="M5 3l1-1h7l1 1v7l-1 1h-2v2l-1 1H3l-1-1V6l1-1h2V3zm1 2h4l1 1v4h2V3H6v2zm4 1H3v7h7V6z"/></svg>';

const TREE_CHEVRON =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M10.072 8.024L5.715 3.667l.618-.62L11 7.716v.618L6.333 13l-.618-.619 4.357-4.357z"/></svg>';

/**
 * A ```tree block: one condensed line per file, indented by depth
 * like a file explorer. Click a line to open its file, the chevron to fold.
 */
function renderTree(id: string, state: BlockState): HTMLElement {
  const tree = state.tree!;
  const { maxHeight, columnFormats } = parseQuery(state.text).query;
  const lines: string[] = [];
  // A flat list has nothing to fold, so its lines keep no room for a chevron.
  const foldable = tree.nodes.filter((n) => n.hasChildren);
  const shown = filterTree(tree.nodes, state.search);
  const searching = shown !== null;
  let hiddenBelow = Infinity;
  for (const [ni, n] of tree.nodes.entries()) {
    // While filtering, every match shows, folded or not.
    if (searching) {
      if (!shown.has(ni)) continue;
    } else if (n.depth > hiddenBelow) continue;
    hiddenBelow = Infinity;
    const folded = !searching && state.collapsed.has(n.key);
    if (folded) hiddenBelow = n.depth;
    // An ancestor kept only so a match keeps its place is dimmed, like `where` context.
    const context = n.context || (searching && !shown.get(ni));
    const indent = '<span class="mdw-tree-indent"></span>'.repeat(n.depth);
    const twisty = n.hasChildren
      ? `<span class="mdw-tree-twisty" data-act="tree-toggle" data-key="${escapeAttr(n.key)}" aria-expanded="${!folded}" title="Click to ${folded ? "expand" : "collapse"} · ⌥-click for all">${TREE_CHEVRON}</span>`
      : foldable.length
        ? '<span class="mdw-tree-twisty mdw-tree-leaf"></span>'
        : "";
    const cells = n.cells
      .map((c, i) => {
        // Clickable controls only: a plain click on the line opens the file,
        // so double-click text editing would clash with it.
        const mode = tree.readonly?.[i] ? null : editMode(tree.columns[i], c);
        const format = columnFormats?.[i];
        if (mode === "relation" || mode === "bool" || mode === "array")
          return `<span class="mdw-tree-cell" data-col="${i}" data-edit="${mode}">${renderEditableCell(c, mode, format)}</span>`;
        if (c.kind === "null" || (c.kind === "relation" && !c.items.some((it) => !it.hidden)))
          return "";
        return `<span class="mdw-tree-cell">${renderCell(c, format)}</span>`;
      })
      .join("");
    const name = cells || `<span class="mdw-tree-cell">${escapeHtml(n.path.split("/").pop()!.replace(/\.md$/, ""))}</span>`;
    lines.push(
      `<div class="mdw-tree-node${context ? " mdw-tree-context" : ""}" data-tree-path="${escapeAttr(n.path)}" title="${escapeAttr(n.path)}${context ? " (does not match, shown for context)" : ""}">${indent}${twisty}${name}</div>`,
    );
  }
  const body = lines.length
    ? lines.join("")
    : `<div class="mdw-qt-status">${
        searching
          ? `No lines match “${escapeHtml(state.search.trim())}”`
          : "No files match"
      }</div>`;
  const matched = searching
    ? new Set(
        [...shown].filter(([i, hit]) => hit && !tree.nodes[i].context).map(([i]) => tree.nodes[i].path),
      ).size
    : tree.total;
  const count = searching
    ? `${matched} of ${tree.total} match${tree.total === 1 ? "" : "es"}`
    : `${tree.total} match${tree.total === 1 ? "" : "es"}`;
  const filter = `<label class="mdw-qt-filter">
      ${FILTER_ICON}
      <input type="text" placeholder="Filter…" spellcheck="false" value="${escapeAttr(state.search)}" aria-label="Filter lines">
      <button data-act="clear-filter" title="Clear filter">×</button>
    </label>`;
  // Collapse all while anything is open, expand all once everything is folded.
  const allFolded = foldable.length > 0 && foldable.every((n) => state.collapsed.has(n.key));
  const foldAll = foldable.length
    ? allFolded
      ? `<button data-act="tree-expand" class="mdw-tree-foldall" title="Expand all">${EXPAND_ALL_ICON}</button>`
      : `<button data-act="tree-collapse" class="mdw-tree-foldall" title="Collapse all">${COLLAPSE_ALL_ICON}</button>`
    : "";
  const el = document.createElement("div");
  el.className = "mdw-qt mdw-tree";
  el.dataset.qid = id;
  el.innerHTML = `<div class="mdw-qt-toolbar">${filter}<span class="mdw-qt-actions">
      ${foldAll}
      <button data-act="edit" class="mdw-qt-edit" title="Edit query" aria-pressed="false">${EDIT_ICON}</button>
      <span class="mdw-qt-menu">
        <button data-act="menu" class="mdw-qt-menu-btn" title="More actions" aria-haspopup="menu">⋯</button>
        <span class="mdw-qt-menu-list" role="menu">
          <button data-act="tree-expand" role="menuitem">Expand all</button>
          <button data-act="tree-collapse" role="menuitem">Collapse all</button>
          <hr>
          <button data-act="copy-query" role="menuitem">Copy query</button>
        </span>
      </span>
    </span></div>
    <div class="mdw-tree-body${maxHeight ? " mdw-tree-capped" : ""}"${
      maxHeight
        ? ` style="max-height: ${"px" in maxHeight ? maxHeight.px : maxHeight.lines * TREE_LINE_PX + 4}px"`
        : ""
    }>${body}</div>
    <div class="mdw-qt-footer"><span class="mdw-qt-count">${count}</span></div>`;
  return el;
}

/**
 * The tree lines to show for a free-text `search`, or `null` when it is blank:
 * each node index maps to `true` when the line contains every word, or to
 * `false` when it is only kept as the ancestor of a match.
 */
function filterTree(nodes: TreeResult["nodes"], search: string): Map<number, boolean> | null {
  const terms = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return null;
  const shown = new Map<number, boolean>();
  const path: number[] = [];
  nodes.forEach((n, i) => {
    path.length = n.depth;
    path.push(i);
    const hay = (n.cells.map(cellText).join("\n") + "\n" + n.path).toLowerCase();
    if (!terms.every((t) => hay.includes(t))) return;
    for (const a of path) if (!shown.has(a)) shown.set(a, false);
    shown.set(i, true);
  });
  return shown;
}

const PLUS_ICON =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M7.75 2a.75.75 0 0 1 .75.75V7h4.25a.75.75 0 0 1 0 1.5H8.5v4.25a.75.75 0 0 1-1.5 0V8.5H2.75a.75.75 0 0 1 0-1.5H7V2.75A.75.75 0 0 1 7.75 2Z"/></svg>';

const FILTER_ICON =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M10.68 11.74a6 6 0 0 1-7.922-8.982 6 6 0 0 1 8.982 7.922l3.04 3.04a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215ZM11.5 7a4.499 4.499 0 1 0-8.997 0A4.499 4.499 0 0 0 11.5 7Z"/></svg>';

/**
 * Keeps the rows whose visible cells contain every word of `search`
 * (case-insensitive). Groups are re-pointed at the kept rows and emptied
 * groups dropped, so the folding headers stay accurate.
 */
function filterRows(
  result: Result,
  search: string,
): Pick<Result, "rows" | "groups"> {
  const terms = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return result;
  const index = new Map<number, number>();
  const rows: Result["rows"] = [];
  result.rows.forEach((row, i) => {
    const hay = (
      row.cells.map(cellText).join("\n") +
      "\n" +
      row.path
    ).toLowerCase();
    if (terms.every((t) => hay.includes(t))) {
      index.set(i, rows.length);
      rows.push(row);
    }
  });
  const groups = result.groups
    ?.map((g) => ({
      value: g.value,
      open: g.open,
      rows: g.rows.filter((i) => index.has(i)).map((i) => index.get(i)!),
    }))
    .filter((g) => g.rows.length);
  return { rows, groups };
}

function renderCell(cell: Cell, format?: ColumnFormat): string {
  switch (cell.kind) {
    case "null":
      return '<span class="mdw-qt-null">—</span>';
    case "string":
      return escapeHtml(cell.value);
    case "url":
      return `<a href="${escapeAttr(cell.value)}">${escapeHtml(cell.value)}</a>`;
    case "number":
      return `<span class="mdw-qt-number">${cell.value}</span>`;
    case "bool":
      return cell.value
        ? '<span class="mdw-qt-bool">✓</span>'
        : '<span class="mdw-qt-null">—</span>';
    case "date": {
      const d = new Date(cell.value);
      return `<time datetime="${cell.value}" title="${d.toLocaleString()}">${relativeTime(d)}</time>`;
    }
    case "array":
      return cell.value
        .map((v) => `<span class="mdw-qt-pill">${escapeHtml(v)}</span>`)
        .join("");
    case "object":
      return `<code>${escapeHtml(cell.value)}</code>`;
    case "relation": {
      const shown = cell.items.filter((it) => !it.hidden);
      if (!shown.length) return '<span class="mdw-qt-null">—</span>';
      return shown
        .map((it) =>
          iconOnly(it, format)
            ? `<span class="mdw-qt-rel mdw-qt-rel-icon" data-rel-path="${escapeAttr(it.path!)}" title="${escapeAttr(it.label ?? it.value)} · ⌘-click to open">${iconHtml(it.icon!, it.colour)}</span>`
            : it.path
              ? `<span class="mdw-qt-pill mdw-qt-rel" data-rel-path="${escapeAttr(it.path)}"${colourAttr(it.colour)} title="⌘-click to open">${relContent(it, format)}</span>`
              : `<span class="mdw-qt-pill mdw-qt-rel mdw-qt-rel-missing" title="No such option">${escapeHtml(it.value)}</span>`,
        )
        .join("");
    }
    case "links":
      return cell.items
        .map(
          (it) =>
            `<span class="mdw-qt-pill mdw-qt-rel" data-rel-path="${escapeAttr(it.path)}" title="⌘-click to open">${escapeHtml(it.value)}</span>`,
        )
        .join("");
  }
}

type RelItem = Extract<Cell, { kind: "relation" }>["items"][number];

/** A relation value's pill content: its `$icon`, then its label, unless the column's `:label` drops the icon. */
function relContent(it: RelItem, format?: ColumnFormat): string {
  const icon = format !== "label" && it.icon ? iconHtml(it.icon, it.colour) : "";
  return icon + escapeHtml(it.label ?? it.value);
}

/** A `:icon` column draws a value as its icon alone; values without an `$icon` keep their pill. */
function iconOnly(it: RelItem, format?: ColumnFormat): boolean {
  return format === "icon" && !!it.path && !!it.icon;
}

/** Text key used to remember folded groups and to label the empty group. */
function groupLabel(value: Cell, field: string): string {
  return value.kind === "null" ? `No ${field}` : cellText(value);
}

/** The primitive a file created from this group should carry, if any. */
function groupSeedValue(value: Cell): string | number | boolean | undefined {
  switch (value.kind) {
    case "string":
    case "url":
    case "number":
    case "bool":
    case "date":
      return value.value;
    case "relation":
      return value.items[0]?.value;
    default:
      return undefined;
  }
}

/** Draws a group's value the way its cell would look, with a few header-specific tweaks. */
function renderGroupValue(value: Cell, field: string): string {
  switch (value.kind) {
    case "null":
      return `<span class="mdw-qt-group-empty">${escapeHtml(groupLabel(value, field))}</span>`;
    case "bool":
      return `<span class="mdw-qt-group-bool">${value.value ? CHECK_ICON : UNCHECK_ICON}<span>${value.value ? "Yes" : "No"}</span></span>`;
    case "relation": {
      const it = value.items[0];
      if (!it)
        return `<span class="mdw-qt-group-empty">${escapeHtml(groupLabel(value, field))}</span>`;
      const pill = it.path
        ? `<span class="mdw-qt-pill mdw-qt-rel" data-rel-path="${escapeAttr(it.path)}"${colourAttr(it.colour)} title="⌘-click to open">${it.icon ? iconHtml(it.icon, it.colour) : ""}${escapeHtml(it.value)}</span>`
        : `<span class="mdw-qt-pill mdw-qt-rel mdw-qt-rel-missing" title="No such option">${escapeHtml(it.value)}</span>`;
      const title =
        it.label && it.label !== it.value
          ? `<span class="mdw-qt-group-title">${escapeHtml(it.label)}</span>`
          : "";
      return pill + title;
    }
    case "string":
      return `<span class="mdw-qt-group-text">${escapeHtml(value.value)}</span>`;
    default:
      return renderCell(value);
  }
}

/**
 * Gives empty cells the shape of their column (checkbox, pills, relation) when
 * every non-empty cell in it agrees, so a value can be added in place.
 */
function normalizeColumns(result: Result): Result {
  result.columns.forEach((column, i) => {
    if (column.startsWith("file.") || result.readonly?.[i]) return;
    let shape: Cell | undefined;
    for (const row of result.rows) {
      const c = row.cells[i];
      if (c.kind === "null") continue;
      if (c.kind !== "bool" && c.kind !== "array" && c.kind !== "relation")
        return;
      if (shape && shape.kind !== c.kind) return;
      shape = shape ?? c;
    }
    if (!shape) return;
    for (const row of result.rows) {
      if (row.cells[i].kind !== "null" || !row.path) continue;
      row.cells[i] =
        shape.kind === "bool"
          ? { kind: "bool", value: false }
          : shape.kind === "array"
            ? { kind: "array", value: [] }
            : {
                kind: "relation",
                items: [],
                relation: (shape as Extract<Cell, { kind: "relation" }>)
                  .relation,
              };
    }
  });
  return result;
}

/**
 * Cells of editable rows get controls: checkboxes, removable pills, dropdown-like relations.
 * `format` is the column's `:icon` / `:label` suffix: how relation values show.
 */
function renderEditableCell(cell: Cell, mode: EditMode, format?: ColumnFormat): string {
  switch (mode) {
    case "bool": {
      const checked = cell.kind === "bool" && cell.value;
      return `<label class="mdw-qt-check-host" data-act="toggle"><input type="checkbox" class="mdw-qt-check" ${checked ? "checked" : ""} aria-label="Toggle"></label>`;
    }
    case "array": {
      const values = cell.kind === "array" ? cell.value : [];
      return `<span class="mdw-qt-pills">${values
        .map((v, i) => removablePill(escapeHtml(v), "arr-remove", i))
        .join("")}${addButton("arr-add")}</span>`;
    }
    case "relation": {
      if (cell.kind !== "relation") return renderCell(cell, format);
      // Icon only, with the label as a tooltip; a click opens the picker.
      const iconSelect = (it: RelItem) =>
        `<span class="mdw-qt-select mdw-qt-select-icon" data-act="rel-pick" title="${escapeAttr(`${it.label ?? it.value} · click to change`)}"><span class="mdw-qt-rel-icon" data-rel-path="${escapeAttr(it.path!)}">${iconHtml(it.icon!, it.colour)}</span></span>`;
      if (!cell.relation.multi) {
        const it = cell.items[0]?.hidden ? undefined : cell.items[0];
        if (it && iconOnly(it, format)) return iconSelect(it);
        const inner = it
          ? `<span class="mdw-qt-sel-text${it.path ? "" : " mdw-qt-rel-missing"}"${it.path ? ` data-rel-path="${escapeAttr(it.path)}"` : ""}${colourAttr(it.colour)}>${relContent(it, format)}</span>`
          : '<span class="mdw-qt-null">—</span>';
        return `<span class="mdw-qt-select" data-act="rel-pick" title="Click to change">${inner}<span class="mdw-qt-sel-chevron" aria-hidden="true">▾</span></span>`;
      }
      // Hidden values keep their index, so removing a pill still removes the right value.
      return `<span class="mdw-qt-pills">${cell.items
        .map((it, i) =>
          it.hidden
            ? ""
            : iconOnly(it, format)
            ? iconSelect(it)
            : removablePill(
                relContent(it, format),
                "rel-remove",
                i,
                it.path
                  ? `mdw-qt-rel" data-rel-path="${escapeAttr(it.path)}`
                  : "mdw-qt-rel mdw-qt-rel-missing",
                colourAttr(it.colour),
              ),
        )
        .join("")}${addButton("rel-pick")}</span>`;
    }
    default:
      return renderCell(cell, format);
  }
}

function removablePill(
  html: string,
  act: string,
  index: number,
  extraClass = "",
  attrs = "",
): string {
  return `<span class="mdw-qt-pill mdw-qt-pill-rm ${extraClass}"${attrs}><span>${html}</span><button class="mdw-qt-pill-x" data-act="${act}" data-idx="${index}" title="Remove" aria-label="Remove">✕</button></span>`;
}

/** ` data-colour="…"` for a relation item's `$colour`, which the stylesheet turns into a tint. */
function colourAttr(colour: string | undefined): string {
  return colour ? ` data-colour="${escapeAttr(colour)}"` : "";
}

function addButton(act: string): string {
  return `<button class="mdw-qt-pill-add" data-act="${act}" title="Add" aria-label="Add">+</button>`;
}

function cellText(cell: Cell): string {
  switch (cell.kind) {
    case "null":
      return "";
    case "bool":
      return cell.value ? "true" : "false";
    case "date":
      return cell.value.slice(0, 10);
    case "array":
      return cell.value.join(", ");
    case "relation":
      return cell.items
        .filter((i) => !i.hidden)
        .map((i) => i.label ?? i.value)
        .join(", ");
    case "links":
      return cell.items.map((i) => i.value).join(", ");
    default:
      return String(cell.value);
  }
}

export function relativeTime(date: Date): string {
  const diff = date.getTime() - Date.now();
  const abs = Math.abs(diff);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (abs < minute) return "just now";
  if (abs < hour) return rtf.format(Math.round(diff / minute), "minute");
  if (abs < day) return rtf.format(Math.round(diff / hour), "hour");
  if (abs < 30 * day) return rtf.format(Math.round(diff / day), "day");
  if (abs < 365 * day)
    return rtf.format(Math.round(diff / (30 * day)), "month");
  return rtf.format(Math.round(diff / (365 * day)), "year");
}

function toMarkdown(result: Result, rows: Result["rows"]): string {
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const lines = [
    `| ${result.columns.map(esc).join(" | ")} |`,
    `| ${result.columns.map(() => "---").join(" | ")} |`,
    ...rows.map(
      (r) => `| ${r.cells.map((c) => esc(cellText(c))).join(" | ")} |`,
    ),
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// In-place editing

type EditMode = "field" | "rename" | "relation" | "bool" | "array";

/** Whether a cell can be edited: frontmatter scalars/arrays and `file.name`. */
function editMode(column: string, cell: Cell): EditMode | null {
  if (column === "file.name") return "rename";
  if (column.startsWith("file.")) return null;
  if (cell.kind === "relation") return "relation";
  if (cell.kind === "bool") return "bool";
  if (cell.kind === "array") return "array";
  return cell.kind === "object" ? null : "field";
}

interface CellContext {
  root: HTMLElement;
  state: BlockState;
  /** The editable cell: a table `td`, or a span on a tree line. */
  td: HTMLElement;
  record: Result["rows"][number];
  col: number;
  cell: Cell;
}

/** The block's column names, for a table or a tree. */
function columnsOf(state: BlockState): string[] {
  return state.result?.columns ?? state.tree?.columns ?? [];
}

function cellContext(target: HTMLElement): CellContext | undefined {
  const td = target.closest<HTMLElement>(".mdw-qt [data-edit]");
  if (!td) return undefined;
  const root = td.closest<HTMLElement>(".mdw-qt")!;
  const state = blocks.get(root.dataset.qid!);
  const path =
    td.closest<HTMLElement>("tr[data-path]")?.dataset.path ??
    td.closest<HTMLElement>("[data-tree-path]")?.dataset.treePath;
  const rows = state?.result?.rows ?? state?.tree?.nodes;
  if (!state || !rows || !path) return undefined;
  const col = Number(td.dataset.col);
  const record = rows.find((r) => r.path === path);
  const cell = record?.cells[col];
  return record && cell ? { root, state, td, record, col, cell } : undefined;
}

function openRelationEditor(
  td: HTMLElement,
  root: HTMLElement,
  state: BlockState,
  record: Result["rows"][number],
  col: number,
  options: PickerOption[],
): void {
  const cell = record.cells[col];
  if (cell.kind !== "relation") return;
  const rel = cell.relation;
  const field = columnsOf(state)[col];
  const id = root.dataset.qid!;
  editingBlock = id;
  td.classList.add("mdw-qt-editing-cell");
  openRelationPicker({
    anchor: td,
    options,
    selected: cell.items.map((i) => i.value),
    multi: rel.multi,
    onClose: (values, created, changed) => {
      editingBlock = undefined;
      td.classList.remove("mdw-qt-editing-cell");
      if (changed) {
        record.cells[col] = {
          kind: "relation",
          relation: rel,
          items: values.map((v) => {
            const o = options.find((o) => o.value === v);
            return {
              value: v,
              path: o?.path || undefined,
              label: o && o.label !== v ? o.label : undefined,
            };
          }),
        };
        host?.post({
          type: "setRelation",
          path: record.path,
          field,
          values,
          relation: rel,
          create: created,
        });
      }
      replaceContent(root, render(id, state));
      if (deferredRender.delete(id)) state.apply(render(id, state));
    },
  });
}

/** Block id whose table currently hosts an input; results are held back meanwhile. */
let editingBlock: string | undefined;
const deferredRender = new Set<string>();

function onDoubleClick(e: MouseEvent): void {
  const ctx = cellContext(e.target as HTMLElement);
  if (!ctx || ctx.td.querySelector("input:not([type=checkbox])")) return;
  const mode = ctx.td.dataset.edit as EditMode;
  // Booleans, lists and relations have their own single-click controls.
  if (mode !== "field" && mode !== "rename") return;
  e.preventDefault();
  e.stopPropagation();
  beginEdit(ctx.td, ctx.root, ctx.state, ctx.record, ctx.col);
}

/** Single-click controls inside editable cells. Returns false when `act` is not a cell action. */
function cellAction(act: string, target: HTMLElement): boolean {
  const ctx = cellContext(target);
  if (!ctx) return false;
  const { root, state, td, record, col, cell } = ctx;
  const idx = Number(
    target.closest<HTMLElement>("[data-idx]")?.dataset.idx ?? -1,
  );
  switch (act) {
    case "toggle":
      commitEdit(
        root,
        state,
        record,
        col,
        cell.kind === "bool" && cell.value ? "false" : "true",
      );
      return true;
    case "arr-remove": {
      if (cell.kind !== "array") return true;
      const rest = cell.value.filter((_, i) => i !== idx);
      commitEdit(
        root,
        state,
        record,
        col,
        rest.length ? rest.join(", ") : "[]",
      );
      return true;
    }
    case "arr-add":
      beginArrayAdd(ctx);
      return true;
    case "rel-remove": {
      if (cell.kind !== "relation") return true;
      const values = cell.items.filter((_, i) => i !== idx).map((i) => i.value);
      record.cells[col] = {
        ...cell,
        items: cell.items.filter((_, i) => i !== idx),
      };
      host?.post({
        type: "setRelation",
        path: record.path,
        field: columnsOf(state)[col],
        values,
        relation: cell.relation,
        create: [],
      });
      replaceContent(root, render(root.dataset.qid!, state));
      return true;
    }
    case "rel-pick": {
      if (cell.kind !== "relation" || editingBlock) return true;
      void fetchOptions(cell.relation).then((options) => {
        if (td.isConnected)
          openRelationEditor(td, root, state, record, col, options);
      });
      return true;
    }
  }
  return false;
}

/** Appends an input to a list cell; Enter adds one value. */
function beginArrayAdd({
  root,
  state,
  td,
  record,
  col,
  cell,
}: CellContext): void {
  const values = cell.kind === "array" ? cell.value : [];
  const pills = td.querySelector<HTMLElement>(".mdw-qt-pills");
  if (!pills || pills.querySelector("input")) return;
  const id = root.dataset.qid!;
  editingBlock = id;
  td.classList.add("mdw-qt-editing-cell");
  pills.querySelector(".mdw-qt-pill-add")?.remove();
  const input = document.createElement("input");
  input.className = "mdw-qt-pill-input";
  input.placeholder = "Add…";
  input.spellcheck = false;
  pills.appendChild(input);

  let done = false;
  const finish = (commit: boolean) => {
    if (done) return;
    done = true;
    editingBlock = undefined;
    const value = input.value.trim();
    if (commit && value)
      commitEdit(root, state, record, col, [...values, value].join(", "));
    else replaceContent(root, render(id, state));
    if (deferredRender.delete(id)) state.apply(render(id, state));
  };
  isolateInput(input);
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      finish(true);
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      finish(false);
    }
  });
  input.addEventListener("blur", () => finish(true));
  input.focus();
}

function beginEdit(
  td: HTMLElement,
  root: HTMLElement,
  state: BlockState,
  record: Result["rows"][number],
  col: number,
): void {
  const cell = record.cells[col];
  const initial = cellText(cell);
  editingBlock = root.dataset.qid;
  td.classList.add("mdw-qt-editing-cell");
  td.innerHTML = "";
  const input = document.createElement("input");
  input.className = "mdw-qt-input";
  input.type = "text";
  input.value = initial;
  input.spellcheck = false;
  input.placeholder =
    cell.kind === "array"
      ? "a, b, c"
      : cell.kind === "date"
        ? "YYYY-MM-DD"
        : "";
  td.appendChild(input);

  let done = false;
  const finish = (commit: boolean) => {
    if (done) return;
    done = true;
    editingBlock = undefined;
    const value = input.value;
    if (commit && value !== initial) {
      commitEdit(root, state, record, col, value);
    } else {
      replaceContent(root, render(root.dataset.qid!, state));
    }
    if (deferredRender.delete(root.dataset.qid!)) {
      state.apply(render(root.dataset.qid!, state));
    }
  };

  // Keep ProseMirror/CodeMirror from seeing keystrokes meant for the input.
  isolateInput(input);
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      finish(true);
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      finish(false);
    }
  });
  input.addEventListener("blur", () => finish(true));
  input.focus();
  input.select();
}

/**
 * Turns the "+ New" row into a name input. Like the explorer, the name is
 * validated as you type and the file is only created on Enter.
 */
function beginNewFile(
  root: HTMLElement,
  state: BlockState,
  groupIndex?: number,
): void {
  const id = root.dataset.qid!;
  if (!state.result) return;
  let td = root.querySelector<HTMLElement>(".mdw-qt-new td");
  let seed: { field: string; value: string | number | boolean } | undefined;
  if (groupIndex !== undefined) {
    // Grouped tables get an input row at the end of the clicked group.
    const { query } = parseQuery(state.text);
    const group = filterRows(state.result, state.search).groups?.[groupIndex];
    const value = group && groupSeedValue(group.value);
    const tbody = root.querySelector<HTMLElement>(
      `tbody.mdw-qt-group[data-gi="${groupIndex}"]`,
    );
    if (!query.group || value === undefined || !tbody) return;
    seed = { field: query.group, value };
    const tr = document.createElement("tr");
    tr.className = "mdw-qt-new";
    tr.innerHTML = `<td colspan="${state.result.columns.length}"></td>`;
    tbody.appendChild(tr);
    td = tr.firstElementChild as HTMLElement;
  }
  if (!td) return;
  editingBlock = id;
  td.innerHTML = "";
  td.classList.add("mdw-qt-new-editing");
  const wrap = document.createElement("div");
  wrap.className = "mdw-qt-new-form";
  const input = document.createElement("input");
  input.className = "mdw-qt-input";
  input.type = "text";
  input.spellcheck = false;
  input.placeholder = "File name";
  input.setAttribute("aria-label", "New file name");
  const error = document.createElement("div");
  error.className = "mdw-qt-new-error";
  error.hidden = true;
  wrap.append(input, error);
  td.appendChild(wrap);

  let context: NewFileContext | undefined;
  let names: string[] = [];
  let loaded = false;
  void fetchNewFileContext(state.text).then((c) => {
    loaded = true;
    context = c;
    names = c?.names ?? [];
    if (!c) {
      input.disabled = true;
      setError("This query cannot create files.");
    } else {
      input.placeholder = c.folder
        ? `File name (in ${c.folder}/)`
        : "File name";
      validate();
    }
  });

  const setError = (msg: string | undefined) => {
    error.textContent = msg ?? "";
    error.hidden = !msg;
    wrap.classList.toggle("mdw-qt-invalid", !!msg);
  };
  // Blank is only an error once the user has typed something.
  let touched = false;
  const validate = (): string | undefined => {
    const problem = validateName(input.value, names);
    setError(touched || input.value ? problem : undefined);
    return problem;
  };

  let done = false;
  const finish = (commit: boolean) => {
    if (done) return;
    done = true;
    editingBlock = undefined;
    const value = input.value.trim();
    if (commit && loaded && context && value && !validateName(value, names)) {
      const reqId = `f${++seq}`;
      pending.set(reqId, id);
      host?.post({
        type: "createFile",
        id: reqId,
        text: state.text,
        name: value,
        frontmatter: host.frontmatter(),
        seed,
      });
      td.classList.remove("mdw-qt-new-editing");
      td.innerHTML = `<span class="mdw-qt-status">Creating ${escapeHtml(value)}.md…</span>`;
    } else {
      replaceContent(root, render(id, state));
    }
    if (deferredRender.delete(id)) state.apply(render(id, state));
  };

  isolateInput(input);
  input.addEventListener("input", () => {
    touched = true;
    validate();
  });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      touched = true;
      if (!validate()) finish(true);
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      finish(false);
    }
  });
  // Clicking away commits a valid name and drops an invalid one, like the explorer.
  input.addEventListener("blur", () =>
    validateName(input.value, names) ? finish(false) : finish(true),
  );
  input.focus();
}

function allGroupLabels(state: BlockState): string[] {
  if (!state.result?.groups) return [];
  const { query } = parseQuery(state.text);
  return state.result.groups.map((g) => groupLabel(g.value, query.group ?? ""));
}

/** Shows a creation failure in the "+ New" row until the next render. */
function showNewFileError(id: string, message: string): void {
  const state = blocks.get(id);
  const root = document.querySelector<HTMLElement>(`.mdw-qt[data-qid="${id}"]`);
  if (!state || !root) return;
  replaceContent(root, render(id, state));
  // Grouped tables have no standing "+ New" row, so the error lands in the footer.
  const slot =
    root.querySelector<HTMLElement>(".mdw-qt-new td") ??
    root.querySelector<HTMLElement>(".mdw-qt-footer");
  slot?.insertAdjacentHTML(
    "beforeend",
    `<div class="mdw-qt-new-error">${escapeHtml(message)}</div>`,
  );
}

/** Applies `value` optimistically and asks the host to persist it. */
function commitEdit(
  root: HTMLElement,
  state: BlockState,
  record: Result["rows"][number],
  col: number,
  value: string,
): void {
  const id = root.dataset.qid!;
  const column = columnsOf(state)[col];
  const previous = record.cells[col];
  if (column === "file.name") {
    const name = value.trim();
    if (!name) {
      replaceContent(root, render(id, state));
      return;
    }
    record.cells[col] = { kind: "string", value: name };
    host?.post({ type: "renameFile", path: record.path, value: name });
  } else {
    record.cells[col] = optimisticCell(value, previous);
    host?.post({
      type: "setField",
      path: record.path,
      field: column,
      value,
      kind: previous.kind,
    });
  }
  replaceContent(root, render(id, state));
}

function optimisticCell(value: string, previous: Cell): Cell {
  const text = value.trim();
  if (!text) return { kind: "null" };
  switch (previous.kind) {
    case "bool":
      return { kind: "bool", value: /^(true|yes|on|1|✓|x)$/i.test(text) };
    case "number":
      return Number.isFinite(Number(text))
        ? { kind: "number", value: Number(text) }
        : { kind: "string", value: text };
    case "array":
      return {
        kind: "array",
        value: text
          .replace(/^\[|\]$/g, "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      };
    case "date": {
      const d = new Date(text);
      return Number.isNaN(d.getTime())
        ? { kind: "string", value: text }
        : { kind: "date", value: d.toISOString() };
    }
    case "url":
    case "string":
      return /^https?:\/\/\S+$/i.test(text)
        ? { kind: "url", value: text }
        : { kind: "string", value };
    default: {
      if (/^-?\d+(\.\d+)?$/.test(text))
        return { kind: "number", value: Number(text) };
      if (/^(true|false)$/i.test(text))
        return { kind: "bool", value: text.toLowerCase() === "true" };
      return { kind: "string", value: text };
    }
  }
}

function onClick(e: MouseEvent): void {
  const target = e.target as HTMLElement;
  const root = target.closest<HTMLElement>(".mdw-qt");
  if (!root) {
    closeMenus();
    return;
  }
  const id = root.dataset.qid!;
  const state = blocks.get(id);
  if (!state) return;

  // cmd/ctrl+click a relation pill opens its target, even inside a control.
  const pill = target.closest<HTMLElement>("[data-rel-path]");
  if (pill && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    e.stopPropagation();
    host?.post({ type: "openFile", path: pill.dataset.relPath });
    return;
  }

  const action = target.closest<HTMLElement>("[data-act]")?.dataset.act;
  if (action) {
    e.preventDefault();
    e.stopPropagation();
    if (action !== "menu" && action !== "submenu") closeMenus();
    if (cellAction(action, target)) return;
    switch (action) {
      case "menu": {
        const menu = target.closest<HTMLElement>(".mdw-qt-menu")!;
        const open = menu.classList.contains("open");
        closeMenus();
        if (!open) menu.classList.add("open");
        break;
      }
      case "submenu":
        target
          .closest<HTMLElement>(".mdw-qt-submenu")!
          .classList.toggle("open");
        break;
      case "edit": {
        const block = root.closest<HTMLElement>(".milkdown-code-block");
        const editing = !!block?.querySelector(".codemirror-host.hidden");
        block?.querySelector<HTMLElement>(".preview-toggle-button")?.click();
        syncEditToggle(block, editing);
        // On a long table the editor replaces rows that were above the fold.
        if (editing && block && block.getBoundingClientRect().top < 0) {
          block.scrollIntoView({ block: "start" });
        }
        break;
      }
      case "copy-query":
        void navigator.clipboard.writeText(state.text);
        break;
      case "tree-toggle": {
        const key = target.closest<HTMLElement>("[data-key]")!.dataset.key!;
        if (e.altKey) {
          // ⌥-click folds or unfolds every line, following the clicked one.
          if (state.collapsed.has(key)) state.collapsed.clear();
          else
            for (const n of state.tree?.nodes ?? [])
              if (n.hasChildren) state.collapsed.add(n.key);
        } else if (!state.collapsed.delete(key)) state.collapsed.add(key);
        replaceContent(root, render(id, state));
        break;
      }
      case "tree-expand":
        state.collapsed.clear();
        replaceContent(root, render(id, state));
        break;
      case "tree-collapse":
        for (const n of state.tree?.nodes ?? [])
          if (n.hasChildren) state.collapsed.add(n.key);
        replaceContent(root, render(id, state));
        break;
      case "new-file": {
        const gi = target.closest<HTMLElement>("[data-gi]")?.dataset.gi;
        beginNewFile(root, state, gi === undefined ? undefined : Number(gi));
        break;
      }
      case "group": {
        const label =
          target.closest<HTMLElement>("[data-group]")!.dataset.group!;
        if (e.altKey) {
          // ⌥-click folds or unfolds every group, following the clicked one.
          const labels = allGroupLabels(state);
          if (state.collapsed.has(label)) state.collapsed.clear();
          else labels.forEach((l) => state.collapsed.add(l));
        } else if (!state.collapsed.delete(label)) state.collapsed.add(label);
        replaceContent(root, render(id, state));
        break;
      }
      case "group-expand":
        state.collapsed.clear();
        replaceContent(root, render(id, state));
        break;
      case "group-collapse":
        allGroupLabels(state).forEach((l) => state.collapsed.add(l));
        replaceContent(root, render(id, state));
        break;
      case "group-sort": {
        const { query } = parseQuery(state.text);
        const dir = target.closest<HTMLElement>("[data-dir]")!.dataset
          .dir as SortDir;
        if (query.group)
          rewriteBlock(
            root,
            state.text,
            withGroupSort(state.text, query.group, dir),
          );
        break;
      }
      case "group-remove":
        rewriteBlock(root, state.text, withGroup(state.text, null));
        break;
      case "group-set": {
        const field =
          target.closest<HTMLElement>("[data-field]")!.dataset.field!;
        rewriteBlock(root, state.text, withGroup(state.text, field));
        break;
      }
      case "prev":
        state.page = Math.max(0, state.page - 1);
        replaceContent(root, render(id, state));
        break;
      case "next":
        state.page += 1;
        replaceContent(root, render(id, state));
        break;
      case "clear-filter":
        state.search = "";
        state.page = 0;
        replaceContent(root, render(id, state));
        root.querySelector<HTMLInputElement>(".mdw-qt-filter input")?.focus();
        break;
      case "copy": {
        if (!state.result) break;
        const { query } = parseQuery(state.text);
        const visible = filterRows(state.result, state.search);
        const pageSize = query.page ?? visible.rows.length;
        const page = Math.min(
          state.page,
          Math.max(0, Math.ceil(visible.rows.length / pageSize) - 1),
        );
        const rows = visible.rows.slice(page * pageSize, (page + 1) * pageSize);
        void navigator.clipboard.writeText(toMarkdown(state.result, rows));
        break;
      }
      case "sort": {
        const field =
          target.closest<HTMLElement>("[data-field]")!.dataset.field!;
        const { query } = parseQuery(state.text);
        const terms = e.shiftKey
          ? shiftClickSort(query, field)
          : clickSort(query, field);
        rewriteBlock(root, state.text, withSortTerms(state.text, terms));
        break;
      }
    }
    return;
  }

  // cmd/ctrl+click a row opens the file. Links inside cells go through the
  // regular link handler.
  if (target.closest("a[href]")) return;
  // A tree line opens on a plain click, like the file explorer.
  const node = target.closest<HTMLElement>("[data-tree-path]");
  if (node) {
    e.preventDefault();
    e.stopPropagation();
    host?.post({ type: "openFile", path: node.dataset.treePath });
    return;
  }
  const row = target.closest<HTMLElement>("tr[data-path]");
  if (row && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    e.stopPropagation();
    host?.post({ type: "openFile", path: row.dataset.path });
  }
}

function onMouseMove(e: MouseEvent): void {
  const target = e.target as HTMLElement;
  const row = target.closest?.("tr[data-path]");
  document.body.classList.toggle(
    "mdw-qt-mod-row",
    !!row && (e.metaKey || e.ctrlKey),
  );
}

// ---------------------------------------------------------------------------
// Footer filter

function filterInput(
  target: EventTarget | null,
): { input: HTMLInputElement; root: HTMLElement; id: string } | null {
  const input = target as HTMLInputElement | null;
  if (!input?.matches?.(".mdw-qt-filter input")) return null;
  const root = input.closest<HTMLElement>(".mdw-qt");
  return root ? { input, root, id: root.dataset.qid! } : null;
}

/** The filter box is re-created on every render, so wire it lazily on focus. */
function onFocusIn(e: FocusEvent): void {
  const hit = filterInput(e.target);
  if (!hit || hit.input.dataset.wired) return;
  hit.input.dataset.wired = "1";
  isolateInput(hit.input);
}

function onFilterInput(e: Event): void {
  const hit = filterInput(e.target);
  if (!hit) return;
  const state = blocks.get(hit.id);
  if (!state) return;
  state.search = hit.input.value;
  state.page = 0;
  replaceContent(hit.root, render(hit.id, state));
}

function onFilterKeydown(e: KeyboardEvent): void {
  const hit = filterInput(e.target);
  if (!hit || e.key !== "Escape") return;
  const state = blocks.get(hit.id);
  if (!state) return;
  e.preventDefault();
  e.stopPropagation();
  if (state.search) {
    state.search = "";
    state.page = 0;
    replaceContent(hit.root, render(hit.id, state));
    hit.root.querySelector<HTMLInputElement>(".mdw-qt-filter input")?.focus();
  } else {
    hit.input.blur();
  }
}

/** Reflects edit/result mode on the toggle (the block is re-rendered by Vue, so query the DOM). */
// Editing styles key off Milkdown's own `.codemirror-host.hidden` rather than a
// class of ours: Milkdown tears off-screen blocks down and rebuilds them in
// preview mode, which would leave such a class behind.
function syncEditToggle(block: HTMLElement | null, editing: boolean): void {
  block?.querySelectorAll<HTMLElement>(".mdw-qt-edit").forEach((b) => {
    b.setAttribute("aria-pressed", String(editing));
    b.title = editing ? "Show result" : "Edit query";
  });
}

function closeMenus(): void {
  document
    .querySelectorAll(".mdw-qt-menu.open")
    .forEach((m) => m.classList.remove("open"));
  document.querySelector(".mdw-qt-ctx")?.remove();
}

// ---------------------------------------------------------------------------
// Row context menu

/** Right-click on a row: Open / Delete. Delete is confirmed by the host and moves the file to the Trash. */
function onContextMenu(e: MouseEvent): void {
  const target = e.target as HTMLElement;
  const row = target.closest<HTMLElement>(".mdw-qt tr[data-path]");
  closeMenus();
  if (!row || target.closest("input, .mdw-qt-pills, .mdw-qt-sel")) return;
  e.preventDefault();
  e.stopPropagation();
  const path = row.dataset.path!;
  const name = path.split("/").pop() ?? path;
  const menu = document.createElement("div");
  menu.className = "mdw-qt-ctx";
  menu.setAttribute("role", "menu");
  menu.innerHTML = `<button role="menuitem" data-ctx="open">Open</button>
    <div class="mdw-qt-ctx-sep"></div>
    <button role="menuitem" data-ctx="delete" class="mdw-qt-ctx-danger">Delete…</button>`;
  menu.style.left = `${e.clientX}px`;
  menu.style.top = `${e.clientY}px`;
  document.body.appendChild(menu);
  // Keep it on screen.
  const r = menu.getBoundingClientRect();
  if (r.right > window.innerWidth)
    menu.style.left = `${Math.max(0, e.clientX - r.width)}px`;
  if (r.bottom > window.innerHeight)
    menu.style.top = `${Math.max(0, e.clientY - r.height)}px`;
  menu.addEventListener("mousedown", (ev) => ev.preventDefault());
  menu.addEventListener("click", (ev) => {
    const act = (ev.target as HTMLElement).closest<HTMLElement>("[data-ctx]")
      ?.dataset.ctx;
    ev.preventDefault();
    ev.stopPropagation();
    closeMenus();
    if (act === "open") host?.post({ type: "openFile", path });
    else if (act === "delete") host?.post({ type: "deleteFile", path, name });
  });
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeMenus();
    }
  };
  document.addEventListener("keydown", onKey, { capture: true, once: true });
  menu.querySelector<HTMLElement>("button")?.focus();
}

function replaceContent(root: HTMLElement, fresh: HTMLElement): void {
  // Keep the caret in the filter box across the re-render it triggers.
  const active = document.activeElement as HTMLInputElement | null;
  const typing =
    !!active && active.matches(".mdw-qt-filter input") && root.contains(active);
  const sel = typing
    ? [active.selectionStart ?? 0, active.selectionEnd ?? 0]
    : null;
  root.innerHTML = fresh.innerHTML;
  if (root.dataset.qid) restoreTreeScroll(root.dataset.qid);
  const box = root.querySelector<HTMLElement>(".mdw-qt-filter");
  if (typing && box) {
    const input = box.querySelector<HTMLInputElement>("input")!;
    input.focus({ preventScroll: true });
    input.setSelectionRange(sel![0], sel![1]);
  }
}

/** Replaces the text of the code block that owns `root` in the ProseMirror doc. */
function rewriteBlock(
  root: HTMLElement,
  oldText: string,
  newText: string,
): void {
  if (oldText === newText) return;
  const ctx = host?.ctx();
  if (!ctx) return;
  // Retire the old entry and hand its UI state to the block the new text will become.
  const oldState = blocks.get(blockId(oldText));
  if (oldState) {
    oldState.superseded = true;
    const newId = blockId(newText);
    if (!blocks.has(newId)) {
      blocks.set(newId, {
        text: newText,
        page: oldState.page,
        search: oldState.search,
        // Fold state only carries over while the grouping field is unchanged.
        ...(parseQuery(oldText).query.group === parseQuery(newText).query.group
          ? {
              collapsed: new Set(oldState.collapsed),
              foldInit: oldState.foldInit,
            }
          : { collapsed: new Set<string>() }),
        apply: oldState.apply,
        superseded: true,
      });
    }
  }
  let view: EditorView;
  try {
    view = ctx.get(editorViewCtx);
  } catch {
    return;
  }
  const pos = view.posAtDOM(root, 0);
  const $pos = view.state.doc.resolve(pos);
  for (let depth = $pos.depth; depth >= 0; depth--) {
    const node = $pos.node(depth);
    if (node.type.name === "code_block") {
      const start = $pos.before(depth);
      const tr = view.state.tr.replaceWith(
        start + 1,
        start + 1 + node.content.size,
        newText ? view.state.schema.text(newText) : [],
      );
      view.dispatch(tr);
      return;
    }
  }
  // posAtDOM may land right before the node view rather than inside it.
  const after = $pos.nodeAfter;
  if (after?.type.name === "code_block") {
    const tr = view.state.tr.replaceWith(
      pos + 1,
      pos + 1 + after.content.size,
      newText ? view.state.schema.text(newText) : [],
    );
    view.dispatch(tr);
  }
}

// ---------------------------------------------------------------------------
// CodeMirror language + completions

const KEYWORDS = new Set([
  "and",
  "or",
  "not",
  "exists",
  "true",
  "false",
  "null",
  "today",
  "now",
  "asc",
  "desc",
]);

const queryStream = StreamLanguage.define<{ key: string | null }>({
  name: "query",
  startState: () => ({ key: null }),
  token(stream, state) {
    if (stream.sol()) {
      state.key = null;
      if (stream.match(/^\s*#.*/)) return "comment";
      const m = stream.match(
        /^\s*([A-Za-z]+)(?=\s*:)/,
      ) as RegExpMatchArray | null;
      if (m) {
        state.key = m[1].toLowerCase();
        return (QUERY_KEYS as readonly string[]).includes(state.key)
          ? "propertyName"
          : "invalid";
      }
    }
    if (stream.eatSpace()) return null;
    if (stream.match(/^:/)) return "punctuation";
    if (state.key === "from") {
      stream.skipToEnd();
      return "string";
    }
    if (
      stream.match(/^"(?:[^"\\]|\\.)*"?/) ||
      stream.match(/^'(?:[^'\\]|\\.)*'?/)
    )
      return "string";
    if (stream.match(/^\/(?:[^/\\]|\\.)*\/[a-z]*/)) return "regexp";
    if (stream.match(/^(==|!=|<=|>=|<|>)/)) return "operator";
    if (stream.match(/^\$\.[A-Za-z_][\w.-]*/)) return "variableName.special";
    if (stream.match(/^\d{4}-\d{2}-\d{2}/)) return "number";
    if (stream.match(/^\d+(\.\d+)?[dwmy]?\b/)) return "number";
    const word = stream.match(/^[A-Za-z_][\w.-]*/) as RegExpMatchArray | null;
    if (word) {
      const w = word[0];
      const lower = w.toLowerCase();
      if (KEYWORDS.has(lower)) return "keyword";
      if (
        lower === "includes" ||
        OPERATORS.some((o) => o.toLowerCase() === lower)
      )
        return "operator";
      if (
        (AGGREGATES as readonly string[]).includes(lower) &&
        stream.peek() === "("
      )
        return "function(variableName)";
      if ((FILE_FIELDS as readonly string[]).includes(w))
        return "variableName.special";
      return "variableName";
    }
    stream.next();
    return null;
  },
  languageData: {
    autocomplete: queryCompletionSource,
    commentTokens: { line: "#" },
  },
});

async function queryCompletionSource(
  cm: CmCompletionContext,
): Promise<CompletionResult | null> {
  const line = cm.state.doc.lineAt(cm.pos);
  const column = cm.pos - line.from;
  const ctx = await completionContext();
  const result = complete(line.text, column, ctx);
  if (!result) return null;
  const from = line.from + result.from;
  if (from === cm.pos && !cm.explicit) {
    // Only pop up unprompted when there is a word to complete, except after
    // "key:" and operators where offering the next token is useful.
    const before = line.text.slice(0, column);
    if (!/[:\s]$/.test(before)) return null;
  }
  const typeOf: { [k: string]: string } = {
    key: "property",
    field: "variable",
    operator: "keyword",
    value: "text",
    folder: "namespace",
    keyword: "keyword",
  };
  return {
    from,
    options: result.items.map((item, i) => ({
      label: item.label,
      apply: item.insert ?? item.label,
      type: typeOf[item.kind],
      detail: item.detail,
      boost: -i,
    })),
    validFor: /^[\w.\-/"']*$/,
  };
}

function completionContext(): Promise<CompletionContext> {
  const fresh = Date.now() - contextFetchedAt < 5000;
  if (contextPromise && fresh) return contextPromise;
  if (!host) return Promise.resolve({ fields: [], values: {}, folders: [] });
  contextFetchedAt = Date.now();
  contextPromise = new Promise<CompletionContext>((resolve) => {
    contextResolve = resolve;
    // Don't hang the completion UI if the host never answers.
    setTimeout(() => resolve({ fields: [], values: {}, folders: [] }), 3000);
  });
  host.post({ type: "queryContext", id: `c${++seq}` });
  return contextPromise;
}

export const queryLanguage = LanguageDescription.of({
  name: "query",
  alias: ["query"],
  extensions: [],
  support: new LanguageSupport(queryStream),
});

/** ```tree blocks share the query syntax. */
export const treeLanguage = LanguageDescription.of({
  name: "tree",
  alias: ["tree"],
  extensions: [],
  support: new LanguageSupport(queryStream),
});

// ---------------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function escapeAttr(s: string): string {
  return escapeHtml(s);
}

const QUERY_SKELETON =
  "from: .\nwhere: file.modified > now - 7d\nsort: file.modified desc\nlimit: 10";

/** Adds a "Query table" item (`/query`) to Crepe's Advanced slash group. */
export function addQuerySlashItem(builder: SlashMenuBuilder): void {
  const group = builder.getGroup("advanced");
  group.addItem("query", {
    label: "Query table",
    icon: '<span class="mdw-qt-slash-icon">⌕</span>',
    onRun: (ctx: Ctx) => {
      const commands = ctx.get(commandsCtx);
      commands.call(clearTextInCurrentBlockCommand.key);
      commands.call(addBlockTypeCommand.key, {
        nodeType: codeBlockSchema.type(ctx),
        attrs: { language: "query" },
      });
      const view = ctx.get(editorViewCtx);
      const { $from } = view.state.selection;
      if ($from.parent.type.name === "code_block") {
        view.dispatch(view.state.tr.insertText(QUERY_SKELETON, $from.pos));
      }
    },
  });
  group.addItem("tree", {
    label: "Tree view",
    icon: '<span class="mdw-qt-slash-icon">⌥</span>',
    onRun: (ctx: Ctx) => {
      const commands = ctx.get(commandsCtx);
      commands.call(clearTextInCurrentBlockCommand.key);
      commands.call(addBlockTypeCommand.key, {
        nodeType: codeBlockSchema.type(ctx),
        attrs: { language: "tree" },
      });
      const view = ctx.get(editorViewCtx);
      const { $from } = view.state.selection;
      if ($from.parent.type.name === "code_block") {
        view.dispatch(view.state.tr.insertText(TREE_SKELETON, $from.pos));
      }
    },
  });
}

const TREE_SKELETON = "from: .\ncolumns: title";
