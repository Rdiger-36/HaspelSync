// First, so the modules below read a throwaway DATA_DIR, see the helper
import "./helpers/tempdata.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";

import { readZipDirectory, readZipEntryAt, readZipTailEntry, readSlicedFileFacts, parseModelNames, SLICED_FILE_TAIL_BYTES } from "../src/gcode.js";
import {
    knownSlicedFile, noteSlicedFile, notedSliceInfo, forgetMissingFiles, noteMatches,
    resetSlicedFilesForTests, MAX_FILES_PER_PRINTER, MAX_SLICE_INFOS_PER_PRINTER,
} from "../src/slicedfiles.js";
import { slicedFilesPath } from "../src/config.js";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

test("the tail of a real P2S file says where every entry is, and the model's head is read from its first bytes", () => {
    // A two colour plate sliced by Bambu Studio for a P2S: slice_info.config
    // after the G-code, 3dmodel.model at the front, out of reach of the tail
    const file = fs.readFileSync(path.join(fixtures, "p2s_two_colours.gcode.3mf"));
    const start = Math.max(0, file.length - SLICED_FILE_TAIL_BYTES);
    const tail = file.subarray(start);
    const directory = readZipDirectory(tail, start);
    assert.ok(directory);

    const zip = new AdmZip(file);
    const names = zip.getEntries().map(e => e.entryName);
    assert.deepEqual(directory.map(e => e.name).sort(), [...names].sort());

    const model = directory.find(e => e.name === "3D/3dmodel.model");
    assert.ok(model.localOffset < start, "the model is in front of the tail");
    assert.equal(readZipTailEntry(tail, start, "3D/3dmodel.model"), null);

    // The range read: local header, name, extra and the first compressed bytes
    const head = readZipEntryAt(file.subarray(model.localOffset, model.localOffset + 30 + 1024 + Math.min(model.compressedSize, 64 * 1024)), model);
    assert.ok(head && head.length > 0);
    const whole = zip.getEntry("3D/3dmodel.model").getData();
    assert.ok(whole.subarray(0, head.length).equals(head.subarray(0, Math.min(head.length, whole.length))), "the partial inflate is the start of the entry");
    assert.deepEqual(parseModelNames(head.toString("utf8")), parseModelNames(whole.toString("utf8")));

    // And the slice info, wherever it is, reads the same as out of the whole file
    const info = directory.find(e => e.name === "Metadata/slice_info.config");
    const read = readZipEntryAt(file.subarray(info.localOffset, info.localOffset + 30 + 1024 + info.compressedSize), info);
    assert.equal(read.toString("utf8"), zip.getEntry("Metadata/slice_info.config").getData().toString("utf8"));
    assert.deepEqual(readSlicedFileFacts(zip).layers > 0, true);
});

test("a note counts only for the file as it is listed now", () => {
    const note = { size: 1000, modifiedAt: 5000 };
    assert.equal(noteMatches(note, { size: 1000, modifiedAt: 5000 }), true);
    // The name alone gives one of the two, the time
    assert.equal(noteMatches(note, { modifiedAt: 5000 }), true);
    // Replaced under its name
    assert.equal(noteMatches(note, { size: 1000, modifiedAt: 6000 }), false);
    assert.equal(noteMatches(note, { size: 999, modifiedAt: 5000 }), false);
    // Nothing to compare is no match
    assert.equal(noteMatches(note, {}), false);
    assert.equal(noteMatches(null, { size: 1000 }), false);
});

test("what was read about a file is kept, per plate, until the file changes or leaves the stick", () => {
    resetSlicedFilesForTests();
    const id = "NOTES";
    const listed = { size: 2048, modifiedAt: Date.UTC(2026, 11, 14, 14, 42) };
    const facts = { titles: [], plates: [1], layers: 499, modelId: null, profileId: null };
    const sliceInfo = { filaments: [{ id: 1, usedG: 156.97 }], totalLayers: 499 };

    noteSlicedFile(id, "/cache/a.gcode.3mf", listed, { facts });
    assert.deepEqual(knownSlicedFile(id, "/cache/a.gcode.3mf", listed).facts, facts);
    assert.equal(notedSliceInfo(knownSlicedFile(id, "/cache/a.gcode.3mf", listed), null), null);

    // Read whole later: the facts stay, md5 and slice info join them
    noteSlicedFile(id, "/cache/a.gcode.3mf", listed, { md5: "abc", plate: null, sliceInfo });
    let note = knownSlicedFile(id, "/cache/a.gcode.3mf", listed);
    assert.deepEqual(note.facts, facts);
    assert.equal(note.md5, "abc");
    assert.deepEqual(notedSliceInfo(note, null), sliceInfo);
    // Plate 1 is the first plate as well, another plate is not noted
    assert.equal(notedSliceInfo(note, 2), null);

    // Kept across a restart: read again from the file
    resetSlicedFilesForTests();
    assert.ok(fs.existsSync(slicedFilesPath));
    note = knownSlicedFile(id, "/cache/a.gcode.3mf", listed);
    assert.deepEqual(notedSliceInfo(note, null), sliceInfo);

    // Replaced under its name: nothing of the old file counts
    assert.equal(knownSlicedFile(id, "/cache/a.gcode.3mf", { ...listed, size: 4096 }), null);
    noteSlicedFile(id, "/cache/a.gcode.3mf", { ...listed, size: 4096 }, { facts: { ...facts, layers: 12 } });
    note = knownSlicedFile(id, "/cache/a.gcode.3mf", { ...listed, size: 4096 });
    assert.equal(note.md5, null);
    assert.deepEqual(note.sliceInfo, {});

    // Gone from a listed directory: forgotten. Another directory, or one that
    // could not be listed, keeps its notes
    noteSlicedFile(id, "/b.3mf", listed, { facts });
    assert.equal(forgetMissingFiles(id, ["/cache"], []), 1);
    assert.equal(knownSlicedFile(id, "/cache/a.gcode.3mf", { ...listed, size: 4096 }), null);
    assert.ok(knownSlicedFile(id, "/b.3mf", listed));
    assert.equal(forgetMissingFiles(id, ["/"], ["/b.3mf"]), 0);
    assert.ok(knownSlicedFile(id, "/b.3mf", listed));
});

test("the notes stay within their caps, the least recently used going first", () => {
    resetSlicedFilesForTests();
    const id = "CAPS";
    const facts = { titles: [], plates: [1], layers: 10, modelId: null, profileId: null };
    for (let n = 0; n < MAX_FILES_PER_PRINTER + 5; n++) {
        noteSlicedFile(id, `/f${n}.3mf`, { size: n + 1, modifiedAt: n + 1 }, { facts, sliceInfo: { filaments: [] } });
    }
    const raw = JSON.parse(fs.readFileSync(slicedFilesPath, "utf8")).printers[id];
    assert.equal(Object.keys(raw).length, MAX_FILES_PER_PRINTER);
    assert.equal(raw["/f0.3mf"], undefined);
    const withInfo = Object.values(raw).filter(note => Object.keys(note.sliceInfo).length);
    assert.equal(withInfo.length, MAX_SLICE_INFOS_PER_PRINTER);
    // The newest keep theirs
    assert.ok(Object.keys(raw[`/f${MAX_FILES_PER_PRINTER + 4}.3mf`].sliceInfo).length);
});
