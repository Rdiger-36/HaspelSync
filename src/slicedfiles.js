import { slicedFilesPath } from "./config.js";
import { readJsonFile, writeJsonFile } from "./jsonfile.js";

/**
 * What this service knows about the 3MF files on each printer's storage.
 *
 * Looking for the sliced file of a print whose name does not lead to it means
 * listing the printer's storage and checking the files on it, see
 * `findSlicedFileByTime()` in gcode.js. A file on the stick does not change
 * between two prints, and checking it again costs the same every time: on a
 * P2S with 29 files that was two and a half minutes and 22 whole downloads
 * (2026-12-03), and on a P1 reading an SD card more. So every file the service
 * reads is noted here with what it found:
 *
 * - `facts`, what decides whether a file is the print's: its plates, its layer
 *   count, its titles and MakerWorld ids, see `readSlicedFileFacts()`
 * - `md5` of the whole file, once it was downloaded whole
 * - `sliceInfo` per plate, what `fetchSliceInfo()` parsed out of it, so a file
 *   found again needs no download at all. A reprint from the printer's screen
 *   is almost always a file that was printed before.
 *
 * A note counts only while the printer lists the file with the same size and
 * the same time, which is what a file being replaced under its name changes.
 * The notes of a file the listing no longer shows are dropped, see
 * `forgetMissingFiles()`.
 *
 * Kept in `printers/slicedfiles.json`, keyed by the printer's serial and the
 * path, and read once on first use. Written by this module only.
 */

const SLICED_FILES_SCHEMA_VERSION = 1;

/**
 * How many files a printer keeps notes for. A stick holds a few dozen 3MF
 * files in practice; the cap only stops a stick with hundreds from growing the
 * file without end. The least recently seen go first.
 */
export const MAX_FILES_PER_PRINTER = 200;

/**
 * How many files keep their parsed slice info. A long multicolour print's is a
 * few tens of kilobytes with its weight per layer, so only the most recently
 * used keep it; the others keep their facts and are downloaded again if one of
 * them turns out to be the print's.
 */
export const MAX_SLICE_INFOS_PER_PRINTER = 20;

let table = null;

function load() {
    if (table) return table;
    const parsed = readJsonFile(slicedFilesPath);
    table = parsed && typeof parsed.printers === "object" && parsed.printers !== null ? parsed.printers : {};
    return table;
}

function persist() {
    writeJsonFile(slicedFilesPath, { schemaVersion: SLICED_FILES_SCHEMA_VERSION, printers: table }, { indent: 0 });
}

/** The notes of one printer, created on demand. */
function printerFiles(printerId) {
    const all = load();
    if (!all[printerId] || typeof all[printerId] !== "object") all[printerId] = {};
    return all[printerId];
}

/**
 * Whether a note was written for the file as the printer lists it now. A size
 * or a time the listing did not give is not compared, but at least one of the
 * two has to match, or a replaced file would pass for the old one.
 *
 * @param {object} note - a stored note
 * @param {{size?: number|null, modifiedAt?: number|null}} file - as listed
 * @returns {boolean}
 */
export function noteMatches(note, file) {
    if (!note) return false;
    let compared = 0;
    for (const key of ["size", "modifiedAt"]) {
        const now = file?.[key];
        if (!Number.isFinite(now)) continue;
        if (note[key] !== now) return false;
        compared++;
    }
    return compared > 0;
}

/**
 * The note for a file, when it was written for the file as listed now.
 *
 * @param {string} printerId - the printer's serial
 * @param {string} path - the file on the printer
 * @param {{size?: number|null, modifiedAt?: number|null}} file - as listed
 * @returns {{size: number|null, modifiedAt: number|null, facts: object|null, md5: string|null, modelNames: string[]|null, sliceInfo: object}|null}
 */
export function knownSlicedFile(printerId, path, file) {
    const note = load()[printerId]?.[path];
    return noteMatches(note, file) ? note : null;
}

/**
 * The parsed slice info noted for a file and plate, or null.
 *
 * @param {object|null} note - see `knownSlicedFile()`
 * @param {number|null} plate - the plate the printer reports, null for the first
 * @returns {object|null}
 */
