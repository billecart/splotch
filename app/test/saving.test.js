const { describe, it } = require("node:test");
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const harness = require("./helpers/projectHarness.js");
const { writeTextSafely } = require("../renderer/diskFile.js");
const { openProject, answer, questions, alerts, sent } = harness;

const MAIN = "INCLUDE a.ink\nINCLUDE b.ink\nПривет, мир… <br>\n-> END\n";
const A = "=== a ===\nOriginal a\n-> END\n";
const B = "=== b ===\nOriginal b\n-> END\n";
const OUTSIDE = "=== a ===\nFrom a co-writer\n-> END\n";
const open = () => openProject({ "main.ink": MAIN, "a.ink": A, "b.ink": B });

describe("saving", function() {

    it("writes only the files that changed", async function() {
        const p = await open();
        const before = ["main.ink", "b.ink"].map(n => fs.statSync(p.inDir(n), { bigint: true }));
        p.type("a.ink", "// Ещё\n");

        assert.equal(await p.save(), true);

        assert.equal(p.disk("a.ink"), "// Ещё\n" + A);
        ["main.ink", "b.ink"].forEach((name, i) => {
            const after = fs.statSync(p.inDir(name), { bigint: true });
            assert.equal(after.mtimeNs, before[i].mtimeNs, name);
            assert.equal(after.ino, before[i].ino, name);
        });
        assert.equal(p.project.hasUnsavedChanges, false);
    });

    it("keeps Windows line endings", async function() {
        const p = await openProject({ "main.ink": "One\r\nTwo\r\n" });
        p.type("main.ink", "Zero ");
        await p.save();
        assert.equal(p.disk("main.ink"), "Zero One\r\nTwo\r\n");
    });

    it("keeps typing that happens during the save marked as unsaved", async function() {
        const p = await open();
        p.type("a.ink", "first ");
        const rename = fs.promises.rename;
        fs.promises.rename = async (...args) => {
            p.type("a.ink", "second ");
            return rename(...args);
        };
        try { await p.save(); } finally { fs.promises.rename = rename; }

        assert.equal(p.disk("a.ink"), "first " + A);
        assert.equal(p.text("a.ink"), "second first " + A);
        assert.equal(p.project.hasUnsavedChanges, true);
    });

    it("asks where to save a new project, and stops if cancelled", async function() {
        const p = await open();
        harness.reset();
        const project = new harness.InkProject();
        const save = () => new Promise(resolve => project.save(resolve));

        assert.equal(await save(), false);
        assert.equal(sent.some(m => m.channel === "main-file-saved"), false);

        harness.setSavePath(path.join(p.dir, "new.ink"));
        assert.equal(await save(), true);
        assert.match(p.disk("new.ink"), /^Once upon a time/);
        assert.equal(sent.some(m => m.channel === "main-file-saved"), true);
    });

    it("does not ask again about a file the save dialog agreed to replace", async function() {
        const p = await open();
        harness.reset();
        const project = new harness.InkProject();
        harness.setSavePath(p.inDir("a.ink"));
        assert.equal(await new Promise(resolve => project.save(resolve)), true);
        assert.equal(questions.length, 0);
    });
});

