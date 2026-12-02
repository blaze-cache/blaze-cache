/**
 * Self-contained stylesheet for the panel.
 *
 * It is exported as a plain string and rendered as a `<style>` element **inside** the
 * panel, so there is no module-level DOM access, no CSS import a consumer's bundler has
 * to understand, and no SSR special case. Every selector is scoped under the root class;
 * the host page's global styles cannot leak in and the panel's reset cannot leak out.
 */
export const DEVTOOLS_CSS = `
.blaze-devtools {
  --bd-bg: #10141c;
  --bd-surface: #181e2a;
  --bd-raised: #222a39;
  --bd-line: #2e3a4f;
  --bd-text: #e7ecf5;
  --bd-muted: #93a0b5;
  --bd-accent: #73d6b5;
  --bd-warn: #ffb86b;
  --bd-danger: #ff7a7a;
  all: initial;
  box-sizing: border-box;
  color: var(--bd-text);
  font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  position: fixed;
  z-index: 2147483000;
  max-width: min(760px, calc(100vw - 24px));
}
.blaze-devtools *, .blaze-devtools *::before, .blaze-devtools *::after { box-sizing: border-box; }
.blaze-devtools--bottom-right { right: 16px; bottom: 16px; }
.blaze-devtools--bottom-left { left: 16px; bottom: 16px; }
.blaze-devtools button,
.blaze-devtools input,
.blaze-devtools select,
.blaze-devtools textarea {
  font: inherit;
  color: var(--bd-text);
  background: var(--bd-raised);
  border: 1px solid #334056;
  border-radius: 4px;
  padding: 4px 8px;
}
.blaze-devtools button { cursor: pointer; }
.blaze-devtools button:hover:not(:disabled) { border-color: var(--bd-accent); }
.blaze-devtools button:disabled { opacity: 0.45; cursor: not-allowed; }
.blaze-devtools button:focus-visible,
.blaze-devtools input:focus-visible,
.blaze-devtools select:focus-visible,
.blaze-devtools textarea:focus-visible { outline: 2px solid var(--bd-accent); outline-offset: 1px; }
.blaze-devtools button[data-danger="true"] { color: var(--bd-danger); }
.blaze-devtools__toggle {
  display: block;
  margin-left: auto;
  background: var(--bd-accent);
  border-color: var(--bd-accent);
  color: #08150f;
  font-weight: 700;
  letter-spacing: 0.02em;
  padding: 7px 12px;
}
.blaze-devtools__panel {
  width: min(760px, calc(100vw - 32px));
  max-height: min(560px, 70vh);
  overflow: auto;
  background: var(--bd-bg);
  border: 1px solid #334056;
  border-radius: 8px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.55);
  margin-bottom: 8px;
}
.blaze-devtools__header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid #334056;
  background: var(--bd-surface);
}
.blaze-devtools__title { font-weight: 700; color: var(--bd-accent); }
.blaze-devtools__muted { color: var(--bd-muted); }
.blaze-devtools__spacer { flex: 1; }
.blaze-devtools__tabs { display: flex; gap: 4px; padding: 8px 12px 0; }
.blaze-devtools__tabs button { border-bottom-left-radius: 0; border-bottom-right-radius: 0; }
.blaze-devtools__tabs button[aria-selected="true"] { background: var(--bd-raised); border-color: var(--bd-accent); color: var(--bd-accent); }
.blaze-devtools__body { padding: 12px; min-height: 120px; }
.blaze-devtools__cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px; }
.blaze-devtools__card { background: var(--bd-surface); border: 1px solid #2b3649; border-radius: 6px; padding: 8px 10px; }
.blaze-devtools__card strong { display: block; font-size: 17px; font-weight: 700; }
.blaze-devtools__card span { color: var(--bd-muted); }
.blaze-devtools__section { margin-top: 12px; }
.blaze-devtools__section > h3 { margin: 0 0 6px; font-size: 12px; color: var(--bd-muted); font-weight: 600; }
.blaze-devtools__row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.blaze-devtools__row > label { display: inline-flex; flex-direction: column; gap: 2px; color: var(--bd-muted); }
.blaze-devtools__row input { min-width: 90px; }
.blaze-devtools textarea { width: 100%; min-height: 72px; resize: vertical; font-family: inherit; }
.blaze-devtools__table-wrap { overflow: auto; max-height: 260px; border: 1px solid #2b3649; border-radius: 6px; }
.blaze-devtools table { width: 100%; border-collapse: collapse; }
.blaze-devtools th, .blaze-devtools td { text-align: left; padding: 5px 8px; border-bottom: 1px solid #2b3649; vertical-align: top; }
.blaze-devtools th { position: sticky; top: 0; background: var(--bd-surface); color: var(--bd-muted); font-weight: 600; }
.blaze-devtools tbody tr:hover { background: #1c2432; }
.blaze-devtools tbody tr[aria-selected="true"] { background: #223044; }
.blaze-devtools tbody td, .blaze-devtools tbody td button { white-space: nowrap; }
.blaze-devtools__tag { display: inline-block; background: var(--bd-raised); border-radius: 3px; padding: 0 5px; margin: 0 2px 2px 0; color: var(--bd-accent); }
.blaze-devtools__feed { list-style: none; margin: 0; padding: 0; max-height: 300px; overflow: auto; }
.blaze-devtools__feed li { display: flex; gap: 8px; padding: 3px 6px; border-bottom: 1px solid #232d3d; }
.blaze-devtools__feed time { color: var(--bd-muted); flex: none; }
.blaze-devtools__badge { background: var(--bd-raised); border-radius: 3px; padding: 0 5px; color: var(--bd-warn); }
.blaze-devtools__inspector { margin-top: 10px; background: var(--bd-surface); border: 1px solid #2b3649; border-radius: 6px; padding: 8px; }
.blaze-devtools__inspector pre { margin: 6px 0 0; max-height: 160px; overflow: auto; white-space: pre-wrap; word-break: break-word; }
.blaze-devtools__error { color: var(--bd-danger); margin-top: 8px; }
.blaze-devtools__empty { color: var(--bd-muted); padding: 12px 0; }
.blaze-devtools__tablist { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.blaze-devtools__tablist li { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.blaze-devtools__tablist button[aria-pressed="true"] { outline: 1px solid var(--bd-accent); }
`;
