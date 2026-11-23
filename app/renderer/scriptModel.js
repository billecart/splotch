// Script view model: turns ink source into screenplay-style rows and turns
// form edits back into minimal source edits.
//
// Pure module (no DOM, no Ace) so it can be unit tested with node:test.
//
// Guardrails (see inky-fork.md):
//  - Edits only ever touch the span the writer edited. Every other byte of the
//    line (markers, indentation, other tags, diverts, comments) is preserved.
//  - `# id:` tags are protected: no edit may add, change or remove one.
//
// Edits are returned as { start: {row, column}, end: {row, column}, text }
// which maps 1:1 onto an Ace Range + session.replace().

// ---------------------------------------------------------------------------
// Tags

// Same categories (and the same lower-case key convention) as the tag rules
// in ace-ink-mode/ace-ink.js, so chips match the code view's colours.
const TAG_KINDS = [
    { kind: "speaker",         regex: /^speaker\s*:/ },
    { kind: "protectedId",     regex: /^id\s*:/ },
    { kind: "textEffect",      regex: /^(?:bold|dim|break)\b/ },
    { kind: "textEffect",      regex: /^delay\s*:/ },
    { kind: "narrativeEffect", regex: /^(?:unstable|ghost|redact)\b/ },
    { kind: "custom",          regex: /^[A-Za-z_][\w-]*\s*:/ }
];

function tagKind(body) {
    for (const rule of TAG_KINDS) {
        if (rule.regex.test(body)) return rule.kind;
    }
    return "tag";
}

function isIdBody(body) {
    return /^\s*id\s*:/i.test(body);
}

// All `# id:` values on a line, anywhere (including inside {...}), sorted.
// Used to prove an edit leaves protected ids untouched.
function idsIn(text) {
    const ids = [];
    const re = /#\s*id\s*:\s*([^\s#\[\]{}|]+)/gi;
    let m;
    while ((m = re.exec(text)) !== null) ids.push(m[1]);
    return ids.sort();
}

function sameIds(a, b) {
    const x = idsIn(a), y = idsIn(b);
    return x.length === y.length && x.every((v, i) => v === y[i]);
}

function collectSpeakers(text) {
    const speakers = new Set();
    const re = /#\s*speaker\s*:\s*([\w-]+)/g;
    let m;
    while ((m = re.exec(text)) !== null) speakers.add(m[1]);
    return speakers;
}

// ---------------------------------------------------------------------------
// Line scanning

// Splits the content part of a line (from `start`) into text / tag / comment
// segments. Tags are only recognised at the top level: a tag inside {...}
// stays part of the text, exactly as ink itself scopes it.
function scanSegments(line, start) {
    const segments = [];
    let braceDepth = 0;
    let bracketDepth = 0;
    let textStart = start;
    let i = start;

    const pushText = (end) => {
        if (end > textStart) segments.push({ type: "text", start: textStart, end });
    };

    while (i < line.length) {
        const ch = line[i];

        if (ch === "\\") { i += 2; continue; }

        if (ch === "/" && (line[i + 1] === "/" || line[i + 1] === "*") && braceDepth === 0) {
            pushText(i);
            segments.push({ type: "comment", start: i, end: line.length });
            return segments;
        }

        if (ch === "{") braceDepth++;
        else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
        else if (ch === "[") bracketDepth++;
        else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === "#" && braceDepth === 0) {
            pushText(i);
            // Tag runs to the next tag boundary, mirroring the Ace tag rule.
            let j = i + 1;
            while (j < line.length && !"[]{}#".includes(line[j]) &&
                   !(line[j] === "/" && line[j + 1] === "/")) j++;
            let end = j;
            while (end > i + 1 && /\s/.test(line[end - 1])) end--;
            segments.push({ type: "tag", start: i, end });
            i = j;
            textStart = j;
            continue;
        }
        i++;
    }
    pushText(line.length);
    return segments;
}