describe("a save that fails", function() {

    it("leaves the original whole, keeps the edits and says so", async function() {
        const p = await open();
        p.type("a.ink", "edit ");
        p.type("b.ink", "edit ");
        const rename = fs.promises.rename;
        fs.promises.rename = async (from, to) => {
            if (path.basename(to) === "a.ink") throw new Error("disk trouble");
            return rename(from, to);
        };
        const log = console.error;
        console.error = () => {};
        let result;
        try { result = await p.save(); } finally {
            fs.promises.rename = rename;
            console.error = log;
        }

        assert.equal(result, false);
        assert.equal(p.disk("a.ink"), A);
        assert.equal(p.text("a.ink"), "edit " + A);
        assert.equal(p.file("a.ink").hasUnsavedChanges, true);
        assert.equal(p.disk("b.ink"), "edit " + B);
        assert.equal(alerts.length, 1);
        assert.deepEqual(fs.readdirSync(p.dir).sort(), ["a.ink", "b.ink", "main.ink"]);
        assert.equal(await p.save(), true);
    });

    it("does not get around a read-only file", async function() {
        const p = await open();
        fs.chmodSync(p.inDir("a.ink"), 0o444);
        await assert.rejects(writeTextSafely(p.inDir("a.ink"), "new"), { code: "EACCES" });
        assert.equal(p.disk("a.ink"), A);
    });

    it("keeps permissions, and follows links", async function() {
        const p = await open();
        fs.chmodSync(p.inDir("a.ink"), 0o640);
        fs.symlinkSync(p.inDir("a.ink"), p.inDir("link.ink"));
        await writeTextSafely(p.inDir("link.ink"), "short");
        assert.equal(p.disk("a.ink"), "short");
        assert.equal(fs.statSync(p.inDir("a.ink")).mode & 0o777, 0o640);
        assert.ok(fs.lstatSync(p.inDir("link.ink")).isSymbolicLink());
    });
});

describe("a file changed outside splotch", function() {

    it("is picked up without asking if there are no unsaved changes", async function() {
        const p = await open();
        p.writeOutside("a.ink", OUTSIDE);
        await p.notice("change", "a.ink");
        assert.equal(p.text("a.ink"), OUTSIDE);
        assert.equal(p.project.hasUnsavedChanges, false);
        assert.equal(questions.length, 0);
    });

    it("is never overwritten without asking, even if nobody noticed the change", async function() {
        const p = await open();
        p.type("a.ink", "mine ");
        p.writeOutside("a.ink", OUTSIDE);
        answer("cancel");

        assert.equal(await p.save(), false);

        assert.deepEqual(questions, ["a.ink"]);
        assert.equal(p.disk("a.ink"), OUTSIDE);
        assert.equal(p.text("a.ink"), "mine " + A);
        assert.equal(p.project.hasUnsavedChanges, true);
    });

    it("does not interrupt before saving", async function() {
        const p = await open();
        p.type("a.ink", "mine ");
        p.writeOutside("a.ink", OUTSIDE);
        await p.notice("change", "a.ink");
        assert.equal(questions.length, 0);
        assert.equal(p.text("a.ink"), "mine " + A);
        assert.equal(p.project.hasUnsavedChanges, true);

        answer("cancel");
        assert.equal(await p.save(), false);
        assert.equal(questions.length, 1);
    });

    it("mine: replaces the other version", async function() {
        const p = await open();
        p.type("a.ink", "mine ");
        p.writeOutside("a.ink", OUTSIDE);
        answer("mine");
        assert.equal(await p.save(), true);
        assert.equal(p.disk("a.ink"), "mine " + A);
        assert.equal(p.project.hasUnsavedChanges, false);
    });

    it("the other one: loads it, and undo brings mine back", async function() {
        const p = await open();
        p.type("a.ink", "mine ");
        await new Promise(resolve => setTimeout(resolve, 20)); // ends the undo step
        p.writeOutside("a.ink", OUTSIDE);
        answer("disk");
        assert.equal(await p.save(), true);
        assert.equal(p.disk("a.ink"), OUTSIDE);
        assert.equal(p.text("a.ink"), OUTSIDE);
        assert.equal(p.project.hasUnsavedChanges, false);

        await new Promise(resolve => setTimeout(resolve, 20));
        p.file("a.ink").getAceSession().getUndoManager().undo(true);
        assert.equal(p.text("a.ink"), "mine " + A);
        assert.equal(p.project.hasUnsavedChanges, true);
        assert.equal(await p.save(), true);
        assert.equal(p.disk("a.ink"), "mine " + A);
    });

    it("cancel: asks again at the next save", async function() {
        const p = await open();
        p.type("a.ink", "mine ");
        p.writeOutside("a.ink", OUTSIDE);
        answer("cancel", "mine");
        assert.equal(await p.save(), false);
        assert.equal(p.disk("a.ink"), OUTSIDE);
        assert.equal(await p.save(), true);
        assert.equal(p.disk("a.ink"), "mine " + A);
    });

    it("asks again if it changes while the question is open", async function() {
        const p = await open();
        p.type("a.ink", "mine ");
        p.writeOutside("a.ink", OUTSIDE);
        answer(() => { p.writeOutside("a.ink", "newer"); return "mine"; }, "cancel");
        assert.equal(await p.save(), false);
        assert.equal(p.disk("a.ink"), "newer");
    });

    it("still saves the other files", async function() {
        const p = await open();
        p.type("a.ink", "mine ");
        p.type("b.ink", "mine ");
        p.writeOutside("a.ink", OUTSIDE);
        answer("cancel");
        assert.equal(await p.save(), false);
        assert.equal(p.disk("b.ink"), "mine " + B);
    });

    it("does not ask when both versions are the same", async function() {
        const p = await open();
        p.type("a.ink", "same ");
        p.writeOutside("a.ink", "same " + A);
        await p.notice("change", "a.ink");
        assert.equal(questions.length, 0);
        assert.equal(p.project.hasUnsavedChanges, false);
    });

    it("does not reload after splotch's own save", async function() {
        const p = await open();
        p.type("a.ink", "mine ");
        await p.save();
        const undo = p.file("a.ink").getAceSession().getUndoManager();
        await p.notice("change", "a.ink");
        assert.equal(p.file("a.ink").getAceSession().getUndoManager(), undo);
    });
});

