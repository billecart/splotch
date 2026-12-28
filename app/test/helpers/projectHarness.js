// Runs the REAL InkProject / InkFile against real files in a temporary folder,
// with the real Ace document, session and undo classes. Only the visible parts
// of the window, Electron and the file watcher are faked.

const EventEmitter = require("events");
const fs = require("fs");
const Module = require("module");
const os = require("os");
const path = require("path");
const vm = require("vm");

// --- Ace ----------------------------------------------------------------

// ace.js ends by starting the visible editor, which needs a real browser. The
// parts we want are all defined before that.
const acePath = path.join(__dirname, "../../renderer/acesrc/ace.js");
const aceSource = fs.readFileSync(acePath, "utf8");
const startup = aceSource.lastIndexOf("(function() {");
global.window = global;
global.navigator = global.navigator || { platform: "MacIntel", userAgent: "" };
vm.runInThisContext(aceSource.slice(0, startup), { filename: acePath });
global.ace = { require: global.require };
global.ace.UndoManager = global.ace.require("ace/undomanager").UndoManager;
require("../../renderer/util.js");

// --- fakes --------------------------------------------------------------

const alerts = [];
global.alert = message => alerts.push(message);

const sent = [];
const questions = [];
let answers = [];
let savePath = null;

const ipcRenderer = new EventEmitter();
ipcRenderer.send = (channel, ...args) => sent.push({ channel, args });
ipcRenderer.sendSync = (channel, msgid) => msgid;
ipcRenderer.invoke = async (channel, ...args) => {
    if (channel === "showSaveDialog") return { filePath: savePath };
    if (channel === "ask-which-version") {
        questions.push(args[0]);
        const answer = answers.shift();
        if (!answer) throw new Error("Unexpected question about " + args[0]);
        return typeof answer === "function" ? answer() : answer;
    }
    if (channel === "try-close") return { response: answers.shift() };
    throw new Error("Unexpected invoke: " + channel);
};

const watchers = [];
const chokidar = { watch: () => {
    const watcher = new EventEmitter();
    watcher.close = () => {};
    watchers.push(watcher);
    return watcher;
}};

const nothing = () => new Proxy({}, { get: () => () => {} });
const fakes = {
    electron: { ipcRenderer },
    chokidar,
    "./playerView.js": { PlayerView: nothing() },
    "./editorView.js": { EditorView: nothing() },
    "./navView.js": { NavView: nothing() },
    "./liveCompiler.js": { LiveCompiler: nothing() }
};
const originalLoad = Module._load;
Module._load = function(request, ...rest) {
    return fakes[request] || originalLoad.call(this, request, ...rest);
};

const { InkProject } = require("../../renderer/inkProject.js");
InkProject.setEvents({ newProject() {}, didSave() {}, didSwitchToInkFile() {} });

// --- helpers ------------------------------------------------------------

async function waitFor(condition, what) {
    for (let i = 0; i < 60; i++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error("Timed out waiting for " + what);
}

function reset() {
    alerts.length = sent.length = questions.length = watchers.length = 0;
    answers = [];
    savePath = null;
}

// files: { "main.ink": "...", "other.ink": "..." }. The first is the main one.
async function openProject(files) {
    reset();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "splotch-project-"));
    const names = Object.keys(files);
    names.forEach(name => fs.writeFileSync(path.join(dir, name), files[name]));

    const project = new InkProject(path.join(dir, names[0]));
    await waitFor(() => names.every(name => {
        const file = project.inkFileWithRelativePath(name);
        return file && !file.isLoading;
    }), "the project to load");

    return helpersFor(project, dir);
}

function helpersFor(project, dir) {
    const file = name => project.inkFileWithRelativePath(name);
    const inDir = name => path.join(dir, name);
    return {
        project, dir, file, inDir,
        text: name => file(name).getValue(),
        type: (name, text) => {
            file(name).getAceSession().insert({ row: 0, column: 0 }, text);
        },
        disk: name => fs.readFileSync(inDir(name), "utf8"),
        writeOutside: (name, text) => fs.writeFileSync(inDir(name), text),
        // What the file watcher reports, and everything it sets off
        notice: async (event, name) => {
            const inkFile = file(name);
            watchers[watchers.length - 1].emit(event, inDir(name));
            await inkFile.diskOperation;
            await new Promise(resolve => setImmediate(resolve));
        },
        save: () => new Promise(resolve => project.save(resolve))
    };
}

module.exports = {
    InkProject, openProject, helpersFor, reset, waitFor,
    alerts, sent, questions,
    answer: (...next) => { answers = next; },
    setSavePath: p => { savePath = p; }
};
