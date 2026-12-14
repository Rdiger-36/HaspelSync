import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

import { startTestApp, call, UI_HEADERS } from "./helpers/app.js";

// POST /api/print/{printerId}/slicedfile, the sliced file uploaded by hand for
// a print whose file was not found (issue #295). The fixture is a real P2S
// cube: plate 1, 11 layers, no titles and no ids, so the check against the
// print can only rule it out by its plate or its layer count.

let app;
let printer;

const SERIAL = "01P00A000000011";
const CUBE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "p2s_cube.gcode.3mf"));

/** Posts a body as the file. */
async function upload(body, query = "") {
    const response = await fetch(`${app.url}/api/print/${SERIAL}/slicedfile${query}`, {
        method: "POST",
        headers: { ...UI_HEADERS, "Content-Type": "application/octet-stream" },
        body,
    });
    return { status: response.status, body: await response.json().catch(() => null) };
}

/** A running print whose last lookup came up empty. */
function runningWithoutFile(totalLayers) {
    Object.assign(printer, {
        currentJobName: "cube",
        currentGcodeState: "RUNNING",
        currentGcodeFile: "/data/Metadata/plate_1.gcode",
        currentLayerNum: 3,
        currentTotalLayers: totalLayers,
        currentSliceInfo: null,
        currentSliceSource: null,
        consumptionBooked: false,
        lastPrintSummary: null,
        lastSliceFetch: { jobName: "cube", attempt: 3, path: null, reasons: {}, tried: [] },
    });
}

before(async () => {
    app = await startTestApp({
        seedPrinters: [{ id: SERIAL, code: "12345678", ip: "127.0.0.1", name: "Test Printer" }],
    });
    const { printers } = await import("../src/printers.js");
    printer = printers.find(p => p.id === SERIAL);
});

after(async () => { await app.close(); });

test("nothing is taken while no print waits for its file", async () => {
    Object.assign(printer, { currentGcodeState: "IDLE", lastPrintSummary: null, currentSliceInfo: null });
    const result = await upload(CUBE);
    assert.equal(result.status, 409);
    assert.equal(result.body.code, "noPrintForSlicedFile");
});

test("a running print takes the file once its lookup found nothing, and books it at the end", async () => {
    runningWithoutFile(11);
    const before = await call(`${app.url}/api/print/${SERIAL}`);
    assert.equal(before.body.slicedFileUpload, true);

    const garbage = await upload(Buffer.from("not a zip"));
    assert.equal(garbage.status, 400);
    assert.equal(garbage.body.code, "notSlicedFile");

    const taken = await upload(CUBE);
    assert.equal(taken.status, 200);
    assert.equal(taken.body.booked, false);
    assert.equal(taken.body.verdict, "possible");
    assert.equal(printer.currentSliceSource, "upload");
    assert.equal(printer.currentSliceInfo.totalLayers, 10);

    const now = await call(`${app.url}/api/print/${SERIAL}`);
    assert.equal(now.body.sliceSource, "upload");
    assert.equal(now.body.slicedFileUpload, false);
    assert.equal(now.body.sliceFetch, null);

    const again = await upload(CUBE);
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "slicedFileKnown");
});

test("a file the check rules out is refused with the reason, and taken when insisted on", async () => {
    runningWithoutFile(70);
    const refused = await upload(CUBE);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "slicedFileMismatch");
    assert.match(refused.body.params.reason, /11 layers where the printer reports 70/);
    assert.equal(printer.currentSliceInfo, null);

    const forced = await upload(CUBE, "?force=true");
    assert.equal(forced.status, 200);
    assert.equal(forced.body.verdict, "rejected");
    assert.equal(printer.currentSliceSource, "upload");
});

test("after a print that booked nothing, the file books it at once until the next print", async () => {
    runningWithoutFile(11);
    Object.assign(printer, {
        currentGcodeState: "FINISH",
        consumptionBooked: true,
        lastPrintSummary: {
            state: "FINISH", jobName: "cube", layerNum: 11, totalLayers: null, sliceSource: null,
            rows: [], note: "nothing", reason: "joined", olderSearchOff: false, olderSearchLeft: 0,
        },
    });
    const before = await call(`${app.url}/api/print/${SERIAL}`);
    assert.equal(before.body.slicedFileUpload, true);

    const booked = await upload(CUBE);
    assert.equal(booked.status, 200);
    assert.equal(booked.body.booked, true);
    assert.equal(booked.body.summary.reason, null);
    assert.equal(booked.body.summary.sliceSource, "upload");
    assert.equal(booked.body.summary.totalLayers, 10);
    // No slots are loaded in this test, which the booking says rather than
    // claiming the print was booked
    assert.match(booked.body.summary.note, /No spool data/);

    const after = await call(`${app.url}/api/print/${SERIAL}`);
    assert.equal(after.body.slicedFileUpload, false);
    const twice = await upload(CUBE);
    assert.equal(twice.body.code, "noPrintForSlicedFile");
});

test("an empty body is refused", async () => {
    runningWithoutFile(11);
    const result = await upload(Buffer.alloc(0));
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "slicedFileMissing");
});