export function notedSliceInfo(note, plate) {
    const info = note?.sliceInfo?.[plateKey(plate)];
    return info && Array.isArray(info.filaments) ? info : null;
}

function plateKey(plate) {
    return Number.isInteger(plate) && plate > 0 ? String(plate) : "default";
}

/**
 * Notes what was found out about a file. Whatever is not given keeps what was
 * noted before, as long as the file is unchanged; a changed file starts over.
 *
 * @param {string} printerId - the printer's serial
 * @param {string} path - the file on the printer
 * @param {{size?: number|null, modifiedAt?: number|null}} file - as listed or stamped
 * @param {{facts?: object, md5?: string, modelNames?: string[], plate?: number|null, sliceInfo?: object}} found
 */
export function noteSlicedFile(printerId, path, file, found = {}) {
    if (!printerId || !path) return;
    if (!Number.isFinite(file?.size) && !Number.isFinite(file?.modifiedAt)) return;
    const files = printerFiles(printerId);
    const before = noteMatches(files[path], file) ? files[path] : null;
    const note = {
        size: Number.isFinite(file.size) ? file.size : before?.size ?? null,
        modifiedAt: Number.isFinite(file.modifiedAt) ? file.modifiedAt : before?.modifiedAt ?? null,
        facts: found.facts ?? before?.facts ?? null,
        md5: found.md5 ?? before?.md5 ?? null,
        modelNames: found.modelNames ?? before?.modelNames ?? null,
        sliceInfo: { ...(before?.sliceInfo ?? {}) },
        seenAt: Date.now(),
    };
    if (found.sliceInfo) {
        note.sliceInfo[plateKey(found.plate)] = found.sliceInfo;
        note.sliceInfoAt = Date.now();
    } else if (before?.sliceInfoAt) {
        note.sliceInfoAt = before.sliceInfoAt;
    }
    files[path] = note;
    trim(files);
    persist();
}

/** Keeps a printer's notes within the caps, the least recently used going first. */
function trim(files) {
    const paths = Object.keys(files);
    if (paths.length > MAX_FILES_PER_PRINTER) {
        paths.sort((a, b) => (files[a].seenAt ?? 0) - (files[b].seenAt ?? 0));
        for (const path of paths.slice(0, paths.length - MAX_FILES_PER_PRINTER)) delete files[path];
    }
    const withInfo = Object.keys(files).filter(path => Object.keys(files[path].sliceInfo ?? {}).length);
    if (withInfo.length > MAX_SLICE_INFOS_PER_PRINTER) {
        withInfo.sort((a, b) => (files[a].sliceInfoAt ?? 0) - (files[b].sliceInfoAt ?? 0));
        for (const path of withInfo.slice(0, withInfo.length - MAX_SLICE_INFOS_PER_PRINTER)) {
            files[path].sliceInfo = {};
            delete files[path].sliceInfoAt;
        }
    }
}

/**
 * Drops the notes of the files a complete listing of some directories no
 * longer shows. A directory that could not be listed is left out of `dirs`, so
 * its notes stay.
 *
 * @param {string} printerId - the printer's serial
 * @param {string[]} dirs - the directories that were listed, "/" and "/cache"
 * @param {string[]} present - every path those listings showed
 * @returns {number} how many notes were dropped
 */
export function forgetMissingFiles(printerId, dirs, present) {
    const files = load()[printerId];
    if (!files || !dirs.length) return 0;
    const shown = new Set(present);
    let dropped = 0;
    for (const path of Object.keys(files)) {
        const dir = path.lastIndexOf("/") <= 0 ? "/" : path.slice(0, path.lastIndexOf("/"));
        if (dirs.includes(dir) && !shown.has(path)) {
            delete files[path];
            dropped++;
        }
    }
    if (dropped) persist();
    return dropped;
}

/** Test hook: forgets the loaded table so the next call reads the file again. */
export function resetSlicedFilesForTests() {
    table = null;
}
