// Script view: a form-style, screenplay view of the current ink file.
//
// One row per source line: Speaker · Line · Tags. Dialogue text, speakers
// and (non-id) tags are editable; logic, diverts and comments show as grey
// chips that jump to the code view. Every edit is applied to the Ace
// document through EditorView, so undo, save, live compile and git all see
// ordinary text edits. The model (scriptModel.js) guarantees only the edited
// span changes and that `# id:` tags are never touched.

const M = require("./scriptModel.js");
const EditorView = require("./editorView.js").EditorView;

let root = null;
let rowsEl = null;
let menuEl = null;
let menu = null;                // open speaker menu: {input, items, active}
let toastEl = null;
let toastTimer = null;

let visible = false;
let rows = [];
let rowByIndex = new Map();
let applyingOwnEdit = false;
let lastEditKey = null;
let lastFocusedIndex = null;
let pendingEmptyRow = null;     // blank line we just created, shown as editable
let activeSpan = null;          // {index, start, end}: source columns the focused field owns
let renderTimer = null;
let speakerCounts = new Map();

let events = {
    visibilityChanged: () => {},
    projectTexts: () => []
};

// ---------------------------------------------------------------------------
// Helpers

function esc(s) {
    return String(s)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function styledText(value) {
    return esc(value)
        .replace(/\{[^{}]*\}/g, m => `<span class="sv-inline">${m}</span>`)
        .replace(/&lt;br\s*\/?&gt;|&lt;&gt;/g, m => `<span class="sv-inline">${m}</span>`);
}

function truncate(s, n) {
    s = s.trim();
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

function fieldText(el) {
    return el.textContent.replace(/ /g, " ").replace(/[\r\n]+/g, " ");
}

function getCaret(el) {
    const sel = window.getSelection();
    if (!sel.rangeCount || !el.contains(sel.anchorNode)) return fieldText(el).length;
    const range = sel.getRangeAt(0).cloneRange();
    range.selectNodeContents(el);
    range.setEnd(sel.anchorNode, sel.anchorOffset);
    return range.toString().length;
}

function setCaret(el, offset) {
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node, remaining = offset;
    while ((node = walker.nextNode())) {
        if (remaining <= node.length) {
            range.setStart(node, remaining);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
            return;
        }
        remaining -= node.length;
    }
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
}

function toast(message) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add("hidden"), 3500);
}

function rowIndexOf(el) {
    const rowEl = el && el.closest && el.closest(".sv-row");
    return rowEl ? parseInt(rowEl.dataset.index, 10) : null;
}

function rowElement(index) {
    return rowsEl.querySelector(`.sv-row[data-index="${index}"]`);
}

// ---------------------------------------------------------------------------
// Model

function currentText() {
    const file = EditorView.getCurrentInkFile();
    return file ? file.getValue() : "";
}

function reparse() {
    rows = M.parse(currentText());
    rowByIndex = new Map(rows.map(r => [r.index, r]));
}

function refreshSpeakers() {
    speakerCounts = new Map();
    const texts = events.projectTexts();
    const all = texts.length ? texts : [currentText()];
    all.forEach(text => {
        const re = /#\s*speaker\s*:\s*([\w-]+)/g;
        let m;
        while ((m = re.exec(text)) !== null) speakerCounts.set(m[1], (speakerCounts.get(m[1]) || 0) + 1);
    });
}

// Apply one model edit to the Ace document. Consecutive edits with the same
// key merge into one undo step (one burst of typing in one field).
function apply(e, key) {
    if (!e) return false;
    const merge = !!key && key === lastEditKey;
    if (!merge) EditorView.markUndoGroup();
    applyingOwnEdit = true;
    try {
        EditorView.applyEdit(e, merge);
    } finally {
        applyingOwnEdit = false;
    }
    lastEditKey = key || null;
    if (!key || !key.startsWith("text:")) activeSpan = null;
    reparse();
    return true;
}

function attempt(fn) {
    try {
        return fn();
    } catch (err) {
        if (err instanceof M.RefusedEdit) {
            toast(err.message);
            return null;
        }
        throw err;
    }
}

// ---------------------------------------------------------------------------
// Rendering

