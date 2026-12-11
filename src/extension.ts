import * as vscode from 'vscode';
import * as path from 'path';
import { FileIndex, runQuery, runTree } from './query/host';
import { createOption, renameMarkdownFile, setFrontmatterField, setFrontmatterValue, type EditKind } from './query/edit';
import { optionsFor, type Relation } from './query/relations';
import { createQueryFile, newFileContext, type GroupSeed } from './query/create';
import { complete } from './query/complete';
import { SearchViewProvider, SEARCH_VIEW_ID, type OpenRequest } from './search_view';

const VIEW_TYPE = 'markdownWysiwyg.editor';

export function activate(context: vscode.ExtensionContext) {
  searchView = new SearchViewProvider(
    context.globalState,
    () => (vscode.workspace.workspaceFolders ?? []).map((f) => indexFor(f.uri)!),
    openSearchResult
  );
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(
      VIEW_TYPE,
      new MarkdownWysiwygProvider(context),
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false,
      }
    ),

    vscode.commands.registerCommand('markdownWysiwyg.openWysiwyg', (uri?: vscode.Uri) => {
      const target = uri ?? activeTabUri() ?? vscode.window.activeTextEditor?.document.uri;
      if (!target) {
        return;
      }
      codeModeUris.delete(target.toString());
      reopenWith(target, VIEW_TYPE);
    }),

    vscode.commands.registerCommand('markdownWysiwyg.openSource', (uri?: vscode.Uri) => {
      const target = uri ?? activeCustomEditorUri;
      if (!target) {
        return;
      }
      codeModeUris.add(target.toString());
      reopenWith(target, 'default');
    }),

    vscode.commands.registerCommand('markdownWysiwyg.toggleToc', () => {
      activePanel?.webview.postMessage({ type: 'toggleToc' });
    }),

    vscode.commands.registerCommand('markdownWysiwyg.rebuildQueryIndex', async () => {
      await Promise.all([...indexes.values()].map((index) => index.rebuild()));
      vscode.window.setStatusBarMessage('Markdown query index rebuilt', 3000);
    }),

    vscode.commands.registerCommand('markdownWysiwyg.search', () => searchView.focus()),
    vscode.window.registerWebviewViewProvider(SEARCH_VIEW_ID, searchView, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    searchView,

    vscode.languages.registerCompletionItemProvider(
      'markdown',
      new QueryCompletionProvider(),
      ':', ' ', '.', '"', ','
    ),

    vscode.workspace.onDidChangeWorkspaceFolders((e) => {
      for (const folder of e.removed) {
        indexes.get(folder.uri.toString())?.dispose();
        indexes.delete(folder.uri.toString());
      }
    }),

    // Regaining focus after working elsewhere: re-list the workspace so
    // queries reflect moves/deletes the watcher may have missed.
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) indexes.forEach((index) => void index.reconcile(true));
    }),

    { dispose: () => indexes.forEach((index) => index.dispose()) },

    // VS Code's editor history can reopen markdown as plain text (e.g. after
    // viewing a diff). Redirect such tabs back to WYSIWYG, unless the user
    // explicitly switched that file to code mode.
    vscode.window.tabGroups.onDidChangeTabs((e) => {
      for (const tab of e.opened) {
        const input = tab.input;
        if (
          input instanceof vscode.TabInputText &&
          input.uri.scheme === 'file' &&
          /\.(md|markdown)$/i.test(input.uri.path) &&
          !codeModeUris.has(input.uri.toString())
        ) {
          reopenWith(input.uri, VIEW_TYPE, tab.group);
        }
      }
    })
  );
}

/** One query index per workspace folder, created lazily. */
const indexes = new Map<string, FileIndex>();

function indexFor(uri: vscode.Uri): FileIndex | undefined {
  const folder = vscode.workspace.getWorkspaceFolder(uri) ?? vscode.workspace.workspaceFolders?.[0];
  if (!folder) return undefined;
  const key = folder.uri.toString();
  let index = indexes.get(key);
  if (!index) {
    index = new FileIndex(folder);
    indexes.set(key, index);
    searchView.watch(index);
  }
  return index;
}

let searchView: SearchViewProvider;

/** Opens a search hit: the source at its line, or the WYSIWYG editor with the query highlighted. */
async function openSearchResult(req: OpenRequest): Promise<void> {
  const key = req.uri.toString();
  if (req.source) {
    codeModeUris.add(key);
    const doc = await vscode.workspace.openTextDocument(req.uri);
    const editor = await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: req.preserveFocus });
    const pos = new vscode.Position(Math.min(req.line ?? 0, doc.lineCount - 1), 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    return;
  }
  codeModeUris.delete(key);
  const find = { type: 'find', query: req.query, terms: req.terms, anchor: req.anchor };
  const panel = panels.get(key);
  if (panel) {
    panel.reveal(undefined, req.preserveFocus);
    panel.webview.postMessage(find);
    return;
  }
  pendingFind.set(key, find);
  await vscode.commands.executeCommand('vscode.openWith', req.uri, VIEW_TYPE, {
    preview: true,
    preserveFocus: req.preserveFocus,
  });
}

