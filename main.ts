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
	marginWidth: number; // px reserved on the right
	rightGap: number; // px gap between the note and the right edge of the pane
	showMarker: boolean; // show a small marker where a memo was written
	marker: string; // the marker glyph
	enableInCode: boolean; // allow ((memo)) inside code blocks (in comments)
}

const DEFAULT_SETTINGS: SideMemoSettings = {
	marginWidth: 260,
	rightGap: 40,
	showMarker: true,
	marker: "🔖",
	enableInCode: true,
};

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
}

// Matches ((memo text)). Non-greedy so it stops at the first closing )).
const MEMO_RE = /\(\((.+?)\)\)/g;

// A leading +N / -N inside the memo is a vertical offset, not content.
const OFFSET_RE = /^([+-]\d+)\s+([\s\S]+)$/;

// Split the raw inner text into { offsetLines, text }.
function parseInner(inner: string): { offsetLines: number; text: string } {
	const trimmed = inner.trim();
	const om = trimmed.match(OFFSET_RE);
	if (om) {
		return { offsetLines: parseInt(om[1], 10), text: om[2].trim() };
	}
	return { offsetLines: 0, text: trimmed };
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
		const { offsetLines, text: content } = parseInner(m[1]);
		if (!content) continue;
		out.push({
			from: lineFrom + idx,
			to: lineFrom + idx + m[0].length,
			text: content,
			offsetLines,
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
	eq(): boolean {
		return true;
	}
	toDOM(): HTMLElement {
		const span = document.createElement("span");
		span.className = "side-memo-marker";
		if (SETTINGS.showMarker) span.textContent = SETTINGS.marker;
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
			Decoration.replace({ widget: new MarkerWidget() })
		);
	}
	return builder.finish();
}

class SideMemoView implements PluginValue {
	decorations: DecorationSet;
	private view: EditorView;
	private layer: HTMLElement;
	private memos: Memo[] = [];
	private noteEls: HTMLElement[] = [];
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
		this.renderNotes();
		// Defer positioning until layout has settled.
		requestAnimationFrame(() => this.position());
	}

	private renderNotes() {
		this.layer.empty();
		this.noteEls = this.memos.map((memo) => {
			const el = this.layer.createDiv({ cls: "side-memo-note" });
			el.setText(memo.text);
			return el;
		});
	}

	// Place each note at the vertical position of the line it belongs to,
	// then nudge overlapping notes downward so they stack instead of collide.
	private position() {
		if (!this.noteEls.length) return;
		const editorRect = this.view.dom.getBoundingClientRect();
		const lineH = this.view.defaultLineHeight || 24;

		const placed: { el: HTMLElement; top: number }[] = [];
		this.memos.forEach((memo, i) => {
			const el = this.noteEls[i];
			if (!el) return;
			const coords = this.view.coordsAtPos(memo.from);
			if (!coords) {
				el.style.display = "none";
				return;
			}
			el.style.display = "";
			const top =
				coords.top - editorRect.top + memo.offsetLines * lineH;
			placed.push({ el, top });
		});

		placed.sort((a, b) => a.top - b.top);
		let lastBottom = -Infinity;
		for (const p of placed) {
			let top = p.top;
			if (top < lastBottom + 4) top = lastBottom + 4;
			p.el.style.top = `${top}px`;
			lastBottom = top + p.el.offsetHeight;
		}
	}

	destroy() {
		this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
		this.layer.remove();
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
			const { text: content } = parseInner(m[1]);
			if (!content) continue;
			found = true;
			frag.appendChild(document.createTextNode(value.slice(last, m.index)));

			const wrap = document.createElement("span");
			wrap.className = "side-memo-inline";

			const marker = document.createElement("span");
			marker.className = "side-memo-marker";
			if (SETTINGS.showMarker) marker.textContent = SETTINGS.marker;
			wrap.appendChild(marker);

			const aside = document.createElement("span");
			aside.className = "side-memo-note side-memo-note-reading";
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
		document.body.style.removeProperty("--side-memo-gap");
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
		document.body.style.setProperty(
			"--side-memo-margin",
			`${this.settings.marginWidth}px`
		);
		document.body.style.setProperty(
			"--side-memo-gap",
			`${this.settings.rightGap}px`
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
			.setName("余白の幅")
			.setDesc("メモを表示する右余白の幅 (px)。本文はこの分だけ左に詰まります。")
			.addSlider((s) =>
				s
					.setLimits(160, 420, 10)
					.setValue(this.plugin.settings.marginWidth)
					.setDynamicTooltip()
					.onChange(async (v) => {
						this.plugin.settings.marginWidth = v;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("右端の余白")
			.setDesc("付箋と画面の右端との間にあける余白 (px)。")
			.addSlider((s) =>
				s
					.setLimits(0, 160, 4)
					.setValue(this.plugin.settings.rightGap)
					.setDynamicTooltip()
					.onChange(async (v) => {
						this.plugin.settings.rightGap = v;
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