function isEditable(row) {
    return row.type === "line" || row.type === "choice" ||
           (row.type === "blank" && row.index === pendingEmptyRow);
}

function speakerCell(row) {
    if (row.type === "choice") {
        return `<div class="sv-speaker"><span class="sv-choice-marker" title="${row.sticky ? "Sticky choice (+)" : "Choice (*)"}">▸ choice</span></div>`;
    }
    if (row.complex) {
        return `<div class="sv-speaker"><span class="sv-speaker-mixed" title="This line mixes tags and text, so its speaker is edited in the line itself.">mixed</span></div>`;
    }
    const value = row.speaker || "";
    const isNew = value && (speakerCounts.get(value) || 0) <= 1;
    const title = isNew ? "New speaker: not used anywhere else in this project." : "Speaker";
    return `<div class="sv-speaker"><input class="sv-speaker-input${isNew ? " sv-new-speaker" : ""}" ` +
           `placeholder="speaker…" spellcheck="false" value="${esc(value)}" title="${esc(title)}"></div>`;
}

function lineCell(row) {
    const depth = row.type === "choice" ? row.depth - 1 : (row.depth || 0);
    let html = `<div class="sv-linecell" style="padding-left:${depth * 1.4}em">`;
    if (row.prefix && row.prefix.label && row.type !== "blank") {
        const label = row.type === "choice" ? row.prefix.label : row.prefix.label;
        html += `<span class="sv-chip sv-prefix" title="${esc(row.raw.slice(0, row.prefix.end).trim())}">${esc(label)}</span>`;
    }
    const placeholder = row.type === "choice" ? "Choice text…" : "Type a line…";
    html += `<div class="sv-text${row.complex ? " sv-complex" : ""}" contenteditable="plaintext-only" spellcheck="true" ` +
            `data-placeholder="${placeholder}">${styledText(row.text.value)}</div>`;
    if (row.divert) html += `<span class="sv-chip sv-logic sv-jump" title="Divert: open in code view">${esc(row.divert.value)}</span>`;
    return html + "</div>";
}

function tagsCell(row) {
    let html = `<div class="sv-tags">`;
    row.tags.forEach((tag, i) => {
        if (row.type !== "choice" && !row.complex && tag === row.speakerTag) return;
        const title = tag.kind === "protectedId" ? "Voice-line id: protected" :
                      tag.locked ? "Edit this tag in the line or code view" : "Click to edit";
        html += `<span class="sv-tag tag ${tag.kind}${tag.locked ? " locked" : ""}" data-tag="${i}" ` +
                `tabindex="0" title="${title}">${esc(tag.body)}` +
                (tag.locked ? "" : `<button class="sv-tag-x" tabindex="-1" title="Remove tag">×</button>`) +
                `</span>`;
    });
    if (!row.complex) html += `<button class="sv-add-tag" title="Add tag">+</button>`;
    return html + "</div>";
}

function rowHTML(row) {
    const attrs = `data-index="${row.index}"`;
    switch (row.type) {
        case "knot":
            return `<div class="sv-row sv-knot sv-jump-row" ${attrs} title="Open in code view">` +
                   `<span class="sv-knot-punct">${row.isFunction ? "function" : "==="}</span> ${esc(row.name)}</div>`;
        case "stitch":
            return `<div class="sv-row sv-stitch sv-jump-row" ${attrs} title="Open in code view">` +
                   `<span class="sv-knot-punct">=</span> ${esc(row.name)}</div>`;
        case "gather":
            return `<div class="sv-row sv-gather sv-jump-row" ${attrs} style="--depth:${row.depth - 1}" title="Gather">` +
                   `<span>${esc(row.label)}</span></div>`;
        case "logic":
            return `<div class="sv-row sv-logic-row" ${attrs}><div class="sv-speaker"></div>` +
                   `<div class="sv-linecell"><span class="sv-chip sv-logic sv-jump kind-${row.kind}" title="Open in code view">` +
                   `${esc(truncate(row.raw, 90))}</span></div><div></div></div>`;
        case "blank":
            if (!isEditable(row)) return `<div class="sv-row sv-blank" ${attrs}></div>`;
            // fall through: a blank line we just created, ready for typing
        default:
            return `<div class="sv-row sv-${row.type === "blank" ? "line" : row.type}" ${attrs}>` +
                   speakerCell(row) + lineCell(row) + tagsCell(row) + `</div>`;
    }
}