function makeTag(line, seg) {
    const raw = line.slice(seg.start, seg.end);
    const afterHash = raw.slice(1);
    const lead = afterHash.match(/^\s*/)[0];
    const body = afterHash.slice(lead.length);
    const colon = body.indexOf(":");
    const key = (colon >= 0 ? body.slice(0, colon) : body).trim();
    let valueStart = null;
    if (colon >= 0) {
        valueStart = seg.start + 1 + lead.length + colon + 1;
        while (valueStart < seg.end && /\s/.test(line[valueStart])) valueStart++;
    }
    const kind = tagKind(body);
    return {
        start: seg.start,
        end: seg.end,
        body,
        key,
        value: colon >= 0 ? body.slice(colon + 1).trim() : "",
        valueStart,
        hashSpace: lead.length > 0,
        kind,
        locked: kind === "protectedId"
    };
}

// A trailing top-level divert at the end of the text (e.g. `[Ask] -> ask`).
function splitTrailingDivert(line, start, end) {
    let braceDepth = 0, bracketDepth = 0;
    for (let i = start; i < end - 1; i++) {
        const ch = line[i];
        if (ch === "\\") { i++; continue; }
        if (ch === "{") braceDepth++;
        else if (ch === "}") braceDepth--;
        else if (ch === "[") bracketDepth++;
        else if (ch === "]") bracketDepth--;
        else if (braceDepth === 0 && bracketDepth === 0 &&
                 ((ch === "-" && line[i + 1] === ">") || (ch === "<" && line[i + 1] === "-"))) {
            const rest = line.slice(i, end);
            if (/^(?:\s*(?:->->|->|<-)\s*[\w.]*\s*(?:\([^)]*\))?)+\s*$/.test(rest)) {
                return i;
            }
            return -1;
        }
    }
    return -1;
}

function trimRange(line, start, end) {
    while (start < end && /\s/.test(line[start])) start++;
    while (end > start && /\s/.test(line[end - 1])) end--;
    return { start, end };
}

// Fill in prefix/text/tags/speaker/divert/comment for a content-bearing row.
function fillContent(row, line, contentStart) {
    const segments = scanSegments(line, contentStart);
    const comment = segments.find(s => s.type === "comment") || null;
    const body = segments.filter(s => s.type !== "comment");

    const isText = s => s.type === "text" && line.slice(s.start, s.end).trim() !== "";
    const firstText = body.findIndex(isText);
    let lastText = -1;
    for (let k = body.length - 1; k >= 0; k--) if (isText(body[k])) { lastText = k; break; }

    const tags = [];
    let complex = false;
    body.forEach((s, k) => {
        if (s.type !== "tag") return;
        if (firstText >= 0 && k > firstText && k < lastText) complex = true;
        tags.push(makeTag(line, s));
    });

    let contentEnd = comment ? comment.start : line.length;
    while (contentEnd > contentStart && /\s/.test(line[contentEnd - 1])) contentEnd--;

    row.contentStart = contentStart;
    row.contentEnd = contentEnd;
    row.comment = comment ? { start: comment.start, end: comment.end, value: line.slice(comment.start) } : null;
    row.complex = complex;
    row.divert = null;

    if (complex) {
        // Tags sit between bits of text: edit the whole content raw. The tag
        // list is still shown, read-only, and ids are guarded on every edit.
        row.text = { start: contentStart, end: contentEnd };
        row.tags = tags.map(t => Object.assign(t, { locked: true }));
    } else if (firstText < 0) {
        row.text = { start: contentStart, end: contentStart };
        row.tags = tags;
    } else {
        let r = trimRange(line, body[firstText].start, body[lastText].end);
        const divertAt = splitTrailingDivert(line, r.start, r.end);
        if (divertAt >= 0) {
            const d = trimRange(line, divertAt, r.end);
            row.divert = { start: d.start, end: d.end, value: line.slice(d.start, d.end) };
            r = trimRange(line, r.start, divertAt);
        }
        row.text = r;
        row.tags = tags;
    }
    row.text.value = line.slice(row.text.start, row.text.end);

    const speakerTag = complex ? null : row.tags.find(t => t.kind === "speaker") || null;
    row.speaker = speakerTag ? speakerTag.value : null;
    row.speakerTag = speakerTag;
    return row;
}

