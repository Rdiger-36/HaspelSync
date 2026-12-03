// First, so the modules below read a throwaway DATA_DIR, see the helper
import "./helpers/tempdata.js";
import test from "node:test";
import assert from "node:assert/strict";

import { handlePrintStateChange, notePrintCommand, sliceFetchKind, unbookedNote } from "../src/mqtt.js";
import { rememberPrintStart, rememberSliceInfo, recallSliceInfo, forgetPrintStart } from "../src/printstate.js";
import { settings } from "../src/settings.js";

// Issue #295: the container restarted during an X1C cloud print, the first
// report already said RUNNING, the project_file echo with the cloud link had
// gone unheard and nothing was on the stick. The card and the summary said
// "no sliced file" and "no slice info cached", which is true of every print
// that books nothing and tells nobody which one this was.

const printer = (over = {}) => ({
    id: "UNBOOKED",
    name: "Test Printer",
    logFilePath: "/dev/null",
    currentGcodeState: "IDLE",
    currentJobName: null,
    currentLayerNum: 0,
    currentSliceInfo: null,
    sliceFetchDone: true,
    consumptionBooked: false,
    currentMapping: null,
    pendingMapping: null,
    lastPrintSummary: null,
    lastPrintError: null,
    printStartedAt: null,
    stateSeenSinceStart: false,
    stateSeenOnConnection: false,
    ...over,
});

/**
 * Lets the fetch the RUNNING report started fail, which it does here because
 * there is no printer, and leaves the record a stick without the file leaves:
 * every path tried, the login fine, issue #295 exactly.
 */
async function nothingOnTheStick(p, jobName) {
    await p.sliceFetchInFlight?.promise.catch(() => {});
    p.lastSliceFetch = { jobName, attempt: 3, tried: [`/cache/${jobName}.gcode.3mf`], reasons: {}, path: null, listed: 163, error: null };
}

const SLICE_INFO = {
    filaments: [{ id: "1", index: 0, type: "PLA", color: "#FFFFFF", used_g: 12.5, used_m: 4.1 }],
    totalLayers: 120,
    rangesByFilamentIdx: { 0: [[0, 120]] },
    presets: [],
    modelTitle: null,
    extrusion: null,
};

test("the kind of a lookup that found nothing says which problem it was", () => {
    const tried = ["/cache/Lid.gcode.3mf"];
    assert.equal(sliceFetchKind({ tried, path: null }), "missing");
    assert.equal(sliceFetchKind(null), "missing");
    assert.equal(sliceFetchKind({ tried, path: null, error: "Timeout (control socket)" }), "connection");
    // An expired link wins over a login that failed as well: the printer has
    // no copy of a cloud print, so the login was never the reason
    assert.equal(sliceFetchKind({ tried, path: null, error: "Timeout", cloudError: "the job's cloud link expired at ...", cloudExpired: true }), "cloudExpired");
    // The start was missed and nothing was found
    assert.equal(sliceFetchKind({ tried, path: null }, true), "joined");
    assert.equal(sliceFetchKind(null, true), "joined");
    // The printer's login is what to fix, missed start or not
    assert.equal(sliceFetchKind({ tried, path: null, error: "Timeout" }, true), "connection");
    // A cloud link was there and failed another way, so the start was not missed
    assert.equal(sliceFetchKind({ tried, path: null, cloudError: "the job's cloud link answered 403" }, true), "missing");
});

test("every kind has a note, and an unknown one falls back to the missing file", () => {
    for (const kind of ["joined", "cloudExpired", "connection", "missing"]) {
        assert.match(unbookedNote(kind), /Nothing could be booked|nothing could be booked/);
    }
    assert.equal(unbookedNote("something new"), unbookedNote("missing"));
});

test("a print already active on the first report of a connection was joined, and says so at the end", async () => {
    const p = printer();
    await handlePrintStateChange(p, { gcode_state: "RUNNING", subtask_name: "02_Lid", layer_num: 40 });
    assert.equal(p.joinedRunning, true);
    await nothingOnTheStick(p, "02_Lid");

    await handlePrintStateChange(p, { gcode_state: "FINISH", subtask_name: "02_Lid", layer_num: 120 });
    assert.equal(p.lastPrintSummary.reason, "joined");
    assert.equal(p.lastPrintSummary.note, unbookedNote("joined"));
    assert.deepEqual(p.lastPrintSummary.rows, []);
});