function renderAll() {
    if (!rowsEl) return;
    const focus = captureFocus();
    const scrollTop = root.scrollTop;
    refreshSpeakers();

    // Collapse runs of blank lines into one spacer.
    const html = [];
    let lastBlank = false;
    rows.forEach(row => {
        // Comments and TODOs are for the code view; Script view shows only
        // what plays.
        if (row.type === "logic" && (row.kind === "comment" || row.kind === "todo")) return;
        const blank = row.type === "blank" && !isEditable(row);
        if (blank && lastBlank) return;
        lastBlank = blank;
        html.push(rowHTML(row));
    });
    html.push(`<div class="sv-row sv-add-line"><div></div><div class="sv-linecell"><button class="sv-add-line-btn">+ Add line</button></div><div></div></div>`);
    rowsEl.innerHTML = html.join("");

    root.scrollTop = scrollTop;
    restoreFocus(focus);
}

function renderRow(index, focus) {
    const el = rowElement(index);
    const row = rowByIndex.get(index);
    if (!el || !row) return renderAll();
    el.outerHTML = rowHTML(row);
    if (focus) restoreFocus(focus);
}

function captureFocus() {
    const active = document.activeElement;
    if (!active || !rowsEl.contains(active)) return null;
    const index = rowIndexOf(active);
    if (active.classList.contains("sv-text")) return { index, field: "text", caret: getCaret(active) };
    if (active.classList.contains("sv-speaker-input")) return { index, field: "speaker" };
    return null;
}

function restoreFocus(focus) {
    if (!focus) return;
    focusField(focus.index, focus.field, focus.caret);
}

function focusField(index, field, caret) {
    const el = rowElement(index);
    if (!el) return;
    if (field === "speaker") {
        const input = el.querySelector(".sv-speaker-input");
        if (input) { input.focus(); return; }
    }
    const text = el.querySelector(".sv-text");
    if (!text) return;
    setCaret(text, caret === undefined ? fieldText(text).length : caret);
    if (visible) text.scrollIntoView({ block: "nearest" });
}

function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => {
        if (!visible) return;
        reparse();
        renderAll();
    }, 80);
}

// Scroll to the row for a source line (or the nearest one above it).
function reveal(sourceRow) {
    if (!visible) return;
    let target = null;
    rowsEl.querySelectorAll(".sv-row[data-index]").forEach(el => {
        if (parseInt(el.dataset.index, 10) <= sourceRow) target = el;
    });
    if (!target) return;
    target.scrollIntoView({ block: "center" });
    target.classList.add("sv-flash");
    setTimeout(() => target.classList.remove("sv-flash"), 900);
}

// ---------------------------------------------------------------------------
// Editing actions

function editableIndices() {
    return [...rowsEl.querySelectorAll(".sv-row .sv-text")].map(el => rowIndexOf(el));
}

function spanFor(el) {
    const index = rowIndexOf(el);
    const row = rowByIndex.get(index);
    if (!row) return null;
    if (!activeSpan || activeSpan.index !== index) {
        activeSpan = { index, start: row.text.start, end: row.text.end };
    }
    return activeSpan;
}

function onTextInput(el) {
    const span = spanFor(el);
    if (!span) return;
    const row = rowByIndex.get(span.index);
    const value = fieldText(el);
    const current = row.raw.slice(span.start, span.end);
    if (value === current) return;
    const result = attempt(() => M.replaceSpan(row, span.start, span.end, value));
    if (!result) {
        // Refused: put the field back in step with the source.
        const caret = getCaret(el);
        el.textContent = current;
        setCaret(el, Math.min(caret, current.length));
        return;
    }
    apply(result.edit, "text:" + span.index);
    span.end = result.end;
}

