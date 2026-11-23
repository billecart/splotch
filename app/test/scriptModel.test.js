const { describe, it } = require("node:test");
const assert = require("assert");
const M = require("../renderer/scriptModel.js");

// Apply a model edit to source text (single-line edits and line inserts).
function apply(source, e) {
    if (!e) return source;
    const lines = source.split("\n");
    const offset = (p) => {
        let o = 0;
        for (let r = 0; r < p.row; r++) o += lines[r].length + 1;
        return o + p.column;
    };
    return source.slice(0, offset(e.start)) + e.text + source.slice(offset(e.end));
}

function rowAt(source, index) {
    return M.parse(source).find(r => r.index === index);
}

const SCRIPT = [
    "=== scn_first_contact ===",               // 0
    "// Leda tries the radio",                 // 1
    "Is anyone there? # speaker:leda # id:EP01_LEDA_001 # dim", // 2
    "~ tries += 1",                            // 3
    "* [Answer the call] -> answer",           // 4
    "  * * (quiet) [Stay silent]",             // 5
    "- (after)",                               // 6
    "{ met_leda:",                             // 7
    "  - else:",                               // 8
    "    Hello again. # speaker:leda",         // 9
    "}",                                       // 10
    "-> scn_second_contact",                   // 11
    "= relay",                                 // 12
    "{stopping:",                              // 13
    "  - Static. # speaker:tempest",           // 14
    "}",                                       // 15
    "* # ctrl [ENOUGH]",                       // 16
    "Hi {name}. # speaker:nic // greet",       // 17
    ""                                         // 18
].join("\n");

describe("script view: parsing", function() {
    const rows = M.parse(SCRIPT);
    const at = (i) => rows.find(r => r.index === i);

    it("classifies structure rows", function() {
        assert.strictEqual(at(0).type, "knot");
        assert.strictEqual(at(0).name, "scn_first_contact");
        assert.strictEqual(at(12).type, "stitch");
        assert.strictEqual(at(1).type, "logic");
        assert.strictEqual(at(1).kind, "comment");
        assert.strictEqual(at(3).kind, "code");
        assert.strictEqual(at(6).type, "gather");
        assert.strictEqual(at(11).kind, "divert");
        assert.strictEqual(at(18).type, "blank");
    });

    it("splits a dialogue line into speaker, text and tags", function() {
        const r = at(2);
        assert.strictEqual(r.type, "line");
        assert.strictEqual(r.speaker, "leda");
        assert.strictEqual(r.text.value, "Is anyone there?");
        assert.deepStrictEqual(r.tags.map(t => t.kind), ["speaker", "protectedId", "textEffect"]);
        assert.strictEqual(r.tags[1].locked, true);
        assert.strictEqual(r.hasId, true);
    });

    it("reads choices with depth, labels and trailing diverts", function() {
        assert.strictEqual(at(4).type, "choice");
        assert.strictEqual(at(4).text.value, "[Answer the call]");
        assert.strictEqual(at(4).divert.value, "-> answer");
        assert.strictEqual(at(5).depth, 2);
        assert.strictEqual(at(5).prefix.label, "** (quiet)");
        assert.strictEqual(at(5).text.value, "[Stay silent]");
        assert.strictEqual(at(16).text.value, "[ENOUGH]");
        assert.deepStrictEqual(at(16).tags.map(t => t.body), ["ctrl"]);
    });

    it("parses dialogue inside multi-line logic blocks", function() {
        assert.strictEqual(at(7).kind, "block");
        assert.strictEqual(at(8).kind, "block");
        assert.strictEqual(at(9).type, "line");
        assert.strictEqual(at(9).speaker, "leda");
        assert.strictEqual(at(10).kind, "block");
        assert.strictEqual(at(14).type, "line");
        assert.strictEqual(at(14).text.value, "Static.");
        assert.strictEqual(at(14).speaker, "tempest");
    });

    it("keeps inline logic in the text and comments out of it", function() {
        assert.strictEqual(at(17).text.value, "Hi {name}.");
        assert.strictEqual(at(17).comment.value, "// greet");
    });

    it("keeps tags inside braces as text", function() {
        const r = rowAt("{met: Hello # id:A|Hi # id:B}", 0);
        assert.strictEqual(r.tags.length, 0);
        assert.strictEqual(r.text.value, "{met: Hello # id:A|Hi # id:B}");
        assert.strictEqual(r.hasId, true);
    });

    it("collects speakers", function() {
        assert.deepStrictEqual([...M.collectSpeakers(SCRIPT)].sort(), ["leda", "nic", "tempest"]);
    });
});