const SEQUENCE_HEADER = /^\s*\{\s*(?:stopping|cycle|once|shuffle(?:\s+(?:once|stopping))?)\s*:/;

function braceBalance(line) {
    let depth = 0;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === "\\") { i++; continue; }
        if (ch === "/" && line[i + 1] === "/") break;
        if (ch === "{") depth++;
        else if (ch === "}") depth--;
    }
    return depth;
}

// ---------------------------------------------------------------------------
// Parse

function parse(source) {
    const lines = source.split(/\r?\n/);
    const rows = [];
    let inBlockComment = false;
    // Stack of open multi-line `{` blocks: "sequence" or "conditional".
    const blocks = [];

    lines.forEach((line, index) => {
        const base = {
            index,
            raw: line,
            indent: line.match(/^\s*/)[0],
            hasId: idsIn(line).length > 0
        };
        const logic = (kind) => rows.push(Object.assign(base, { type: "logic", kind }));

        if (inBlockComment) {
            if (line.includes("*/")) inBlockComment = false;
            return logic("comment");
        }
        if (/^\s*\/\*/.test(line)) {
            if (!line.includes("*/")) inBlockComment = true;
            return logic("comment");
        }
        // Blank lines carry content fields too, so the view can turn a line it
        // just created into an editable row.
        if (line.trim() === "") return rows.push(fillContent(Object.assign(base, {
            type: "blank", depth: 0, prefix: { start: 0, end: base.indent.length, label: null }
        }), line, base.indent.length));

        let m;
        if ((m = line.match(/^\s*={2,}\s*(function\s+)?(\w+)/))) {
            blocks.length = 0;
            return rows.push(Object.assign(base, { type: "knot", name: m[2], isFunction: !!m[1] }));
        }
        if ((m = line.match(/^\s*=(?!=)\s*(\w+)/))) {
            blocks.length = 0;
            return rows.push(Object.assign(base, { type: "stitch", name: m[1] }));
        }
        if (/^\s*(?:\/\/\s*)?TODO\b/.test(line)) return logic("todo");
        if (/^\s*\/\//.test(line)) return logic("comment");
        if (/^\s*~/.test(line)) return logic("code");
        if (/^\s*(?:VAR|CONST|LIST|INCLUDE|EXTERNAL)\b/.test(line)) return logic("declaration");

        // Multi-line logic blocks. Their branches hold full dialogue lines
        // (one complete line per variant, for localisation), so lines inside
        // are parsed normally; only the scaffolding becomes logic chips.
        const balance = braceBalance(line);
        if (/^\s*\{/.test(line) && balance > 0) {
            blocks.push(SEQUENCE_HEADER.test(line) ? "sequence" : "conditional");
            return logic("block");
        }
        if (blocks.length && /^\s*\}/.test(line)) {
            blocks.pop();
            return logic("block");
        }
        if (blocks.length && /^\s*else\s*:/.test(line)) return logic("block");

        if (blocks.length && (m = line.match(/^(\s*)(-)(?!>)(\s*)/))) {
            const type = blocks[blocks.length - 1];
            let contentStart = m[0].length;
            let label = "–";
            if (type === "conditional") {
                const cond = line.slice(contentStart).match(/^([^:{}]*:)\s*/);
                if (cond) {
                    label = "– " + cond[1].trim();
                    contentStart += cond[0].length;
                }
            }
            if (line.slice(contentStart).trim() === "") return logic("block");
            return rows.push(fillContent(Object.assign(base, {
                type: "line", depth: blocks.length,
                prefix: { start: 0, end: contentStart, label }
            }), line, contentStart));
        }

        if ((m = line.match(/^(\s*)((?:[*+]\s?)+)(\s*)(?:(\(\s*\w+\s*\))\s*)?/))) {
            const bullets = m[2].replace(/\s/g, "");
            const label = bullets + (m[4] ? " " + m[4].replace(/\s/g, "") : "");
            return rows.push(fillContent(Object.assign(base, {
                type: "choice", depth: bullets.length, sticky: bullets[0] === "+",
                prefix: { start: 0, end: m[0].length, label }
            }), line, m[0].length));
        }

        if ((m = line.match(/^(\s*)((?:-(?!>)\s*)+)(?:(\(\s*\w+\s*\))\s*)?/))) {
            const dashes = m[2].replace(/\s/g, "");
            const label = dashes + (m[3] ? " " + m[3].replace(/\s/g, "") : "");
            const rest = line.slice(m[0].length);
            if (rest.trim() === "" ) {
                return rows.push(Object.assign(base, { type: "gather", depth: dashes.length, label }));
            }
            return rows.push(fillContent(Object.assign(base, {
                type: "line", depth: dashes.length,
                prefix: { start: 0, end: m[0].length, label }
            }), line, m[0].length));
        }

        const row = fillContent(Object.assign(base, {
            type: "line", depth: 0,
            prefix: { start: 0, end: base.indent.length, label: null }
        }), line, base.indent.length);

        // A line that's only a divert (and maybe a comment) is flow, not dialogue.
        if (row.text.value === "" && row.divert && row.tags.length === 0) {
            row.type = "logic";
            row.kind = "divert";
        }
        rows.push(row);
    });

    return rows;
}

// ---------------------------------------------------------------------------
// Edits

class RefusedEdit extends Error {}

function pos(row, column) { return { row, column }; }

function edit(row, startCol, endCol, text) {
    return { start: pos(row.index, startCol), end: pos(row.index, endCol), text };
}

function guardIds(row, e) {
    const line = row.raw;
    const after = line.slice(0, e.start.column) + e.text + line.slice(e.end.column);
    if (!sameIds(line, after)) throw new RefusedEdit("Voice-line ids (# id:) can't be changed in Script view.");
    return e;
}

function editText(row, newText) {
    if (/[\r\n]/.test(newText)) throw new RefusedEdit("Text must be a single line.");
    const line = row.raw;
    const { start, end } = row.text;

    if (start === end) {
        if (newText === "") return null;
        // Line has tags/divert but no text yet: put the text first.
        const followed = row.contentEnd > start;
        return guardIds(row, edit(row, start, start, followed ? newText + " " : newText));
    }

    let to = end;
    if (newText === "" && line[to] === " ") to++; // don't leave a double space
    return guardIds(row, edit(row, start, to, newText));
}

// Replace an exact column span on the row's line. The view uses this while a
// field has focus, so spaces typed at the end of a word aren't lost to the
// parser's trimming. Returns the edit plus the span's new end column.
function replaceSpan(row, start, end, newText) {
    if (/[\r\n]/.test(newText)) throw new RefusedEdit("Text must be a single line.");
    const pad = start === end && newText !== "" && row.contentEnd > start &&
                !/\s/.test(row.raw[start] || "");
    const e = guardIds(row, edit(row, start, end, pad ? newText + " " : newText));
    return { edit: e, end: start + newText.length };
}

function tagText(row, body, hashSpace) {
    return "#" + (hashSpace ? " " : "") + body;
}

function insertTag(row, body) {
    body = body.trim();
    if (!body) return null;
    if (isIdBody(body)) throw new RefusedEdit("Voice-line ids (# id:) are added in the code view.");
    if (/[#\[\]{}\r\n]/.test(body)) throw new RefusedEdit("Tags can't contain # [ ] { }.");
    const at = row.contentEnd;
    const needsSpace = at > row.prefix.end && !/\s/.test(row.raw[at - 1] || "");
    const style = row.tags.length ? row.tags[row.tags.length - 1].hashSpace : true;
    return guardIds(row, edit(row, at, at, (needsSpace ? " " : "") + tagText(row, body, style)));
}

function editTag(row, tagIndex, body) {
    const tag = row.tags[tagIndex];
    if (!tag) return null;
    body = body.trim();
    if (tag.locked || isIdBody(body)) throw new RefusedEdit("Voice-line ids (# id:) can't be changed in Script view.");
    if (!body) return removeTag(row, tagIndex);
    if (/[#\[\]{}\r\n]/.test(body)) throw new RefusedEdit("Tags can't contain # [ ] { }.");
    return guardIds(row, edit(row, tag.start, tag.end, tagText(row, body, tag.hashSpace)));
}

function removeTag(row, tagIndex) {
    const tag = row.tags[tagIndex];
    if (!tag) return null;
    if (tag.locked) throw new RefusedEdit("Voice-line ids (# id:) can't be removed in Script view.");
    let from = tag.start;
    while (from > row.prefix.end && /[ \t]/.test(row.raw[from - 1])) from--;
    return guardIds(row, edit(row, from, tag.end, ""));
}

function isValidSpeaker(name) {
    return /^[\w-]+$/.test(name);
}

function setSpeaker(row, name) {
    name = (name || "").trim();
    if (name && !isValidSpeaker(name)) throw new RefusedEdit("Speaker names are letters, numbers, _ or -.");
    if (row.complex) throw new RefusedEdit("This line mixes tags and text; edit its speaker in the code view.");
    const tag = row.speakerTag;
    if (!tag) return name ? insertTag(row, "speaker:" + name) : null;
    if (!name) return removeTag(row, row.tags.indexOf(tag));
    if (name === tag.value) return null;
    if (tag.valueStart === null) return editTag(row, row.tags.indexOf(tag), "speaker:" + name);
    return guardIds(row, edit(row, tag.valueStart, tag.end, name));
}

// New line after `row`, same indentation, optional speaker. Never adds an id.
function insertLineAfter(row, text, speaker) {
    text = (text || "").replace(/[\r\n]+/g, " ");
    speaker = (speaker || "").trim();
    if (speaker && !isValidSpeaker(speaker)) throw new RefusedEdit("Speaker names are letters, numbers, _ or -.");
    if (isIdBody(text) || idsIn(text).length) throw new RefusedEdit("Voice-line ids (# id:) are added in the code view.");
    let line = row.indent + text;
    if (speaker) line += (text ? " " : "") + "# speaker:" + speaker;
    const end = row.raw.length;
    return { start: pos(row.index, end), end: pos(row.index, end), text: "\n" + line };
}

// Removes a whole line. Only for empty dialogue lines without ids.
function deleteLine(row, rows) {
    if (row.hasId) throw new RefusedEdit("Lines with a voice-line id can't be deleted in Script view.");
    if ((row.type !== "line" && row.type !== "blank") || row.text.value !== "") throw new RefusedEdit("Only empty lines can be deleted here.");
    if (row.index > 0) {
        const prev = rows.find(r => r.index === row.index - 1);
        const prevLen = prev ? prev.raw.length : 0;
        return { start: pos(row.index - 1, prevLen), end: pos(row.index, row.raw.length), text: "" };
    }
    return { start: pos(0, 0), end: pos(1, 0), text: "" };
}

// Splits pasted text into lines. `LEDA: Hello` sets the speaker when the
// name is ALL CAPS or already a known speaker; other lines inherit.
function parsePaste(text, knownSpeakers, fallbackSpeaker) {
    const known = new Set([...(knownSpeakers || [])].map(s => s.toLowerCase()));
    let speaker = fallbackSpeaker || "";
    const out = [];
    text.split(/\r?\n/).forEach(rawLine => {
        const line = rawLine.trim();
        if (!line) return;
        const m = line.match(/^([A-Za-z][A-Za-z0-9_ -]{0,30}?)\s*:\s+(.+)$/);
        if (m) {
            const name = m[1].trim();
            const id = name.toLowerCase().replace(/[\s-]+/g, "_");
            const isCaps = name === name.toUpperCase() && /[A-Z]/.test(name);
            if (isCaps || known.has(id)) {
                speaker = id;
                out.push({ speaker, text: m[2].trim() });
                return;
            }
        }
        out.push({ speaker, text: line });
    });
    return out;
}

module.exports = {
    parse,
    collectSpeakers,
    idsIn,
    tagKind,
    editText,
    replaceSpan,
    setSpeaker,
    insertTag,
    editTag,
    removeTag,
    insertLineAfter,
    deleteLine,
    parsePaste,
    isValidSpeaker,
    RefusedEdit
};