// When the writer leaves a field: drop stray outer spaces, then redraw the
// row if the parser now reads it differently (e.g. a divert was typed).
function onTextBlur(el) {
    const index = rowIndexOf(el);
    const span = activeSpan && activeSpan.index === index ? activeSpan : null;
    activeSpan = null;
    let row = rowByIndex.get(index);
    if (!row) return;

    if (span) {
        const current = row.raw.slice(span.start, span.end);
        const trimmed = current.trim();
        if (trimmed !== current) {
            const result = attempt(() => M.replaceSpan(row, span.start, span.end, trimmed));
            if (result) apply(result.edit, "text:" + index);
            row = rowByIndex.get(index);
        }
    }
    lastEditKey = null;

    setTimeout(() => {
        const rowEl = rowElement(index);
        const field = rowEl && rowEl.querySelector(".sv-text");
        if (!field || field === document.activeElement || !row) return;
        if (document.activeElement && document.activeElement.classList.contains("sv-tag-input") &&
            rowEl.contains(document.activeElement)) return;
        if (!isEditable(row) || fieldText(field).trim() !== row.text.value) {
            renderRow(index, captureFocus());
        } else if (field.innerHTML !== styledText(row.text.value)) {
            field.innerHTML = styledText(row.text.value);
        }
    }, 0);
}

function speakerFor(row) {
    return row.type === "choice" ? "" : (row.speaker || "");
}

function splitOrInsert(el) {
    const index = rowIndexOf(el);
    const row = rowByIndex.get(index);
    if (!row) return;
    const value = fieldText(el);
    const caret = getCaret(el);
    const before = value.slice(0, caret).replace(/\s+$/, "");
    const after = value.slice(caret).trim();
    if (M.idsIn(after).length) return toast("Voice-line ids (# id:) can't be moved in Script view.");

    const key = "split:" + index;
    const span = spanFor(el);
    lastEditKey = null;
    if (before !== row.raw.slice(span.start, span.end)) {
        const result = attempt(() => M.replaceSpan(row, span.start, span.end, before));
        if (!result) return;
        apply(result.edit, key);
    }
    activeSpan = null;
    const current = rowByIndex.get(index);
    const e = attempt(() => M.insertLineAfter(current, after, speakerFor(current)));
    if (!e) return;
    apply(e, key);
    lastEditKey = null;
    pendingEmptyRow = after || speakerFor(current) ? null : index + 1;
    renderAll();
    focusField(index + 1, "text", 0);
}

function deleteEmptyRow(el) {
    const index = rowIndexOf(el);
    const row = rowByIndex.get(index);
    if (!row) return;
    const order = editableIndices();
    const prev = order[order.indexOf(index) - 1];
    const e = attempt(() => M.deleteLine(row, rows));
    if (!e) return;
    lastEditKey = null;
    apply(e, null);
    pendingEmptyRow = null;
    renderAll();
    if (prev !== undefined) focusField(prev, "text");
}

function moveVertical(el, direction) {
    const index = rowIndexOf(el);
    const order = editableIndices();
    const next = order[order.indexOf(index) + direction];
    if (next === undefined) return;
    const caret = getCaret(el);
    focusField(next, "text", caret);
}

function onPaste(el, event) {
    const text = (event.clipboardData || window.clipboardData).getData("text/plain");
    if (!text) return;
    const index = rowIndexOf(el);
    const row = rowByIndex.get(index);
    if (!row) return;

    const single = !/[\r\n]/.test(text.trim());
    const hasPrefix = /^\s*[A-Za-z][A-Za-z0-9_ -]{0,30}?\s*:\s+\S/.test(text);
    if (single && !hasPrefix) {
        if (text.includes("#") && !row.complex) {
            event.preventDefault();
            return toast("Tags go in the Tags column.");
        }
        return; // let the browser paste plain text; the input handler applies it
    }
    event.preventDefault();

    const items = M.parsePaste(text, speakerCounts.keys(), speakerFor(row));
    if (!items.length) return;
    if (items.some(it => M.idsIn(it.text).length)) {
        return toast("Pasted text contains voice-line ids (# id:). Paste those in the code view.");
    }

    const key = "paste:" + index;
    lastEditKey = null;
    let current = row;
    let start = 0;
    if (fieldText(el).trim() === "" && isEditable(row) && row.type !== "choice") {
        apply(attempt(() => M.editText(current, items[0].text)), key);
        current = rowByIndex.get(index);
        if (items[0].speaker && items[0].speaker !== current.speaker && !current.complex) {
            apply(attempt(() => M.setSpeaker(current, items[0].speaker)), key);
            current = rowByIndex.get(index);
        }
        start = 1;
    }
    for (let i = start; i < items.length; i++) {
        const e = attempt(() => M.insertLineAfter(current, items[i].text, items[i].speaker));
        if (!e) break;
        apply(e, key);
        current = rowByIndex.get(current.index + 1);
    }
    lastEditKey = null;
    pendingEmptyRow = null;
    renderAll();
    focusField(current.index, "text");
}

