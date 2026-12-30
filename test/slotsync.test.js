import test, { after, before } from "node:test";
import assert from "node:assert/strict";

import { startTestApp, call } from "./helpers/app.js";

// Reading the slots on request (issue #314): one pushall, at most once a minute

const SERIAL = "01P00A000000314";
let app, printer, requestSlotSync, SLOT_SYNC_COOLDOWN_MS;

before(async () => {
    app = await startTestApp({
        seedPrinters: [{ id: SERIAL, code: "12345678", ip: "127.0.0.1", name: "Test Printer" }],
    });
    const { printers } = await import("../src/printers.js");
    ({ requestSlotSync, SLOT_SYNC_COOLDOWN_MS } = await import("../src/mqtt.js"));
    printer = printers.find(p => p.id === SERIAL);
});

after(() => app.close());

/** Puts a connected client that only records what is published on the printer. */
function connect() {
    const published = [];
    printer.monitoringEnabled = true;
    printer.fullReportAskedAt = null;
    printer.slotSyncRequested = false;
    printer.mqttClient = { connected: true, publish: (topic, payload) => published.push([topic, JSON.parse(payload)]) };
    return published;
}

test("a sync asks for a full report and marks the next one to be processed", () => {
    const published = connect();
    assert.deepEqual(requestSlotSync(printer), { ok: true });
    assert.deepEqual(published, [[`device/${SERIAL}/request`, { pushing: { command: "pushall", sequence_id: "0" } }]]);
    assert.equal(printer.slotSyncRequested, true);
});

test("a second sync waits for the minute to pass, one sent on connecting included", () => {
    const published = connect();
    printer.fullReportAskedAt = Date.now();
    const asked = printer.fullReportAskedAt;
    assert.deepEqual(requestSlotSync(printer, asked + 20_000), { ok: false, code: "slotSyncTooSoon", retryAfter: 40 });
    assert.equal(printer.slotSyncRequested, false);
    assert.equal(published.length, 0);
    assert.deepEqual(requestSlotSync(printer, asked + SLOT_SYNC_COOLDOWN_MS), { ok: true });
    assert.equal(published.length, 1);
});

test("a printer that is paused or not connected is not asked", () => {
    const published = connect();
    printer.monitoringEnabled = false;
    assert.equal(requestSlotSync(printer).code, "printerNotConnected");
    printer.monitoringEnabled = true;
    printer.mqttClient.connected = false;
    assert.equal(requestSlotSync(printer).code, "printerNotConnected");
    printer.mqttClient = null;
    assert.equal(requestSlotSync(printer).code, "printerNotConnected");
    assert.equal(published.length, 0);
});

test("the route answers 200, then 429 with the wait, 409 without a connection, 404 for a stranger", async () => {
    connect();
    const url = `${app.url}/api/printer/${SERIAL}/sync`;
    const first = await call(url, "POST", {});
    assert.equal(first.status, 200);

    const second = await call(url, "POST", {});
    assert.equal(second.status, 429);
    assert.equal(second.body.code, "slotSyncTooSoon");
    assert.ok(second.body.retryAfter > 0 && second.body.retryAfter <= 60);
    assert.deepEqual(second.body.params, { count: second.body.retryAfter });

    printer.mqttClient = null;
    assert.equal((await call(url, "POST", {})).status, 409);
    assert.equal((await call(`${app.url}/api/printer/NOPE/sync`, "POST", {})).status, 404);
});
