const fs = require("fs").promises;
const path = require("path");

var tempFileCounter = 0;

// Exact text of the file, or null if there's no such file. Any other problem throws.
async function readText(absPath) {
    try {
        return await fs.readFile(absPath, "utf8");
    } catch(err) {
        if( err.code == "ENOENT" ) return null;
        throw err;
    }
}

// Writes a complete temporary file beside the original, then swaps it in, so
// that a crash part way through leaves the original untouched.
async function writeTextSafely(absPath, text) {
    await fs.mkdir(path.dirname(absPath), { recursive: true });

    // Swap the file a link points to, rather than the link itself
    let target = absPath;
    let exists = true;
    try {
        target = await fs.realpath(absPath);
    } catch(err) {
        if( err.code != "ENOENT" ) throw err;
        exists = false;
    }

    // Swapping would otherwise get around a file being read-only
    if( exists ) await fs.access(target, fs.constants.W_OK);

    // Not named .ink, so that no project picks it up as a script
    const tempPath = path.join(
        path.dirname(target),
        `.${path.basename(target)}.${process.pid}-${tempFileCounter++}.splotch-tmp`
    );

    try {
        // Start from a copy to keep the permissions and Finder tags
        if( exists ) await fs.copyFile(target, tempPath, fs.constants.COPYFILE_EXCL);

        const handle = await fs.open(tempPath, exists ? "r+" : "wx");
        try {
            await handle.truncate(0);
            await handle.writeFile(text, "utf8");
            await handle.sync();
        } finally {
            await handle.close();
        }
        await fs.rename(tempPath, target);
    } catch(err) {
        await fs.rm(tempPath, { force: true }).catch(() => {});
        throw err;
    }
}

module.exports = { readText, writeTextSafely };