function onSpeakerChange(input) {
    const index = rowIndexOf(input);
    const row = rowByIndex.get(index);
    if (!row) return;
    const value = input.value.trim();
    lastEditKey = null;
    const e = attempt(() => M.setSpeaker(row, value));
    if (e) apply(e, null);
    else input.value = row.speaker || "";
    lastEditKey = null;
    refreshSpeakers();
    if (rowByIndex.get(index)) renderRow(index);
}

function openTagEditor(index, tagIndex) {
    const el = rowElement(index);
    const row = rowByIndex.get(index);
    if (!el || !row) return;
    const tags = el.querySelector(".sv-tags");
    const input = document.createElement("input");
    input.className = "sv-tag-input";
    input.spellcheck = false;
    input.placeholder = "tag or key:value";
    let anchor;
    if (tagIndex >= 0) {
        anchor = tags.querySelector(`.sv-tag[data-tag="${tagIndex}"]`);
        input.value = row.tags[tagIndex].body;
        anchor.replaceWith(input);
    } else {
        anchor = tags.querySelector(".sv-add-tag");
        tags.insertBefore(input, anchor);
    }
    input.focus();
    input.select();

    let done = false;
    const finish = (commit) => {
        if (done) return;
        done = true;
        const current = rowByIndex.get(index);
        if (commit && current) {
            const body = input.value.trim();
            lastEditKey = null;
            const e = attempt(() => tagIndex >= 0 ? M.editTag(current, tagIndex, body) : M.insertTag(current, body));
            if (e) apply(e, null);
            lastEditKey = null;
        }
        renderRow(index);
    };
    input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); finish(true); focusField(index, "text"); }
        else if (ev.key === "Escape") { ev.preventDefault(); finish(false); focusField(index, "text"); }
        ev.stopPropagation();
    });
    input.addEventListener("blur", () => finish(true));
}

function removeTag(index, tagIndex) {
    const row = rowByIndex.get(index);
    if (!row) return;
    lastEditKey = null;
    const e = attempt(() => M.removeTag(row, tagIndex));
    if (e) apply(e, null);
    renderRow(index);
}

function addLineAtEnd() {
    const last = [...rows].reverse().find(r => r.type !== "blank");
    let speaker = "";
    for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].speaker) { speaker = rows[i].speaker; break; }
    }
    lastEditKey = null;
    if (!last) {
        // Empty file: the single blank row becomes editable.
        pendingEmptyRow = rows.length ? rows[0].index : null;
        renderAll();
        if (pendingEmptyRow !== null) focusField(pendingEmptyRow, "text");
        return;
    }
    const e = attempt(() => M.insertLineAfter(last, "", speaker));
    if (!e) return;
    apply(e, null);
    pendingEmptyRow = speaker ? null : last.index + 1;
    renderAll();
    focusField(last.index + 1, "text");
}

// Speaker menu: every speaker in the project. It only filters once the
// writer types, so the current speaker never hides the others.
function openSpeakerMenu(input, filter) {
    const all = [...speakerCounts.keys()].sort();
    const query = filter ? input.value.trim().toLowerCase() : "";
    const items = query ? all.filter(s => s.toLowerCase().includes(query)) : all;
    if (!items.length) return closeSpeakerMenu();
    const current = input.value.trim();
    const active = filter ? 0 : items.indexOf(current);
    menu = { input, items, active };
    renderSpeakerMenu();

    const rect = input.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    menuEl.style.top = (rect.bottom - rootRect.top + root.scrollTop + 2) + "px";
    menuEl.style.left = (rect.left - rootRect.left + root.scrollLeft) + "px";
    menuEl.style.minWidth = rect.width + "px";
    menuEl.classList.remove("hidden");
}

