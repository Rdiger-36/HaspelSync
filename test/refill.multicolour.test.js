import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "fs-extra";
import os from "os";
import path from "path";

import { ranOutSlotsFromHms } from "../src/utils.js";
import { calcFullConsumption, parseSliceInfo, refillsFromActiveSlot, splitAtRefills } from "../src/gcode.js";

// A two colour print on an A1 with an AMS Lite, from the raw MQTT trace of
// issue #273 on 2026-12-29. The job was sent to A4 (white) and A3 (grey), A1
// held the same white and was not part of it. Every tray_now, tray_exist_bits
// and hms value the trace carried between the start and the end, in order:
//
//   layer 12   A4 runs out, the white in the tube prints on
//   layer 16   change to grey, A3. The printer purges the rest of A4
//   layer 43   change to white: A4 is empty, so the AMS feeds A1
//   layer 71   back to grey, layer 101 to white again, both plain changes
const RAN_OUT = { attr: 0x12002300, code: 0x30001, action: 0, timestamp: 1798542689 };
const SWITCHED = { attr: 0x12002300, code: 0x30002, action: 0, timestamp: 1798543046 };
const TRACE = [
    { ams: { tray_now: "3" } },
    { layer_num: 1 },
    { layer_num: 12 },
    { ams: { tray_exist_bits: "5" } },
    { layer_num: 16 },
    { hms: [RAN_OUT] },
    { hms: [] },
    { ams: { tray_now: "2" } },
    { layer_num: 43 },
    { hms: [SWITCHED], ams: { tray_now: "255" } },
    { ams: { tray_now: "0" } },
    { layer_num: 71 },
    { ams: { tray_now: "255" } },
    { ams: { tray_now: "2" } },
    { layer_num: 101 },
    { ams: { tray_now: "255" } },
    { ams: { tray_now: "0" } },
    { layer_num: 128 },
];

let dir, handlePrintStateChange, deltaAsReport, noteActiveSlot, noteRanOutSlots, assignmentsLeftOnEmptySpools;

before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ams-refill-"));
    process.env.DATA_DIR = path.join(dir, "printers");
    process.env.LOG_DIR = path.join(dir, "logs");
    fs.ensureDirSync(process.env.DATA_DIR);
    fs.ensureDirSync(process.env.LOG_DIR);
    ({ handlePrintStateChange, deltaAsReport, noteActiveSlot, noteRanOutSlots, assignmentsLeftOnEmptySpools } = await import("../src/mqtt.js"));
});

after(() => { fs.removeSync(dir); });

/** Feeds one message through the steps handleMqttMessage() takes for a print. */
async function receive(printer, print) {
    noteActiveSlot(printer, print);
    noteRanOutSlots(printer, print);
    const report = print.gcode_state ? print : deltaAsReport(printer, print);
    if (report) await handlePrintStateChange(printer, report);
}

/** A printer whose job was sent to the given slots and has just started. */
async function startedPrinter(slots, first = {}) {
    const printer = {
        id: "A1REFILL", name: "Test Printer", logFilePath: "/dev/null",
        currentGcodeState: "IDLE", currentLayerNum: 0, currentSliceInfo: null,
        spoolData: [], refills: [], ranOutSlots: [], ranOutMessages: [],
    };
    await receive(printer, { gcode_state: "IDLE", layer_num: 0, hms: [], ...first });
    printer.pendingMapping = { jobName: "Kocka", slots };
    await receive(printer, { gcode_state: "PREPARE", subtask_name: "Kocka", layer_num: 0 });
    // Nothing here is about the sliced file, so it is not looked for
    printer.sliceFetchDone = true;
    printer.currentSliceInfo = { filaments: [], layerCount: 128 };
    await receive(printer, { gcode_state: "RUNNING", subtask_name: "Kocka", layer_num: 0 });
    return printer;
}

