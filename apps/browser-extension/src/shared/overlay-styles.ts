/**
 * Shadow DOM stylesheet aligned with `design/DESIGN.md` and `design/tokens.css`.
 * Tokens mirror `design/tokens.css` directly so the overlay stays isolated from host page styles.
 */
export const OVERLAY_CSS = `
:host {
  all: initial;
  --bg-side: #101010;
  --bg: #161616;
  --bg-hover: #1B1B1B;
  --bg-raise: #1E1E1E;
  --bg-active: #232323;
  --line: rgba(255, 255, 255, .07);
  --line-strong: rgba(255, 255, 255, .13);
  --ink: #ECEAE6;
  --ink-2: #A9A6A0;
  --ink-3: #6F6C67;
  --code: #D6D3CD;
  --accent: #E8532A;
  --accent-hover: #F05F35;
  --on-accent: #FFFFFF;
  --ok: #4CB77A;
  --ok-soft: rgba(76, 183, 122, .12);
  --err: #E25C5C;
  --err-soft: rgba(226, 92, 92, .12);
  --btn: rgba(255, 255, 255, .08);
  --btn-hover: rgba(255, 255, 255, .12);
  --chip: rgba(255, 255, 255, .07);
  --scrim: rgba(0, 0, 0, .55);
  --sans: "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  --mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  --r-sm: 4px;
  --r: 6px;
  --r-lg: 10px;
  --r-pill: 999px;
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.5;
  color: var(--ink);
  font-feature-settings: "tnum";
  -webkit-font-smoothing: antialiased;
}

*, *::before, *::after {
  box-sizing: border-box;
}

/* ---- Picker mode -------------------------------------------------------------------- */

.picker-layer {
  position: fixed;
  inset: 0;
  z-index: 2147483646;
  cursor: crosshair;
  user-select: none;
  pointer-events: none;
}

.picker-layer.area-mode {
  pointer-events: auto;
  cursor: crosshair;
}

.picker-scrim {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, .38);
  pointer-events: none;
  display: none;
}

.picker-guide-x {
  position: fixed;
  left: 0;
  right: 0;
  height: 1px;
  background: rgba(236, 234, 230, .28);
  pointer-events: none;
  display: none;
}

.picker-guide-y {
  position: fixed;
  top: 0;
  bottom: 0;
  width: 1px;
  background: rgba(236, 234, 230, .28);
  pointer-events: none;
  display: none;
}

.picker-box {
  position: fixed;
  border: 2px solid var(--ink);
  background: rgba(236, 234, 230, .06);
  box-shadow: 0 0 0 99999px rgba(0, 0, 0, .38);
  border-radius: 2px;
  pointer-events: none;
  display: none;
}

.picker-badge {
  position: fixed;
  display: none;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: var(--r);
  background: var(--bg-side);
  border: 1px solid var(--line-strong);
  color: var(--ink);
  font-size: 12px;
  pointer-events: none;
  max-width: min(440px, calc(100vw - 16px));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.picker-badge .tag {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--code);
  overflow: hidden;
  text-overflow: ellipsis;
}

.picker-badge .tag.is-area {
  font-family: var(--sans);
  color: var(--ink-2);
}

.picker-badge .dims {
  color: var(--ink-3);
  font-size: 12px;
  flex-shrink: 0;
}

.picker-bar {
  position: fixed;
  left: 50%;
  bottom: 16px;
  transform: translateX(-50%);
  width: max-content;
  max-width: calc(100vw - 24px);
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 8px;
  background: var(--bg-side);
  border: 1px solid var(--line-strong);
  border-radius: var(--r-lg);
  color: var(--ink-2);
  font-size: 13px;
  pointer-events: auto;
  cursor: default;
  z-index: 2147483647;
}

.picker-bar .btn {
  flex-shrink: 0;
}

@media (max-width: 720px) {
  .picker-hints,
  .picker-sep {
    display: none;
  }
}

.picker-mode {
  display: inline-grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  padding: 2px;
  background: var(--bg-raise);
  border: 1px solid var(--line-strong);
  border-radius: var(--r);
  flex-shrink: 0;
}

.picker-mode-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 4px 10px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--ink-2);
  font-family: var(--sans);
  font-size: 12.5px;
  font-weight: 400;
  line-height: 1.25;
  cursor: pointer;
  white-space: nowrap;
}

.picker-mode-btn:hover {
  color: var(--ink);
}

.picker-mode-btn[aria-selected="true"] {
  background: var(--bg-active);
  color: var(--ink);
  font-weight: 500;
}

.picker-hints {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  white-space: nowrap;
}

.picker-bar strong {
  color: var(--ink);
  font-weight: 500;
}

.picker-bar kbd {
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--code);
  background: var(--chip);
  padding: 1px 5px;
  border-radius: var(--r-sm);
}

.picker-sep {
  width: 1px;
  height: 14px;
  background: var(--line-strong);
}

/* ---- Post-capture modal ------------------------------------------------------------- */

.scrim {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  background: var(--scrim);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}

.dialog {
  width: min(560px, calc(100vw - 32px));
  max-height: calc(100vh - 32px);
  display: flex;
  flex-direction: column;
  background: var(--bg);
  border: 1px solid var(--line-strong);
  border-radius: var(--r-lg);
  overflow: hidden;
}

.dialog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  background: var(--bg-side);
  border-bottom: 1px solid var(--line);
}

.dialog-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink);
  margin: 0;
}

.dialog-meta {
  font-size: 12px;
  color: var(--ink-3);
}

.dialog-head-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.dialog-body {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  overflow-y: auto;
}

.preview-frame {
  background: var(--bg-side);
  border: 1px solid var(--line);
  border-radius: var(--r);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.preview-stage {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 84px;
  max-height: 196px;
  overflow: hidden;
  border-radius: var(--r-sm);
  background-image:
    linear-gradient(45deg, rgba(255,255,255,.03) 25%, transparent 25%),
    linear-gradient(-45deg, rgba(255,255,255,.03) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, rgba(255,255,255,.03) 75%),
    linear-gradient(-45deg, transparent 75%, rgba(255,255,255,.03) 75%);
  background-size: 16px 16px;
  background-position: 0 0, 0 8px, 8px -8px, -8px 0;
}

.preview-stage img {
  max-width: 100%;
  max-height: 196px;
  object-fit: contain;
  display: block;
}

.preview-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--ink-3);
}

.preview-selector {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--code);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.preview-selector.is-area {
  font-family: var(--sans);
  color: var(--ink-2);
}

.quick-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* ---- Segmented mode control (DESIGN.md §6: never orange, never outlined) ------------ */

.seg-control {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  padding: 3px;
  background: var(--bg-raise);
  border: 1px solid var(--line-strong);
  border-radius: var(--r);
}

.seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 10px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--ink-2);
  font-family: var(--sans);
  font-size: 13px;
  font-weight: 400;
  line-height: 1.3;
  cursor: pointer;
}

.seg-btn:hover {
  color: var(--ink);
}

.seg-btn[aria-selected="true"] {
  background: var(--bg-active);
  color: var(--ink);
  font-weight: 500;
}

.mode-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.section-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-3);
  margin-bottom: 6px;
}

.section-hint {
  font-weight: 400;
  color: var(--ink-3);
}

.field-group {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.field-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.field-row.single {
  grid-template-columns: 1fr;
}

.search-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.search-wrap .search-ico {
  position: absolute;
  left: 10px;
  color: var(--ink-3);
  display: inline-flex;
  pointer-events: none;
}

.input, .textarea, .select {
  width: 100%;
  background: var(--bg-raise);
  border: 1px solid var(--line-strong);
  border-radius: var(--r);
  color: var(--ink);
  font-family: var(--sans);
  font-size: 13.5px;
  line-height: 1.5;
  padding: 8px 10px;
  outline: none;
}

.select {
  appearance: none;
  -webkit-appearance: none;
  padding-right: 28px;
  cursor: pointer;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%23A9A6A0' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 9px center;
  text-overflow: ellipsis;
}

.select:disabled {
  opacity: .55;
  cursor: default;
}

.search-wrap .input {
  padding-left: 32px;
}

.input::placeholder, .textarea::placeholder {
  color: var(--ink-3);
}

.input:focus, .textarea:focus, .select:focus {
  border-color: var(--ink-2);
}

.textarea {
  resize: vertical;
  min-height: 64px;
  max-height: 140px;
}

.inline-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--r);
  background: var(--err-soft);
  color: var(--ink);
  font-size: 12.5px;
}

.target-list {
  margin-top: 6px;
  max-height: 148px;
  overflow-y: auto;
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--bg-side);
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.chat-list {
  margin-top: 6px;
  max-height: 132px;
  overflow-y: auto;
  border: 1px solid var(--line);
  border-radius: var(--r);
  background: var(--bg-side);
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.target-meta-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  color: var(--ink-3);
  font-size: 11.5px;
}

.node-pill {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--code);
  background: var(--chip);
  padding: 1px 6px;
  border-radius: var(--r-pill);
}

.star-ico {
  color: var(--ink-2);
  display: inline-flex;
  flex-shrink: 0;
}

.target-group-label {
  font-size: 11.5px;
  color: var(--ink-3);
  padding: 6px 8px 2px;
}

.target-item {
  width: 100%;
  border: 0;
  background: transparent;
  color: var(--ink);
  font-family: var(--sans);
  text-align: left;
  padding: 7px 8px;
  border-radius: var(--r);
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}

.target-item:hover {
  background: var(--bg-hover);
}

.target-item[aria-selected="true"] {
  background: var(--bg-active);
}

.target-item .ico {
  color: var(--ink-3);
  display: inline-flex;
  flex-shrink: 0;
}

.target-item[aria-selected="true"] .ico {
  color: var(--ink-2);
}

.target-text {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
}

.target-title {
  font-size: 13.5px;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: flex;
  align-items: center;
  gap: 6px;
}

.target-sub {
  font-size: 12px;
  color: var(--ink-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dot-live {
  width: 6px;
  height: 6px;
  border-radius: var(--r-pill);
  background: var(--accent);
  flex-shrink: 0;
}

.dot-ok {
  width: 6px;
  height: 6px;
  border-radius: var(--r-pill);
  background: var(--ok);
  flex-shrink: 0;
}

.dot-err {
  width: 6px;
  height: 6px;
  border-radius: var(--r-pill);
  background: var(--err);
  flex-shrink: 0;
}

.target-empty {
  padding: 12px 10px;
  font-size: 13px;
  color: var(--ink-3);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.status-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--r);
  font-size: 13px;
}

.status-line.ok {
  background: var(--ok-soft);
  color: var(--ink);
}

.status-line.err {
  background: var(--err-soft);
  color: var(--ink);
}

.status-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.dialog-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 16px;
  background: var(--bg-side);
  border-top: 1px solid var(--line);
}

/* ---- Buttons (DESIGN.md §6: exactly one orange primary button) ---------------------- */

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: var(--r);
  border: 0;
  font-family: var(--sans);
  font-size: 13.5px;
  font-weight: 500;
  line-height: 1.25;
  color: var(--ink);
  background: var(--btn);
  cursor: pointer;
  white-space: nowrap;
}

.btn:hover:not(:disabled) {
  background: var(--btn-hover);
}

.btn:disabled {
  opacity: .45;
  cursor: default;
}

.btn.primary {
  background: var(--accent);
  color: var(--on-accent);
}

.btn.primary:hover:not(:disabled) {
  background: var(--accent-hover);
}

.btn.quiet {
  background: transparent;
  color: var(--ink-2);
  padding: 6px 10px;
}

.btn.quiet:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--ink);
}

.btn.icon-only {
  padding: 6px;
}
`;
