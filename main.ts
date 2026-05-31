import {
	App,
	MarkdownPostProcessorContext,
	Plugin,
	PluginSettingTab,
	Setting,
} from "obsidian";
import {
	Decoration,
	DecorationSet,
	EditorView,
	PluginValue,
	ViewPlugin,
	ViewUpdate,
	WidgetType,
} from "@codemirror/view";
import { RangeSetBuilder } from "@codemirror/state";

/* ------------------------------------------------------------------ *
 *  Settings
 * ------------------------------------------------------------------ */

interface SideMemoSettings {
	noteWidth: number; // px width of the sticky note
	colGap: number; // px gap between the text column and the note
	showMarker: boolean; // show a small marker where a memo was written
	marker: string; // the marker glyph
	enableInCode: boolean; // allow ((memo)) inside code blocks (in comments)
}

const DEFAULT_SETTINGS: SideMemoSettings = {
	noteWidth: 240,
	colGap: 28,
	showMarker: true,
	marker: "🔖",
	enableInCode: true,
};

// Minimum breathing room kept between a note and the pane's right edge.
const EDGE_PAD = 12;
// Below this much free space to the right of the text, collapse to a tab.
const MIN_NOTE_WIDTH = 140;

// Shared, module-level snapshot so the CodeMirror ViewPlugin (which is built
// by the editor, not by us) can read the current settings without a facet.
let SETTINGS: SideMemoSettings = { ...DEFAULT_SETTINGS };
// Bumped whenever settings change; the ViewPlugin rebuilds when it notices.
let SETTINGS_VERSION = 0;

/* ------------------------------------------------------------------ *
 *  Memo detection (shared by editor + reading view)
 * ------------------------------------------------------------------ */

interface Memo {
	from: number;
	to: number;
	text: string;
	offsetLines: number; // vertical nudge in line-heights (+down / -up)
	icon: string; // marker glyph for this memo
	typeCls: string; // type class (default | warn | question | info)
}

// A leading single-char prefix selects the memo type (icon + colour).
// + / - are reserved for the offset, so types use ! ? *.
const TYPE_MAP: Record<string, { icon: string; cls: string }> = {
	"!": { icon: "⚠️", cls: "warn" },
	"?": { icon: "❓", cls: "question" },
	"*": { icon: "✨", cls: "info" },
	"+": { icon: "+α", cls: "plus" },
};

// Matches ((memo text)). Non-greedy so it stops at the first closing )).
const MEMO_RE = /\(\((.+?)\)\)/g;

// A leading +N / -N inside the memo is a vertical offset, not content.
const OFFSET_RE = /^([+-]\d+)\s+([\s\S]+)$/;
// A leading ! ? * + (followed by a space) selects the type. The offset is
// parsed first, so a "+" here is always followed by a space (never a digit).
const TYPE_RE = /^([!?*+])\s+([\s\S]+)$/;

interface ParsedMemo {
	offsetLines: number;
	text: string;
	icon: string;
	typeCls: string;
}

// Split the raw inner text into offset, type and the remaining content.
function parseInner(inner: string): ParsedMemo {
	let trimmed = inner.trim();
	let offsetLines = 0;

	const om = trimmed.match(OFFSET_RE);
	if (om) {
		offsetLines = parseInt(om[1], 10);
		trimmed = om[2].trim();
	}

	let icon = SETTINGS.marker;
	let typeCls = "default";
	const tm = trimmed.match(TYPE_RE);
	if (tm && TYPE_MAP[tm[1]]) {
		icon = TYPE_MAP[tm[1]].icon;
		typeCls = TYPE_MAP[tm[1]].cls;
		trimmed = tm[2].trim();
	}

	return { offsetLines, text: trimmed, icon, typeCls };
}