/** Completions inside ```query fences of a plain-text Markdown editor. */
class QueryCompletionProvider implements vscode.CompletionItemProvider {
  async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position
  ): Promise<vscode.CompletionItem[] | undefined> {
    if (!insideQueryFence(document, position.line)) return undefined;
    const index = indexFor(document.uri);
    if (!index) return undefined;
    await index.ensure();
    const line = document.lineAt(position.line).text;
    const result = complete(line, position.character, index.completionContext());
    if (!result) return undefined;
    const range = new vscode.Range(position.line, result.from, position.line, position.character);
    const kinds: { [k: string]: vscode.CompletionItemKind } = {
      key: vscode.CompletionItemKind.Property,
      field: vscode.CompletionItemKind.Field,
      operator: vscode.CompletionItemKind.Operator,
      value: vscode.CompletionItemKind.Value,
      folder: vscode.CompletionItemKind.Folder,
      keyword: vscode.CompletionItemKind.Keyword,
    };
    return result.items.map((item, i) => {
      const ci = new vscode.CompletionItem(item.label, kinds[item.kind]);
      ci.insertText = item.insert ?? item.label;
      ci.range = range;
      ci.detail = item.detail;
      ci.sortText = String(i).padStart(4, '0');
      return ci;
    });
  }
}