function renderSpeakerMenu() {
    const current = menu.input.value.trim();
    menuEl.innerHTML = menu.items.map((s, i) =>
        `<div class="sv-menu-item${s === current ? " current" : ""}${i === menu.active ? " active" : ""}" ` +
        `data-value="${esc(s)}">${esc(s)}</div>`).join("");
    const active = menuEl.querySelector(".active");
    if (active) active.scrollIntoView({ block: "nearest" });
}

function closeSpeakerMenu() {
    menu = null;
    if (menuEl) menuEl.classList.add("hidden");
}

function moveSpeakerMenu(input, direction) {
    if (!menu || menu.input !== input) return openSpeakerMenu(input, false);
    const n = menu.items.length;
    menu.active = menu.active < 0 ? (direction > 0 ? 0 : n - 1) : (menu.active + direction + n) % n;
    renderSpeakerMenu();
}

function pickSpeaker(input, value) {
    const index = rowIndexOf(input);
    closeSpeakerMenu();
    input.value = value;
    onSpeakerChange(input);     // re-renders the row
    focusField(index, "text");
}

function goToCode(index) {
    setVisible(false);
    EditorView.gotoRow(index);
    EditorView.focus();
}

// ---------------------------------------------------------------------------
// Events

function wire() {
    rowsEl.addEventListener("input", (e) => {
        if (e.target.classList.contains("sv-text")) onTextInput(e.target);
        else if (e.target.classList.contains("sv-speaker-input")) openSpeakerMenu(e.target, true);
    });

    rowsEl.addEventListener("beforeinput", (e) => {
        const el = e.target;
        if (!el.classList || !el.classList.contains("sv-text")) return;
        if (e.inputType === "historyUndo" || e.inputType === "historyRedo") {
            e.preventDefault();
            if (e.inputType === "historyUndo") EditorView.undo(); else EditorView.redo();
            return;
        }
        if (e.inputType === "insertParagraph" || e.inputType === "insertLineBreak" ||
            e.inputType === "insertFromDrop") {
            e.preventDefault();
            return;
        }
        const row = rowByIndex.get(rowIndexOf(el));
        if (e.data && e.data.includes("#") && row && !row.complex) {
            e.preventDefault();
            toast("Tags go in the Tags column.");
            openTagEditor(row.index, -1);
        }
    });

    rowsEl.addEventListener("paste", (e) => {
        if (e.target.classList && e.target.classList.contains("sv-text")) onPaste(e.target, e);
    });

    rowsEl.addEventListener("keydown", (e) => {
        const el = e.target;
        const mod = e.metaKey || e.ctrlKey;

        if (mod && !e.altKey && (e.key === "z" || e.key === "Z" || e.key === "y")) {
            if (el.classList.contains("sv-text") || !/^(INPUT|TEXTAREA)$/.test(el.tagName)) {
                e.preventDefault();
                if (e.key === "y" || e.shiftKey) EditorView.redo(); else EditorView.undo();
            }
            return;
        }

        if (el.classList.contains("sv-text")) {
            if (e.key === "Enter" && !e.shiftKey && !mod) {
                e.preventDefault();
                splitOrInsert(el);
            } else if (e.key === "Backspace" && fieldText(el) === "") {
                e.preventDefault();
                deleteEmptyRow(el);
            } else if (e.key === "ArrowUp" && !e.shiftKey) {
                e.preventDefault();
                moveVertical(el, -1);
            } else if (e.key === "ArrowDown" && !e.shiftKey) {
                e.preventDefault();
                moveVertical(el, 1);
            }
        } else if (el.classList.contains("sv-speaker-input")) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                moveSpeakerMenu(el, e.key === "ArrowDown" ? 1 : -1);
            } else if (e.key === "Escape") {
                e.preventDefault();
                closeSpeakerMenu();
            } else if (e.key === "Enter") {
                e.preventDefault();
                if (menu && menu.input === el && menu.active >= 0) {
                    pickSpeaker(el, menu.items[menu.active]);
                    return;
                }
                closeSpeakerMenu();
                const index = rowIndexOf(el);
                el.blur();              // fires change → applies the speaker
                focusField(index, "text");
            }
        } else if (el.classList.contains("sv-tag") && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            if (!el.classList.contains("locked")) openTagEditor(rowIndexOf(el), parseInt(el.dataset.tag, 10));
        } else if (el.classList.contains("sv-tag") && (e.key === "Backspace" || e.key === "Delete")) {
            e.preventDefault();
            if (!el.classList.contains("locked")) removeTag(rowIndexOf(el), parseInt(el.dataset.tag, 10));
        }
    });

    rowsEl.addEventListener("change", (e) => {
        if (e.target.classList.contains("sv-speaker-input")) onSpeakerChange(e.target);
    });

    rowsEl.addEventListener("focusin", (e) => {
        if (e.target.classList.contains("sv-speaker-input")) openSpeakerMenu(e.target, false);
        const index = rowIndexOf(e.target);
        if (index !== null) lastFocusedIndex = index;
        lastEditKey = null;
        activeSpan = null;
    });

    rowsEl.addEventListener("focusout", (e) => {
        if (menu && e.target === menu.input) closeSpeakerMenu();
        if (e.target.classList && e.target.classList.contains("sv-text")) onTextBlur(e.target);
    });

    rowsEl.addEventListener("click", (e) => {
        const target = e.target;
        const index = rowIndexOf(target);

        if (target.classList.contains("sv-add-line-btn")) return addLineAtEnd();
        if (target.classList.contains("sv-speaker-input") && !menu) return openSpeakerMenu(target, false);
        if (index === null) return;

        if (e.altKey) { e.preventDefault(); return goToCode(index); }
        if (target.classList.contains("sv-tag-x")) {
            e.stopPropagation();
            return removeTag(index, parseInt(target.closest(".sv-tag").dataset.tag, 10));
        }
        if (target.classList.contains("sv-add-tag")) return openTagEditor(index, -1);
        const tag = target.closest(".sv-tag");
        if (tag) {
            if (tag.classList.contains("locked")) toast(tag.title + ".");
            else openTagEditor(index, parseInt(tag.dataset.tag, 10));
            return;
        }
        if (target.closest(".sv-jump") || target.closest(".sv-jump-row")) return goToCode(index);
    });

    EditorView.onDocChange(() => {
        if (applyingOwnEdit) return;
        // Someone else changed the text (undo, reload, code view): any
        // remembered columns are stale now.
        activeSpan = null;
        lastEditKey = null;
        if (!visible) return;
        pendingEmptyRow = null;
        scheduleRender();
    });

    EditorView.onFileShown(() => {
        lastFocusedIndex = null;
        lastEditKey = null;
        pendingEmptyRow = null;
        if (!visible) return;
        reparse();
        renderAll();
        root.scrollTop = 0;
    });

    EditorView.onGoto((sourceRow) => reveal(sourceRow));
}