test("a refill that lands on a colour change moves the filament that ran out", async () => {
    const printer = await startedPrinter(["A4", "A3"]);
    for (const print of TRACE) await receive(printer, print);

    // One refill of the white filament, and the colour changes after it are none
    assert.deepEqual(printer.refills, [{ index: 0, from: "A4", to: "A1", layer: 43 }]);
    assert.deepEqual(printer.currentMapping, ["A1", "A3"]);

    // The empty spool loses its slot, the two still in use keep theirs
    const slotSpools = { A1: { id: 9 }, A3: { id: 10 }, A4: { id: 2 } };
    const mappings = { A1: { spoolId: 9 }, A3: { spoolId: 10 }, A4: { spoolId: 2 } };
    assert.deepEqual(assignmentsLeftOnEmptySpools(printer.refills, slotSpools, mappings), ["A4"]);
});

test("the white is split between the empty and the backup spool, the grey stays whole", async () => {
    const printer = await startedPrinter(["A4", "A3"]);
    for (const print of TRACE) await receive(printer, print);

    // Two filaments of a sliced plate, given the slots the print ended on
    const sliceInfo = parseSliceInfo(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "four_colours.config"), "utf-8"));
    const [white, grey] = Object.entries(calcFullConsumption(sliceInfo));
    const used = [{ ...white[1], amsId: "A1" }, { ...grey[1], amsId: "A3" }];
    const consumption = { [white[0]]: used[0], [grey[0]]: used[1] };
    const refills = printer.refills.map(refill => ({ ...refill, index: used[refill.index].index, layer: Math.ceil(sliceInfo.totalLayers / 2) }));
    const split = Object.values(splitAtRefills(consumption, sliceInfo, refills));
    const of = entry => split.filter(e => e.index === entry.index);
    assert.deepEqual(of(used[0]).map(e => e.amsId).sort(), ["A1", "A4"]);
    assert.deepEqual(of(used[1]).map(e => [e.amsId, e.grams]), [["A3", used[1].grams]]);
    assert.equal(Math.round(of(used[0]).reduce((sum, e) => sum + e.grams, 0) * 100) / 100, used[0].grams);
});

test("a run out message left from the job before says nothing about this one", async () => {
    // The message is still on the display when the next job starts
    const printer = await startedPrinter(["A4", "A3"], { hms: [SWITCHED] });
    assert.deepEqual(printer.ranOutSlots, []);
    await receive(printer, { ams: { tray_now: "2" }, layer_num: 5, hms: [SWITCHED] });
    assert.deepEqual(printer.ranOutSlots, []);
});

test("a service started mid print keeps the run out it reads first", async () => {
    const printer = { id: "A1REFILL2", name: "Test Printer", logFilePath: "/dev/null", currentLayerNum: 0, spoolData: [], sliceFetchDone: true };
    await receive(printer, { gcode_state: "PREPARE", subtask_name: "Kocka", layer_num: 20, hms: [RAN_OUT] });
    assert.deepEqual(printer.ranOutSlots, ["A4"]);
});

test("the slot that ran out last is the one a second refill moves", () => {
    // A4 went to A1, got a fresh spool, and now A1 runs out onto it
    assert.deepEqual(refillsFromActiveSlot(["A1", "A3"], "A3", "A4", ["A4", "A1"]), [{ index: 0, from: "A1", to: "A4" }]);
    // One that is no longer part of the job is passed over
    assert.deepEqual(refillsFromActiveSlot(["A1", "A3"], "A3", "A2", ["A4"]), [{ index: 1, from: "A3", to: "A2" }]);
});

test("ranOutSlotsFromHms reads the slot out of the AMS messages alone", () => {
    // The first trace of issue #273, A3 on its own
    assert.deepEqual(ranOutSlotsFromHms([{ attr: 301998592, code: 196610 }]), [{ slot: "A3", code: 0x30002 }]);
    assert.deepEqual(ranOutSlotsFromHms([RAN_OUT]), [{ slot: "A4", code: 0x30001 }]);
    assert.deepEqual(ranOutSlotsFromHms([{ attr: 0x07012000, code: 0x30002 }]), [{ slot: "B1", code: 0x30002 }]);
    // Another module, another message, a slot byte out of range, nothing
    assert.deepEqual(ranOutSlotsFromHms([{ attr: 0x05002300, code: 0x30002 }, { attr: 0x12002300, code: 0x20001 }, { attr: 0x12007000, code: 0x30002 }]), []);
    assert.deepEqual(ranOutSlotsFromHms(undefined), []);
});