describe("script view: edits", function() {
    it("edits text and leaves tags and ids byte-identical", function() {
        const out = apply(SCRIPT, M.editText(rowAt(SCRIPT, 2), "Hello? Anyone?"));
        assert.strictEqual(out.split("\n")[2], "Hello? Anyone? # speaker:leda # id:EP01_LEDA_001 # dim");
        assert.strictEqual(out.split("\n").filter((l, i) => i !== 2).join("\n"),
                           SCRIPT.split("\n").filter((l, i) => i !== 2).join("\n"));
    });

    it("edits choice text but keeps the divert", function() {
        const out = apply(SCRIPT, M.editText(rowAt(SCRIPT, 4), "[Pick up]"));
        assert.strictEqual(out.split("\n")[4], "* [Pick up] -> answer");
    });

    it("refuses text edits that change an id", function() {
        const src = "{met: Hello # id:A|Hi # id:B}";
        assert.throws(() => M.editText(rowAt(src, 0), "{met: Hello # id:Z|Hi # id:B}"), M.RefusedEdit);
        const ok = apply(src, M.editText(rowAt(src, 0), "{met: Hello there # id:A|Hi # id:B}"));
        assert.strictEqual(ok, "{met: Hello there # id:A|Hi # id:B}");
    });

    it("changes, adds and removes the speaker", function() {
        assert.strictEqual(apply(SCRIPT, M.setSpeaker(rowAt(SCRIPT, 2), "nic")).split("\n")[2],
                           "Is anyone there? # speaker:nic # id:EP01_LEDA_001 # dim");
        const plain = "Just text.";
        assert.strictEqual(apply(plain, M.setSpeaker(rowAt(plain, 0), "leda")), "Just text. # speaker:leda");
        assert.strictEqual(apply("Hi # speaker:leda", M.setSpeaker(rowAt("Hi # speaker:leda", 0), "")), "Hi");
        assert.throws(() => M.setSpeaker(rowAt(plain, 0), "two words"), M.RefusedEdit);
    });

    it("adds, edits and removes tags but never ids", function() {
        const r = rowAt(SCRIPT, 2);
        assert.strictEqual(apply(SCRIPT, M.insertTag(r, "pause:1")).split("\n")[2],
                           "Is anyone there? # speaker:leda # id:EP01_LEDA_001 # dim # pause:1");
        assert.strictEqual(apply(SCRIPT, M.editTag(r, 2, "bold")).split("\n")[2],
                           "Is anyone there? # speaker:leda # id:EP01_LEDA_001 # bold");
        assert.strictEqual(apply(SCRIPT, M.removeTag(r, 2)).split("\n")[2],
                           "Is anyone there? # speaker:leda # id:EP01_LEDA_001");
        assert.throws(() => M.editTag(r, 1, "id:EP01_LEDA_999"), M.RefusedEdit);
        assert.throws(() => M.removeTag(r, 1), M.RefusedEdit);
        assert.throws(() => M.insertTag(r, "id:NEW"), M.RefusedEdit);
        assert.throws(() => M.editTag(r, 2, "id:SNEAKY"), M.RefusedEdit);
    });

    it("inserts a new line after, inheriting indent and speaker, without an id", function() {
        const out = apply(SCRIPT, M.insertLineAfter(rowAt(SCRIPT, 9), "Nice to see you.", "leda"));
        const lines = out.split("\n");
        assert.strictEqual(lines[10], "    Nice to see you. # speaker:leda");
        assert.strictEqual(lines[11], "}");
        assert.throws(() => M.insertLineAfter(rowAt(SCRIPT, 9), "x # id:A", "leda"), M.RefusedEdit);
    });

    it("replaces an exact span, keeping typed trailing spaces", function() {
        const src = "Hi # speaker:leda";
        let row = rowAt(src, 0);
        let r = M.replaceSpan(row, row.text.start, row.text.end, "Hi ");
        let out = apply(src, r.edit);
        assert.strictEqual(out, "Hi  # speaker:leda");
        r = M.replaceSpan(rowAt(out, 0), 0, r.end, "Hi there");
        assert.strictEqual(apply(out, r.edit), "Hi there # speaker:leda");
        const empty = "# speaker:leda";
        r = M.replaceSpan(rowAt(empty, 0), 0, 0, "H");
        assert.strictEqual(apply(empty, r.edit), "H # speaker:leda");
        assert.strictEqual(r.end, 1);
    });

    it("types into an empty speaker-only line before its tags", function() {
        const src = "# speaker:leda";
        assert.strictEqual(apply(src, M.editText(rowAt(src, 0), "Hello")), "Hello # speaker:leda");
    });

    it("deletes only empty lines without ids", function() {
        const src = "One. # speaker:leda\n# speaker:leda\nTwo.";
        const rows = M.parse(src);
        assert.strictEqual(apply(src, M.deleteLine(rows[1], rows)), "One. # speaker:leda\nTwo.");
        assert.throws(() => M.deleteLine(rows[0], rows), M.RefusedEdit);
        const idSrc = "# speaker:leda # id:A";
        const idRows = M.parse(idSrc);
        assert.throws(() => M.deleteLine(idRows[0], idRows), M.RefusedEdit);
    });
});

describe("script view: paste", function() {
    it("reads NAME: prefixes and inherits the speaker", function() {
        const out = M.parsePaste("LEDA: Hello?\nAnyone there?\n\nNic: Here.\nNote: not a speaker", ["nic"], "tempest");
        assert.deepStrictEqual(out, [
            { speaker: "leda", text: "Hello?" },
            { speaker: "leda", text: "Anyone there?" },
            { speaker: "nic", text: "Here." },
            { speaker: "nic", text: "Note: not a speaker" }
        ]);
    });
});