function insideQueryFence(document: vscode.TextDocument, line: number): boolean {
  let open = false;
  for (let i = 0; i < line; i++) {
    const text = document.lineAt(i).text;
    if (/^\s*(```|~~~)/.test(text)) {
      if (open) {
        open = false;
      } else if (/^\s*(```|~~~)\s*query\s*$/i.test(text)) {
        open = true;
      } else {
        // Some other fence: skip to its close.
        open = false;
        for (i++; i < line; i++) {
          if (/^\s*(```|~~~)/.test(document.lineAt(i).text)) break;
        }
      }
    }
  }
  return open;
}

/** Files the user explicitly switched to code mode this session. */
const codeModeUris = new Set<string>();

/** Tracks the document shown in the focused WYSIWYG editor, for the toggle command. */
let activeCustomEditorUri: vscode.Uri | undefined;
/** The most recently focused WYSIWYG webview panel. */
let activePanel: vscode.WebviewPanel | undefined;
/** URI whose WYSIWYG editor should take focus once it reports ready. */
let pendingFocus: string | undefined;
/** Open WYSIWYG panels by document URI. */
const panels = new Map<string, vscode.WebviewPanel>();
/** Find-bar messages for panels still being opened from the search view. */
const pendingFind = new Map<string, object>();

/** Resource of the active tab, regardless of editor type. For diff views, the modified side. */
function activeTabUri(): vscode.Uri | undefined {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom) {
    return input.uri;
  }
  if (input instanceof vscode.TabInputTextDiff && input.modified.scheme === 'file') {
    return input.modified;
  }
  return undefined;
}

/**
 * Reopens `uri` with the given editor in place. Uses VS Code's own
 * reopen-with command, which swaps the editor input rather than closing the
 * tab, so a dirty document does not trigger a save prompt. Falls back to
 * open-then-close when no tab exists for the resource (e.g. diff views).
 */
async function reopenWith(
  uri: vscode.Uri,
  viewType: string,
  group: vscode.TabGroup = vscode.window.tabGroups.activeTabGroup
): Promise<void> {
  const isSameResource = (tab: vscode.Tab) => {
    const input = tab.input;
    return (
      (input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom) &&
      input.uri.toString() === uri.toString()
    );
  };

  if (viewType === VIEW_TYPE) pendingFocus = uri.toString();
  if (group.tabs.some(isSameResource)) {
    await vscode.commands.executeCommand('reopenActiveEditorWith', viewType, uri);
    return;
  }

  await vscode.commands.executeCommand('vscode.openWith', uri, viewType, group.viewColumn);
}

class MarkdownWysiwygProvider implements vscode.CustomTextEditorProvider {
  constructor(private readonly context: vscode.ExtensionContext) {}

  async resolveCustomTextEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken
  ): Promise<void> {
    activeCustomEditorUri = document.uri;
    activePanel = webviewPanel;
    panels.set(document.uri.toString(), webviewPanel);

    // Local images (`![](assets/x.png)`) resolve against the document's folder,
    // so the webview may load from the workspace and from wherever the file is.
    const docFolder = vscode.Uri.joinPath(document.uri, '..');
    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, 'dist'),
        ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri),
        docFolder,
      ],
    };
    webviewPanel.webview.html = this.getHtml(webviewPanel.webview, docFolder);

    // True while an edit from the webview is being applied, to avoid echoing
    // the document-change event back into the webview.
    let applyingWebviewEdit = false;

    const postContent = () => {
      webviewPanel.webview.postMessage({
        type: 'update',
        text: document.getText(),
        tocVisible: this.context.globalState.get('tocVisible', true),
      });
    };

    const changeSub = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.toString() !== document.uri.toString()) {
        return;
      }
      if (applyingWebviewEdit || e.contentChanges.length === 0) {
        return;
      }
      postContent();
    });

    const indexSub = indexFor(document.uri)?.onDidChange(() => {
      webviewPanel.webview.postMessage({ type: 'queryRefresh' });
      webviewPanel.webview.postMessage({ type: 'relationsChanged' });
    });

    const viewStateSub = webviewPanel.onDidChangeViewState(() => {
      if (webviewPanel.active) {
        activeCustomEditorUri = document.uri;
        activePanel = webviewPanel;
      }
      // Coming back to a panel: catch up on anything that changed on disk
      // while it was hidden (external tools, agents, git checkouts…).
      if (webviewPanel.visible) void indexFor(document.uri)?.reconcile(true);
    });

    webviewPanel.webview.onDidReceiveMessage(async (message) => {
      switch (message.type) {
        case 'ready':
          postContent();
          // After a toggle from the text editor, VS Code's focus can be left
          // on the closed editor's DOM; reveal to hand it to the webview.
          if (pendingFocus === document.uri.toString() && webviewPanel.active) {
            webviewPanel.reveal(undefined, false);
          }
          pendingFocus = undefined;
          const find = pendingFind.get(document.uri.toString());
          if (find) {
            pendingFind.delete(document.uri.toString());
            webviewPanel.webview.postMessage(find);
          }
          break;
        case 'tocVisible':
          this.context.globalState.update('tocVisible', message.value);
          break;
        case 'openLink':
          await openLink(String(message.href), document.uri);
          break;
        case 'navigate':
          await vscode.commands.executeCommand(
            message.direction === 'forward' ? 'workbench.action.navigateForward' : 'workbench.action.navigateBack'
          );
          break;
        case 'openFile': {
          const index = indexFor(document.uri);
          if (index) {
            const target = vscode.Uri.joinPath(index.folder.uri, String(message.path));
            await vscode.commands.executeCommand('vscode.open', target);
          }
          break;
        }
        case 'query': {
          const index = indexFor(document.uri);
          if (!index) {
            webviewPanel.webview.postMessage({ type: 'queryError', id: message.id, message: 'No workspace folder open' });
            break;
          }
          await index.reconcile();
          const fmText = typeof message.frontmatter === 'string' ? message.frontmatter : null;
          const self = index.selfRecord(document.uri, fmText);
          const result = message.tree
            ? runTree(String(message.text), index.records(), index, self)
            : runQuery(String(message.text), index.records(), index, self);
          if ('error' in result) {
            webviewPanel.webview.postMessage({ type: 'queryError', id: message.id, message: result.error });
          } else {
            webviewPanel.webview.postMessage({ type: 'queryResult', id: message.id, ...result });
          }
          break;
        }
        case 'queryContext': {
          const index = indexFor(document.uri);
          if (!index) break;
          await index.ensure();
          webviewPanel.webview.postMessage({ type: 'queryContextResult', id: message.id, ...index.completionContext() });
          break;
        }
        case 'newFileContext': {
          const index = indexFor(document.uri);
          if (!index) break;
          await index.reconcile();
          const context = newFileContext(index, document.uri, String(message.text));
          webviewPanel.webview.postMessage({ type: 'newFileContextResult', id: message.id, ...(context ?? { folder: null, names: [] }) });
          break;
        }
        case 'deleteFile': {
          const index = indexFor(document.uri);
          if (!index) break;
          const rel = String(message.path);
          const target = vscode.Uri.joinPath(index.folder.uri, rel);
          const choice = await vscode.window.showWarningMessage(
            `Are you sure you want to delete '${String(message.name ?? rel)}'?`,
            { modal: true, detail: 'You can restore this file from the Trash.' },
            'Move to Trash'
          );
          if (choice !== 'Move to Trash') break;
          try {
            await vscode.workspace.fs.delete(target, { useTrash: true });
          } catch (err) {
            void vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
          }
          break;
        }
        case 'createFile': {
          const index = indexFor(document.uri);
          if (!index) break;
          try {
            const fmText = typeof message.frontmatter === 'string' ? message.frontmatter : null;
            const seed = isGroupSeed(message.seed) ? message.seed : undefined;
            const path = await createQueryFile(index, document.uri, String(message.text), String(message.name), fmText, seed);
            webviewPanel.webview.postMessage({ type: 'fileCreated', id: message.id, path });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            webviewPanel.webview.postMessage({ type: 'fileCreated', id: message.id, error: msg });
          }
          break;
        }
        case 'relationOptions': {
          // Options for a relation spec sent by the webview (panel or table cell).
          const index = indexFor(document.uri);
          if (!index) break;
          await index.reconcile();
          const rel = message.relation as Relation;
          webviewPanel.webview.postMessage({
            type: 'relationOptionsResult',
            id: message.id,
            key: message.key,
            options: optionsFor(index, rel),
          });
          break;
        }
        case 'createOption': {
          const index = indexFor(document.uri);
          if (!index) break;
          try {
            await createOption(index.folder.uri, message.relation as Relation, String(message.name));
          } catch (err) {
            void vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
          }
          break;
        }
        case 'setRelation': {
          const index = indexFor(document.uri);
          if (!index) break;
          const target = vscode.Uri.joinPath(index.folder.uri, String(message.path));
          const rel = message.relation as Relation;
          try {
            const values = (message.values as string[]).map(String);
            for (const name of (message.create as string[] | undefined) ?? []) {
              await createOption(index.folder.uri, rel, name);
            }
            const value = rel.multi ? (values.length ? values : undefined) : values[0];
            await setFrontmatterValue(target, String(message.field), value);
          } catch (err) {
            void vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
            webviewPanel.webview.postMessage({ type: 'queryRefresh' });
          }
          break;
        }
        case 'setField':
        case 'renameFile': {
          const index = indexFor(document.uri);
          if (!index) break;
          const target = vscode.Uri.joinPath(index.folder.uri, String(message.path));
          try {
            if (message.type === 'setField') {
              await setFrontmatterField(target, String(message.field), String(message.value), message.kind as EditKind);
            } else {
              await renameMarkdownFile(target, String(message.value));
            }
          } catch (err) {
            void vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
            webviewPanel.webview.postMessage({ type: 'queryRefresh' });
          }
          break;
        }
        case 'edit': {
          const incoming: string = message.text;
          if (incoming === document.getText()) {
            return;
          }
          applyingWebviewEdit = true;
          try {
            const edit = new vscode.WorkspaceEdit();
            edit.replace(
              document.uri,
              new vscode.Range(0, 0, document.lineCount, 0),
              incoming
            );
            await vscode.workspace.applyEdit(edit);
          } finally {
            applyingWebviewEdit = false;
          }
          break;
        }
      }
    });

    webviewPanel.onDidDispose(() => {
      changeSub.dispose();
      indexSub?.dispose();
      viewStateSub.dispose();
      if (panels.get(document.uri.toString()) === webviewPanel) panels.delete(document.uri.toString());
      if (activePanel === webviewPanel) {
        activePanel = undefined;
      }
      if (activeCustomEditorUri?.toString() === document.uri.toString()) {
        activeCustomEditorUri = undefined;
      }
    });
  }

  private getHtml(webview: vscode.Webview, docFolder: vscode.Uri): string {
    const baseUri = `${webview.asWebviewUri(docFolder)}/`;
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview.js')
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview.css')
    );
    const nonce = getNonce();

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource} data:; img-src ${webview.cspSource} https: data:; script-src 'nonce-${nonce}' ${webview.cspSource};">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <base href="${baseUri}">
  <link rel="stylesheet" href="${styleUri}">
  <title>Markdown WYSIWYG</title>
</head>
<body>
  <div id="editor"></div>
  <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function isGroupSeed(v: unknown): v is GroupSeed {
  if (!v || typeof v !== 'object') return false;
  const { field, value } = v as Record<string, unknown>;
  return typeof field === 'string' && ['string', 'number', 'boolean'].includes(typeof value);
}

/** Opens http(s)/mailto links externally; other paths resolve relative to the document. */
async function openLink(href: string, from: vscode.Uri): Promise<void> {
  if (/^(https?|mailto):/i.test(href)) {
    await vscode.env.openExternal(vscode.Uri.parse(href));
    return;
  }
  if (href.startsWith('#')) {
    return;
  }
  const [path] = href.split('#');
  const target = path.startsWith('/')
    ? vscode.Uri.file(path)
    : vscode.Uri.joinPath(from, '..', decodeURIComponent(path));
  await vscode.commands.executeCommand('vscode.open', target);
}

function getNonce(): string {
  let text = '';
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}