// ---------------------------------------------------------------------------
// Visibility

function setVisible(show) {
    show = !!show;
    if (show === visible || !root) return;
    visible = show;
    const editorEl = document.getElementById("editor");

    if (show) {
        const cursorRow = EditorView.getCursorRow();
        editorEl.classList.add("hidden");
        root.classList.remove("hidden");
        lastEditKey = null;
        pendingEmptyRow = null;
        reparse();
        renderAll();
        reveal(cursorRow);
    } else {
        clearTimeout(renderTimer);
        root.classList.add("hidden");
        editorEl.classList.remove("hidden");
        EditorView.resize();
        if (lastFocusedIndex !== null) EditorView.gotoRow(lastFocusedIndex);
        EditorView.focus();
    }
    events.visibilityChanged(visible);
}

function init() {
    root = document.getElementById("script-view");
    if (!root) return;
    rowsEl = root.querySelector(".sv-rows");
    menuEl = root.querySelector(".sv-speaker-menu");
    menuEl.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus in the input
    menuEl.addEventListener("click", (e) => {
        const item = e.target.closest(".sv-menu-item");
        if (item && menu) pickSpeaker(menu.input, item.dataset.value);
    });
    toastEl = root.querySelector(".sv-toast");
    wire();
}

document.readyState === "loading"
    ? document.addEventListener("DOMContentLoaded", init)
    : init();

exports.ScriptView = {
    setEvents: (e) => { events = Object.assign(events, e); },
    toggle: () => setVisible(!visible),
    setVisible,
    isVisible: () => visible,
    setFontSize: (px) => { if (root) root.style.fontSize = px; }
};
