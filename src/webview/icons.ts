/**
 * Draws a linked file's `$icon`: a codicon name (VS Code's icon font, for
 * example `pass-filled`) with an optional `~spin` or `~pulse` modifier, or
 * any other text, such as an emoji, shown as is.
 */
import '@vscode/codicons/dist/codicon.css';
import mapping from '@vscode/codicons/src/template/mapping.json';

const CODICONS = new Set(Object.values(mapping as { [code: string]: string[] }).flat());
const MODIFIERS = ['spin', 'pulse'];

/** HTML for `icon`, tinted by `colour` (a `$colour` value) when given. */
export function iconHtml(icon: string, colour?: string): string {
  const [name, ...mods] = icon.split('~');
  const known = mods.filter((m) => MODIFIERS.includes(m));
  const classes = ['mdw-icon', ...known.map((m) => `mdw-icon-${m}`)];
  // `~` that isn't a modifier is part of the text.
  const text = known.length === mods.length ? name : icon;
  const colourAttr = colour ? ` data-colour="${escapeAttr(colour)}"` : '';
  if (text === name && CODICONS.has(name)) {
    return `<span class="${classes.join(' ')} codicon codicon-${name}"${colourAttr} aria-hidden="true"></span>`;
  }
  return `<span class="${classes.join(' ')} mdw-icon-text"${colourAttr} aria-hidden="true">${escapeHtml(text)}</span>`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;');
}