test("a print that starts while connected was not joined, and neither was one whose echo arrived", async () => {
    const seen = printer();
    await handlePrintStateChange(seen, { gcode_state: "IDLE" });
    await handlePrintStateChange(seen, { gcode_state: "RUNNING", subtask_name: "02_Lid", layer_num: 0 });
    assert.equal(seen.joinedRunning, false);
    await nothingOnTheStick(seen, "02_Lid");
    await handlePrintStateChange(seen, { gcode_state: "FINISH", subtask_name: "02_Lid", layer_num: 120 });
    assert.equal(seen.lastPrintSummary.reason, "missing");

    // Connected a moment before the job was sent: the echo came first
    const echoed = printer();
    notePrintCommand(echoed, Buffer.from(JSON.stringify({ print: {
        command: "project_file", subtask_name: "02_Lid", url: "ftp://02_Lid.gcode.3mf", plate_idx: 1, ams_mapping: [0],
    } })));
    await handlePrintStateChange(echoed, { gcode_state: "PREPARE", subtask_name: "02_Lid", layer_num: 0 });
    assert.equal(echoed.joinedRunning, false);
    forgetPrintStart("UNBOOKED");
});

test("a reconnect that finds a new print running joined it, one that finds the same print did not", async () => {
    const p = printer();
    await handlePrintStateChange(p, { gcode_state: "RUNNING", subtask_name: "Cube", layer_num: 3 });
    await handlePrintStateChange(p, { gcode_state: "FINISH", subtask_name: "Cube", layer_num: 10 });

    // The printer was offline while the next job was sent
    p.stateSeenOnConnection = false;
    await handlePrintStateChange(p, { gcode_state: "RUNNING", subtask_name: "Bracket", layer_num: 5 });
    assert.equal(p.joinedRunning, true);

    // The connection drops and comes back during the same print: no new start
    p.joinedRunning = false;
    p.stateSeenOnConnection = false;
    await handlePrintStateChange(p, { gcode_state: "RUNNING", subtask_name: "Bracket", layer_num: 9 });
    assert.equal(p.joinedRunning, false);
    forgetPrintStart("UNBOOKED");
});

test("a restart during a cloud print takes the slice info read before it, and was not joined", async () => {
    // The process that saw the print begin and read the cloud link
    const before = printer();
    await handlePrintStateChange(before, { gcode_state: "IDLE" });
    await handlePrintStateChange(before, { gcode_state: "RUNNING", subtask_name: "Mask", layer_num: 1 });
    rememberSliceInfo("UNBOOKED", SLICE_INFO);

    // Hours later the link is dead, and the new process starts mid print
    const after = printer();
    await handlePrintStateChange(after, { gcode_state: "RUNNING", subtask_name: "Mask", layer_num: 60 });
    assert.deepEqual(after.currentSliceInfo, SLICE_INFO);
    assert.equal(after.currentSliceSource, "cloud");
    assert.equal(after.joinedRunning, false);

    // Ended, and the next print of the same name reads its own file
    forgetPrintStart("UNBOOKED");
    assert.equal(recallSliceInfo("UNBOOKED", "Mask"), null);
});

test("stored slice info that does not have the shape it was written in is dropped", () => {
    rememberPrintStart("UNBOOKED", "Mask", Date.now() - 1000);
    rememberSliceInfo("UNBOOKED", { filaments: "none", totalLayers: 10 });
    assert.equal(recallSliceInfo("UNBOOKED", "Mask"), null);
    rememberSliceInfo("UNBOOKED", { filaments: [{ index: "0", used_g: 1 }], totalLayers: 10 });
    assert.equal(recallSliceInfo("UNBOOKED", "Mask"), null);
    rememberSliceInfo("UNBOOKED", SLICE_INFO);
    assert.deepEqual(recallSliceInfo("UNBOOKED", "Mask"), SLICE_INFO);
    assert.equal(recallSliceInfo("UNBOOKED", "Another job"), null);
    forgetPrintStart("UNBOOKED");
});

test("switched off, the slice info kept before a restart is not used", async () => {
    const stored = settings.KEEP_CLOUD_SLICE_INFO;
    try {
        const before = printer();
        await handlePrintStateChange(before, { gcode_state: "IDLE" });
        await handlePrintStateChange(before, { gcode_state: "RUNNING", subtask_name: "Mask", layer_num: 1 });
        rememberSliceInfo("UNBOOKED", SLICE_INFO);

        settings.KEEP_CLOUD_SLICE_INFO = false;
        const after = printer();
        await handlePrintStateChange(after, { gcode_state: "RUNNING", subtask_name: "Mask", layer_num: 60 });
        assert.equal(after.currentSliceSource ?? null, null);
        assert.notDeepEqual(after.currentSliceInfo, SLICE_INFO);
        await after.sliceFetchInFlight?.promise.catch(() => {});
    } finally {
        settings.KEEP_CLOUD_SLICE_INFO = stored;
        forgetPrintStart("UNBOOKED");
    }
});