// Scan one line of text for ((memo)) matches. When checkInlineCode is true we
// skip matches inside `inline code`; inside fenced code that check is off.
function scanLine(
	text: string,
	lineFrom: number,
	checkInlineCode: boolean,
	out: Memo[]
) {
	MEMO_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = MEMO_RE.exec(text)) !== null) {
		const idx = m.index;
		if (checkInlineCode) {
			const before = text.slice(0, idx);
			const ticks = (before.match(/`/g) || []).length;
			if (ticks % 2 === 1) continue; // inside inline code
		}
		const { offsetLines, text: content, icon, typeCls } = parseInner(m[1]);
		if (!content) continue;
		out.push({
			from: lineFrom + idx,
			to: lineFrom + idx + m[0].length,
			text: content,
			offsetLines,
			icon,
			typeCls,
		});
	}
}

// Scan the document for memos, tracking fenced code blocks. Memos inside code
// are honoured only when enableInCode is set (write them inside a comment).
function findMemos(view: EditorView): Memo[] {
	const out: Memo[] = [];
	const doc = view.state.doc;
	const ranges = view.visibleRanges;
	const isVisible = (from: number, to: number) =>
		ranges.some((r) => from <= r.to && to >= r.from);

	let inFence = false;
	const lastLine = doc.lines;
	for (let i = 1; i <= lastLine; i++) {
		const line = doc.line(i);
		const text = line.text;

		// Toggle fenced code state on ``` or ~~~ fences.
		if (/^\s*(```|~~~)/.test(text)) {
			inFence = !inFence;
			continue;
		}
		if (inFence && !SETTINGS.enableInCode) continue;
		if (!isVisible(line.from, line.to)) continue;

		// Inside fenced code, don't apply the inline-code (backtick) skip.
		scanLine(text, line.from, !inFence, out);
	}
	return out;
}

/* ------------------------------------------------------------------ *
 *  Live preview: marker widget + floating margin notes
 * ------------------------------------------------------------------ */

class MarkerWidget extends WidgetType {
	constructor(private icon: string, private typeCls: string) {
		super();
	}
	eq(other: MarkerWidget): boolean {
		return other.icon === this.icon && other.typeCls === this.typeCls;
	}
	toDOM(): HTMLElement {
		const span = document.createElement("span");
		span.className = `side-memo-marker type-${this.typeCls}`;
		if (SETTINGS.showMarker) span.textContent = this.icon;
		return span;
	}
	ignoreEvent(): boolean {
		return false;
	}
}

function buildDecorations(view: EditorView, memos: Memo[]): DecorationSet {
	const builder = new RangeSetBuilder<Decoration>();
	const sel = view.state.selection.main;
	for (const memo of memos) {
		// Reveal the raw ((...)) text when the cursor/selection touches it,
		// so editing stays natural.
		const overlaps = sel.from <= memo.to && sel.to >= memo.from;
		if (overlaps) continue;
		builder.add(
			memo.from,
			memo.to,
			Decoration.replace({
				widget: new MarkerWidget(memo.icon, memo.typeCls),
			})
		);
	}
	return builder.finish();
}

class SideMemoView implements PluginValue {
	decorations: DecorationSet;
	private view: EditorView;
	private layer: HTMLElement;
	private memos: Memo[] = [];
	private noteEls: HTMLElement[] = []; // the inline note / compact tab
	private popEls: HTMLElement[] = []; // the hover popover (compact mode)
	private version = SETTINGS_VERSION;
	private onScroll = () => this.position();

	constructor(view: EditorView) {
		this.view = view;
		this.layer = document.createElement("div");
		this.layer.className = "side-memo-layer";
		// Append to the editor element (which CM keeps position:relative).
		view.dom.appendChild(this.layer);
		view.scrollDOM.addEventListener("scroll", this.onScroll, {
			passive: true,
		});
		this.decorations = Decoration.none;
		this.rebuild();
	}

	update(u: ViewUpdate) {
		if (
			u.docChanged ||
			u.viewportChanged ||
			u.selectionSet ||
			u.geometryChanged ||
			this.version !== SETTINGS_VERSION
		) {
			this.version = SETTINGS_VERSION;
			this.rebuild();
		}
	}

	private rebuild() {
		this.memos = findMemos(this.view);
		this.decorations = buildDecorations(this.view, this.memos);
		this.view.dom.classList.toggle("has-side-memo", this.memos.length > 0);
		if (!this.memos.length) {
			this.view.contentDOM.style.paddingRight = "";
		}
		this.renderNotes();
		// Defer positioning until layout has settled.
		requestAnimationFrame(() => this.position());
	}

	private renderNotes() {
		this.layer.empty();
		this.noteEls = [];
		this.popEls = [];
		this.memos.forEach((memo) => {
			const el = this.layer.createDiv({
				cls: `side-memo-note type-${memo.typeCls}`,
			});
			// Full text (shown inline / non-compact) ...
			el.createSpan({ cls: "side-memo-text", text: memo.text });
			// ... and the marker icon shown when collapsed to a tab, matching
			// the icon left in the body so the two read as the same memo.
			el.createSpan({
				cls: "side-memo-tabicon",
				text: memo.icon,
			});
			// A separate, page-edge popover shown on hover in compact mode.
			// It is the *tab* (el) that is the stationary hover trigger, so
			// showing the popover never moves the trigger -> no flicker.
			const pop = this.layer.createDiv({
				cls: `side-memo-pop type-${memo.typeCls}`,
			});
			pop.setText(memo.text);
			el.addEventListener("mouseenter", () =>
				pop.addClass("is-visible")
			);
			el.addEventListener("mouseleave", () =>
				pop.removeClass("is-visible")
			);
			this.noteEls.push(el);
			this.popEls.push(pop);
		});
	}

	// Place every note in a single column just to the right of the text, using
	// the empty space that "readable line length" already leaves — so the body
	// width is untouched and notes sit near the text, not at the pane edge.
	private position() {
		if (!this.noteEls.length) return;
		const editorRect = this.view.dom.getBoundingClientRect();
		const contentRect = this.view.contentDOM.getBoundingClientRect();
		const lineH = this.view.defaultLineHeight || 24;

		const desiredLeft =
			contentRect.right - editorRect.left + SETTINGS.colGap;
		// Free space to the right of the text column.
		const available = editorRect.width - desiredLeft - EDGE_PAD;
		// Plenty of room -> show inline (shrunk to fit so it never overlaps).
		// Too little -> collapse to a tab that expands on hover.
		const compact = available < MIN_NOTE_WIDTH;
		this.layer.classList.toggle("is-compact", compact);
		const width = Math.min(SETTINGS.noteWidth, Math.max(available, 0));

		const TAB_W = 40; // matches the compact tab width in CSS
		const TAB_GAP = 15; // gap between the text and the compact tab

		// Compact tab placement: sit TAB_GAP to the right of the text column.
		// Only when that would push the tab off the pane do we reserve just
		// enough right padding to keep the TAB_GAP intact (no wasted space).
		let compactRight = EDGE_PAD;
		let compactPad = 0;
		if (compact) {
			const boxRight = contentRect.right - editorRect.left;
			compactRight = editorRect.width - (boxRight + TAB_GAP + TAB_W);
			if (compactRight < EDGE_PAD) {
				compactPad = EDGE_PAD - compactRight;
				compactRight = EDGE_PAD;
			}
		}
		this.view.contentDOM.style.paddingRight =
			compactPad > 0 ? `${compactPad}px` : "";

		const placed: { el: HTMLElement; pop: HTMLElement | null; top: number }[] =
			[];
		this.memos.forEach((memo, i) => {
			const el = this.noteEls[i];
			const pop = this.popEls[i] ?? null;
			if (!el) return;
			const coords = this.view.coordsAtPos(memo.from);
			if (!coords) {
				el.style.display = "none";
				if (pop) pop.style.display = "none";
				return;
			}
			el.style.display = "";
			if (compact) {
				// The tab stays TAB_GAP right of the text (reachable) and never
				// resizes — it is purely the hover trigger.
				el.style.left = "auto";
				el.style.right = `${compactRight}px`;
				el.style.width = ""; // CSS sets the thin tab width
				// The popover is pinned to the pane's right edge (full width),
				// so its right edge always reaches the page edge.
				if (pop) {
					// Cap the width so the popover keeps a margin from BOTH
					// edges (it never reaches the page's left edge).
					const popW = Math.min(
						SETTINGS.noteWidth,
						editorRect.width - EDGE_PAD * 2
					);
					pop.style.display = "";
					pop.style.left = "auto";
					pop.style.right = `${EDGE_PAD}px`;
					pop.style.width = `${popW}px`;
				}
			} else {
				// Right-anchor to the pane edge: the note hugs the right side,
				// leaving the gap on the text side so overlap is minimised.
				el.style.left = "auto";
				el.style.right = `${EDGE_PAD}px`;
				el.style.width = `${width}px`;
				if (pop) pop.style.display = "none"; // not needed inline
			}
			const top =
				coords.top - editorRect.top + memo.offsetLines * lineH;
			placed.push({ el, pop, top });
		});

		placed.sort((a, b) => a.top - b.top);
		let lastBottom = -Infinity;
		for (const p of placed) {
			let top = p.top;
			if (top < lastBottom + 4) top = lastBottom + 4;
			p.el.style.top = `${top}px`;
			if (p.pop) p.pop.style.top = `${top}px`;
			lastBottom = top + p.el.offsetHeight;
		}
	}

	destroy() {
		this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
		this.layer.remove();
		this.view.dom.classList.remove("has-side-memo");
		this.view.contentDOM.style.paddingRight = "";
	}
}

const sideMemoViewPlugin = ViewPlugin.fromClass(SideMemoView, {
	decorations: (v) => v.decorations,
});

/* ------------------------------------------------------------------ *
 *  Reading view: replace ((...)) with marker + a margin aside
 * ------------------------------------------------------------------ */

function readingViewProcessor(
	el: HTMLElement,
	_ctx: MarkdownPostProcessorContext
) {
	const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
	const targets: Text[] = [];
	let node: Node | null;
	while ((node = walker.nextNode())) {
		const t = node as Text;
		if (t.nodeValue && t.nodeValue.includes("((")) targets.push(t);
	}

	let found = false;
	for (const text of targets) {
		// Never touch code.
		if (text.parentElement?.closest("code, pre")) continue;
		const value = text.nodeValue || "";
		if (!/\(\(.+?\)\)/.test(value)) continue;

		const frag = document.createDocumentFragment();
		let last = 0;
		let m: RegExpExecArray | null;
		const re = /\(\((.+?)\)\)/g;
		while ((m = re.exec(value)) !== null) {
			const { text: content, icon, typeCls } = parseInner(m[1]);
			if (!content) continue;
			found = true;
			frag.appendChild(document.createTextNode(value.slice(last, m.index)));

			const wrap = document.createElement("span");
			wrap.className = "side-memo-inline";

			const marker = document.createElement("span");
			marker.className = `side-memo-marker type-${typeCls}`;
			if (SETTINGS.showMarker) marker.textContent = icon;
			wrap.appendChild(marker);

			const aside = document.createElement("span");
			aside.className = `side-memo-note side-memo-note-reading type-${typeCls}`;
			aside.textContent = content;
			wrap.appendChild(aside);

			frag.appendChild(wrap);
			last = m.index + m[0].length;
		}
		frag.appendChild(document.createTextNode(value.slice(last)));
		text.parentNode?.replaceChild(frag, text);
	}

	if (found) {
		el.closest(".markdown-preview-view")?.classList.add("has-side-memo");
	}
}

/* ------------------------------------------------------------------ *
 *  Plugin
 * ------------------------------------------------------------------ */

export default class SideMemoPlugin extends Plugin {
	settings: SideMemoSettings = { ...DEFAULT_SETTINGS };

	async onload() {
		await this.loadSettings();
		this.applyCssVars();

		this.registerEditorExtension(sideMemoViewPlugin);
		this.registerMarkdownPostProcessor(readingViewProcessor);
		this.addSettingTab(new SideMemoSettingTab(this.app, this));
	}

	onunload() {
		document.body.style.removeProperty("--side-memo-margin");
		document.body.style.removeProperty("--side-memo-note-width");
	}

	async loadSettings() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			await this.loadData()
		);
		SETTINGS = this.settings;
	}

	async saveSettings() {
		await this.saveData(this.settings);
		SETTINGS = this.settings;
		SETTINGS_VERSION++;
		this.applyCssVars();
		this.refreshViews();
	}

	private applyCssVars() {
		// Used by the reading-view margin reservation.
		document.body.style.setProperty(
			"--side-memo-margin",
			`${this.settings.noteWidth + this.settings.colGap}px`
		);
		// Width used when a collapsed tab expands on hover.
		document.body.style.setProperty(
			"--side-memo-note-width",
			`${this.settings.noteWidth}px`
		);
	}

	// Nudge every open editor + reading view to re-render with new settings.
	private refreshViews() {
		this.app.workspace.iterateAllLeaves((leaf) => {
			const view = leaf.view as any;
			const cm: EditorView | undefined = view?.editor?.cm;
			if (cm) cm.dispatch({}); // empty tx -> ViewPlugin.update -> rebuild
			view?.previewMode?.rerender?.(true);
		});
	}
}

class SideMemoSettingTab extends PluginSettingTab {
	plugin: SideMemoPlugin;

	constructor(app: App, plugin: SideMemoPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("付箋の幅")
			.setDesc("右に表示する付箋（メモ）の幅 (px)。")
			.addSlider((s) =>
				s
					.setLimits(140, 400, 10)
					.setValue(this.plugin.settings.noteWidth)
					.setDynamicTooltip()
					.onChange(async (v) => {
						this.plugin.settings.noteWidth = v;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("本文との間隔")
			.setDesc("本文の右端と付箋との間にあける間隔 (px)。")
			.addSlider((s) =>
				s
					.setLimits(0, 120, 4)
					.setValue(this.plugin.settings.colGap)
					.setDynamicTooltip()
					.onChange(async (v) => {
						this.plugin.settings.colGap = v;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("コードブロック内でも有効")
			.setDesc(
				"コードのコメント内に ((メモ)) と書くと、その行の右に表示します。コードに偶然 (( が出る場合はOFFに。"
			)
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.enableInCode)
					.onChange(async (v) => {
						this.plugin.settings.enableInCode = v;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("印を表示")
			.setDesc("メモを書いた場所に小さな印を残します。")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.showMarker)
					.onChange(async (v) => {
						this.plugin.settings.showMarker = v;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("印の文字")
			.setDesc("メモ位置に表示する記号 (絵文字も可)。")
			.addText((t) =>
				t
					.setValue(this.plugin.settings.marker)
					.onChange(async (v) => {
						this.plugin.settings.marker = v || "🔖";
						await this.plugin.saveSettings();
					})
			);
	}
}