describe("a file removed outside splotch", function() {

    it("leaves the project if there are no unsaved changes", async function() {
        const p = await open();
        fs.unlinkSync(p.inDir("a.ink"));
        await p.notice("unlink", "a.ink");
        assert.equal(p.file("a.ink"), undefined);
    });

    it("is not deleted if it was only being replaced", async function() {
        const p = await open();
        p.writeOutside("a.ink", OUTSIDE);
        await p.notice("unlink", "a.ink");
        await p.notice("add", "a.ink");
        assert.equal(p.disk("a.ink"), OUTSIDE);
        assert.equal(p.text("a.ink"), OUTSIDE);
    });

    it("keeps unsaved changes, and can save them again", async function() {
        const p = await open();
        p.type("a.ink", "mine ");
        fs.unlinkSync(p.inDir("a.ink"));
        await p.notice("unlink", "a.ink");
        assert.equal(await p.save(), true);
        assert.equal(p.disk("a.ink"), "mine " + A);
    });

    it("marks the main file as unsaved, since splotch has the only copy", async function() {
        const p = await open();
        fs.unlinkSync(p.inDir("main.ink"));
        await p.notice("unlink", "main.ink");
        assert.equal(p.project.hasUnsavedChanges, true);
        assert.equal(await p.save(), true);
        assert.equal(p.disk("main.ink"), MAIN);
    });
});

describe("closing", function() {
    const closed = () => sent.some(m => m.channel === "project-final-close");
    const cancelled = () => sent.some(m => m.channel === "project-cancelled-close");

    it("saves first, then closes", async function() {
        const p = await open();
        p.type("a.ink", "mine ");
        answer(0);
        p.project.tryClose();
        await harness.waitFor(closed, "the window to close");
        assert.equal(p.disk("a.ink"), "mine " + A);
    });

    it("stays open if a version still has to be chosen", async function() {
        const p = await open();
        p.type("a.ink", "mine ");
        p.writeOutside("a.ink", OUTSIDE);
        answer(0, "cancel");
        p.project.tryClose();
        await harness.waitFor(cancelled, "closing to be cancelled");
        assert.equal(closed(), false);
        assert.equal(p.disk("a.ink"), OUTSIDE);
    });

    it("leaves the disk alone when not saving", async function() {
        const p = await open();
        p.type("a.ink", "mine ");
        answer(1);
        p.project.tryClose();
        await harness.waitFor(closed, "the window to close");
        assert.equal(p.disk("a.ink"), A);
    });
});
