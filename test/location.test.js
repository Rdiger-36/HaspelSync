import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// location.js reads the printer list, and printers.js loads printers.json the
// moment it is imported. Pointed at a throwaway directory first, so the test
// never reads or seeds the one of a real installation.
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ams-location-"));
process.env.DATA_DIR = path.join(dataRoot, "printers");
process.env.LOG_DIR = path.join(dataRoot, "logs");
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
fs.mkdirSync(process.env.LOG_DIR, { recursive: true });

// A throwaway Spoolman: every PATCH is recorded and answered, so the tests can
// assert what was written rather than only what the helpers returned.
const patches = [];
const spools = new Map();

const server = http.createServer((req, res) => {
    const id = Number(req.url.split("/").pop());

    if (req.method === "GET") {
        const spool = spools.get(id);
        res.writeHead(spool ? 200 : 404, { "content-type": "application/json" });
        return res.end(JSON.stringify(spool ?? { detail: "not found" }));
    }

    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
        const payload = JSON.parse(body || "{}");
        patches.push({ id, payload });

        // Spoolman replaces only the extra keys a PATCH names
        const spool = spools.get(id);
        if (spool) {
            const { extra, ...rest } = payload;
            Object.assign(spool, rest);
            if (extra) spool.extra = { ...spool.extra, ...extra };
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(spool ?? { id, ...payload }));
    });
});

await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

const { settings } = await import("../src/settings.js");
settings.SPOOLMAN_ENDPOINT = `http://127.0.0.1:${server.address().port}`;
settings.SET_LOCATION = true;

const { state } = await import("../src/state.js");
const { printers } = await import("../src/printers.js");

const {
    slotLocation,
    ownsLocation,
    ownedByAnyPrinter,
    rememberedStorageLocation,
    storageLocationToRemember,
    releaseTarget,
    unloadedLocationConflict,
    storageLocationChoices,
    claimSlotLocation,
    releaseSlotLocation,
    createLocationSync,
    releasePrinterLocations,
    renamePrinterLocations,
    reformatPrinterLocations,
    claimPrinterLocations,
} = await import("../src/location.js");

const printer = { id: "01P00A000000011", name: "Test Printer", logFilePath: null };

/** Registers a spool with the fake Spoolman and returns the record. */
function seed(id, location = null, extra = {}) {
    const spool = { id, location, extra, filament: { name: `spool ${id}` } };
    spools.set(id, spool);
    // A copy, so a test can hand the helpers a record that is stale in exactly
    // the way the cached `printer.spoolData` is.
    return { ...spool };
}

beforeEach(() => {
    patches.length = 0;
    spools.clear();
    settings.SET_LOCATION = true;
    settings.LOCATION_FORMAT = "{printer} - {slot}";
    printer.name = "Test Printer";
    printer.spoolData = [];
    settings.UNLOADED_LOCATION = null;
    state.storageLocationField = null;
    // The list location.js checks every printer's slot locations against
    printers.length = 0;
    printers.push(printer);
});

after(() => new Promise(resolve => server.close(resolve)));
after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// The location string and who it belongs to
// ---------------------------------------------------------------------------

test("the location is the printer name and the slot label", () => {
    assert.equal(slotLocation("X1C", "A1"), "X1C - A1");
    assert.equal(slotLocation("X1C", "External"), "X1C - External");
    assert.equal(slotLocation("X1C", "HT-A"), "X1C - HT-A");
});

test("a location this printer wrote is ours, whichever slot it names", () => {
    assert.equal(ownsLocation("X1C - A1", "X1C"), true);
    assert.equal(ownsLocation("X1C - HT-B", "X1C"), true);
});

test("a location the user set by hand is not ours", () => {
    // The bug this guards: every spool that ever sat in an AMS used to have its
    // location wiped on the way out, shelf or not.
    assert.equal(ownsLocation("Shelf A", "X1C"), false);
    assert.equal(ownsLocation("", "X1C"), false);
    assert.equal(ownsLocation(null, "X1C"), false);
});

test("a location of a printer with a similar name is not ours", () => {
    assert.equal(ownsLocation("P1S - A1", "P1"), false);
    assert.equal(ownsLocation("P1 - A1", "P1S"), false);
});

// ---------------------------------------------------------------------------
// The location format (issue #248)
// ---------------------------------------------------------------------------

test("the location follows the template", () => {
    settings.LOCATION_FORMAT = "{printer}";
    assert.equal(slotLocation("X1C", "A1"), "X1C");
    settings.LOCATION_FORMAT = "AMS {slot} ({printer})";
    assert.equal(slotLocation("X1C", "HT-A"), "AMS HT-A (X1C)");
});

test("the unit names the AMS, not the slot", () => {
    settings.LOCATION_FORMAT = "{printer} AMS {unit}";
    assert.equal(slotLocation("Office", "A1"), "Office AMS A");
    assert.equal(slotLocation("Office", "A4"), "Office AMS A");
    assert.equal(slotLocation("Office", "D2"), "Office AMS D");
    assert.equal(slotLocation("Office", "HT-B"), "Office AMS HT-B");
    assert.equal(slotLocation("Office", "External-2"), "Office AMS External-2");
});

test("a location written with the unit is ours", () => {
    settings.LOCATION_FORMAT = "{printer} AMS {unit}";
    assert.equal(ownsLocation("Office AMS A", "Office"), true);
    assert.equal(ownsLocation("Office AMS HT-A", "Office"), true);
    assert.equal(ownsLocation("Office 2 AMS A", "Office"), false);
});

test("the number is the position in the unit, 1 for a unit with one slot", () => {
    settings.LOCATION_FORMAT = "{printer} AMS {unit} Slot {number}";
    assert.equal(slotLocation("Office", "B3"), "Office AMS B Slot 3");
    assert.equal(slotLocation("Office", "HT-A"), "Office AMS HT-A Slot 1");
    assert.equal(slotLocation("Office", "External"), "Office AMS External Slot 1");
    assert.equal(ownsLocation("Office AMS B Slot 3", "Office"), true);
    assert.equal(ownsLocation("Office AMS B Slot x", "Office"), false);
});

test("a template without the printer falls back to the default", () => {
    // Only a hand edited settings file gets here, the settings API refuses it.
    settings.LOCATION_FORMAT = "{slot}";
    assert.equal(slotLocation("X1C", "A1"), "X1C - A1");
    settings.LOCATION_FORMAT = null;
    assert.equal(slotLocation("X1C", "A1"), "X1C - A1");
});

test("a location written with the current template is ours", () => {
    settings.LOCATION_FORMAT = "{printer}";
    assert.equal(ownsLocation("X1C", "X1C"), true);
    assert.equal(ownsLocation("X1C 2", "X1C"), false);
    settings.LOCATION_FORMAT = "AMS {slot} ({printer})";
    assert.equal(ownsLocation("AMS External-2 (X1C)", "X1C"), true);
    assert.equal(ownsLocation("AMS A1 (X1C2)", "X1C"), false);
});

test("a location written with the old default stays ours after the template changed", () => {
    settings.LOCATION_FORMAT = "{printer}";
    assert.equal(ownsLocation("X1C - A1", "X1C"), true);
});

test("the slot wildcard does not reach into another printer's name", () => {
    settings.LOCATION_FORMAT = "{printer} {slot}";
    assert.equal(ownsLocation("X 2 A1", "X"), false);
    assert.equal(ownsLocation("X A1", "X"), true);
});

test("characters of the template that mean something to a regex are taken literally", () => {
    settings.LOCATION_FORMAT = "[{printer}].{slot}";
    assert.equal(ownsLocation("[P1S].A1", "P1S"), true);
    assert.equal(ownsLocation("[P1S]xA1", "P1S"), false);
});

test("a new template rewrites the locations this service had written", async () => {
    seed(1, "Test Printer - A1");
    seed(2, "Shelf A");
    printer.spoolData = [
        { amsId: "A1", connectedViaTag: true, existingSpool: { id: 1 } },
        { amsId: "A2", connectedViaTag: true, existingSpool: { id: 2 } },
    ];
    settings.LOCATION_FORMAT = "{printer}";

    await reformatPrinterLocations(printer, "{printer} - {slot}");

    assert.deepEqual(patches, [{ id: 1, payload: { location: "Test Printer" } }]);
});

test("a new template writes nothing while the setting is off", async () => {
    seed(1, "Test Printer - A1");
    printer.spoolData = [{ amsId: "A1", connectedViaTag: true, existingSpool: { id: 1 } }];
    settings.SET_LOCATION = false;
    settings.LOCATION_FORMAT = "{printer}";

    await reformatPrinterLocations(printer, "{printer} - {slot}");

    assert.deepEqual(patches, []);
});

test("a spool without its slot is released under the new template", async () => {
    settings.LOCATION_FORMAT = "{printer}";
    const spool = seed(1, "Test Printer");

    await releaseSlotLocation(printer, spool);

    assert.deepEqual(patches, [{ id: 1, payload: { location: "" } }]);
});

// ---------------------------------------------------------------------------
// Claiming and releasing one slot
// ---------------------------------------------------------------------------

test("claiming a slot writes the location", async () => {
    const spool = seed(1);

    assert.equal(await claimSlotLocation(printer, "A1", spool), true);
    assert.deepEqual(patches, [{ id: 1, payload: { location: "Test Printer - A1" } }]);
    // The caller's record is reused for the rest of the update, so it has to
    // carry what was written.
    assert.equal(spool.location, "Test Printer - A1");
});

test("claiming a slot that already says so writes nothing", async () => {
    const spool = seed(1, "Test Printer - A1");

    assert.equal(await claimSlotLocation(printer, "A1", spool), false);
    assert.deepEqual(patches, []);
});

test("claiming corrects a location that was changed in Spoolman", async () => {
    // Nothing used to reconcile this: the write only happened when the slot's
    // filament identity changed, so a location edited in Spoolman stayed wrong.
    const spool = seed(1, "Somewhere else");

    assert.equal(await claimSlotLocation(printer, "A1", spool), true);
    assert.equal(patches[0].payload.location, "Test Printer - A1");
});

test("releasing clears a location this printer wrote", async () => {
    const spool = seed(1, "Test Printer - A1");

    assert.equal(await releaseSlotLocation(printer, spool), true);
    assert.deepEqual(patches, [{ id: 1, payload: { location: "" } }]);
});

test("releasing leaves a location the user set alone", async () => {
    const spool = seed(1, "Shelf A");

    assert.equal(await releaseSlotLocation(printer, spool), false);
    assert.deepEqual(patches, []);
    assert.equal(spools.get(1).location, "Shelf A");
});

test("releasing leaves another printer's location alone", async () => {
    const spool = seed(1, "Other Printer - A1");

    assert.equal(await releaseSlotLocation(printer, spool), false);
    assert.deepEqual(patches, []);
});

test("nothing is written while the setting is off", async () => {
    settings.SET_LOCATION = false;
    const spool = seed(1, "Test Printer - A1");

    assert.equal(await claimSlotLocation(printer, "A1", seed(2)), false);
    assert.equal(await releaseSlotLocation(printer, spool), false);
    assert.deepEqual(patches, []);
});

test("a slot without a spool writes nothing", async () => {
    assert.equal(await claimSlotLocation(printer, "A1", null), false);
    assert.equal(await releaseSlotLocation(printer, null), false);
    assert.deepEqual(patches, []);
});

test("a failing Spoolman is logged, not thrown", async () => {
    const unreachable = { ...printer };
    const spool = { id: 999, location: "Test Printer - A1" };
    spools.delete(999);

    settings.SPOOLMAN_ENDPOINT = "http://127.0.0.1:1";
    try {
        assert.equal(await claimSlotLocation(unreachable, "A1", { id: 999 }), false);
        assert.equal(await releaseSlotLocation(unreachable, spool), false);
    } finally {
        settings.SPOOLMAN_ENDPOINT = `http://127.0.0.1:${server.address().port}`;
    }
});

// ---------------------------------------------------------------------------
// One AMS update as a whole
// ---------------------------------------------------------------------------

test("a spool that changed slot keeps its location", async () => {
    // The regression this exists for: A1 is processed before A2, so the slot the
    // spool moved into wrote the new location and the slot it left cleared it
    // again one slot later.
    const spool = seed(1, "Test Printer - A2");
    const sync = createLocationSync(printer);

    sync.claim("A1", spool);   // it is here now
    sync.release(spool);       // A2 reports it gone
    await sync.flush();

    assert.deepEqual(patches, [{ id: 1, payload: { location: "Test Printer - A1" } }]);
});

test("the slot order does not decide the outcome of a move", async () => {
    const spool = seed(1, "Test Printer - A1");
    const sync = createLocationSync(printer);

    sync.release(spool);       // A1 reports it gone
    sync.claim("A2", spool);   // it turns up in A2
    await sync.flush();

    assert.deepEqual(patches, [{ id: 1, payload: { location: "Test Printer - A2" } }]);
});

test("a spool taken out of the AMS is released", async () => {
    const spool = seed(1, "Test Printer - A1");
    const sync = createLocationSync(printer);

    sync.release(spool);
    await sync.flush();

    assert.deepEqual(patches, [{ id: 1, payload: { location: "" } }]);
});

test("a slot whose spool was swapped releases the old one and claims the new", async () => {
    const removed = seed(1, "Test Printer - A1");
    const inserted = seed(2);
    const sync = createLocationSync(printer);

    sync.claim("A1", inserted);
    sync.release(removed);
    await sync.flush();

    // Claims first: a spool that is physically in the AMS must never be left
    // without a location, not even between two requests.
    assert.deepEqual(patches, [
        { id: 2, payload: { location: "Test Printer - A1" } },
        { id: 1, payload: { location: "" } },
    ]);
});

test("a flush writes nothing while the setting is off", async () => {
    settings.SET_LOCATION = false;
    const sync = createLocationSync(printer);

    sync.claim("A1", seed(1));
    sync.release(seed(2, "Test Printer - A2"));
    await sync.flush();

    assert.deepEqual(patches, []);
});

// ---------------------------------------------------------------------------
// The printer itself changing
// ---------------------------------------------------------------------------

test("removing a printer gives its slots' locations back", async () => {
    seed(1, "Test Printer - A1");
    seed(2, "Shelf A");
    printer.spoolData = [
        { amsId: "A1", connectedViaTag: true, existingSpool: { id: 1 } },
        { amsId: "A2", connectedViaMapping: true, existingSpool: { id: 2 } },
    ];

    await releasePrinterLocations(printer);

    // Only the one this printer wrote. The hand-set shelf survives.
    assert.deepEqual(patches, [{ id: 1, payload: { location: "" } }]);
});

test("removing a printer ignores slots that only hold a merge candidate", async () => {
    seed(1, "Test Printer - A1");
    printer.spoolData = [{ amsId: "A1", existingSpool: { id: 1 } }];

    await releasePrinterLocations(printer);

    assert.deepEqual(patches, []);
});

test("renaming a printer rewrites the locations it had written", async () => {
    seed(1, "Old Name - A1");
    seed(2, "Shelf A");
    printer.spoolData = [
        { amsId: "A1", connectedViaTag: true, existingSpool: { id: 1 } },
        { amsId: "A2", connectedViaTag: true, existingSpool: { id: 2 } },
    ];
    printer.name = "New Name";

    await renamePrinterLocations(printer, "Old Name");

    assert.deepEqual(patches, [{ id: 1, payload: { location: "New Name - A1" } }]);
});

test("a rename reads the location from Spoolman, not from the cached slot", async () => {
    // The cached record is whatever Spoolman said when it was fetched, and the
    // decision depends on what it says now.
    seed(1, "Old Name - A1");
    printer.spoolData = [{
        amsId: "A1",
        connectedViaTag: true,
        existingSpool: { id: 1, location: "something stale" },
    }];
    printer.name = "New Name";

    await renamePrinterLocations(printer, "Old Name");

    assert.deepEqual(patches, [{ id: 1, payload: { location: "New Name - A1" } }]);
});

test("switching the setting on writes every loaded slot", async () => {
    // The gap this closes: a slot is only processed when it changes, so the
    // spools already loaded stayed without a location.
    seed(1, null);
    seed(2, "Shelf A");
    printer.spoolData = [
        { amsId: "A1", connectedViaTag: true, existingSpool: { id: 1 } },
        { amsId: "A2", connectedViaMapping: true, existingSpool: { id: 2 } },
        { amsId: "A3", existingSpool: { id: 3 } },
    ];

    await claimPrinterLocations(printer);

    assert.deepEqual(patches, [
        { id: 1, payload: { location: "Test Printer - A1" } },
        { id: 2, payload: { location: "Test Printer - A2" } },
    ]);
});

test("claiming every slot writes nothing while the setting is off", async () => {
    seed(1, null);
    printer.spoolData = [{ amsId: "A1", connectedViaTag: true, existingSpool: { id: 1 } }];
    settings.SET_LOCATION = false;

    await claimPrinterLocations(printer);

    assert.deepEqual(patches, []);
});

// ---------------------------------------------------------------------------
// Where an unloaded spool goes (issue #304)
// ---------------------------------------------------------------------------

test("the storage location is read from the extra field, JSON encoded or typed by hand", () => {
    assert.equal(rememberedStorageLocation({ extra: { storage_location: '"Shelf A"' } }), "Shelf A");
    // Spoolman's own form stores what was typed, and a person may type it bare
    assert.equal(rememberedStorageLocation({ extra: { storage_location: "Shelf B" } }), "Shelf B");
    assert.equal(rememberedStorageLocation({ extra: { storage_location: '""' } }), null);
    assert.equal(rememberedStorageLocation({ extra: {} }), null);
    assert.equal(rememberedStorageLocation(null), null);
});

test("a location the user gave the spool is remembered when it is loaded", () => {
    assert.equal(storageLocationToRemember({ location: "Shelf A", extra: {} }), "Shelf A");
});

test("a slot location of any printer is never remembered", () => {
    // Moved straight from the P1S into the X1C: "P1S - A2" is no shelf
    assert.equal(storageLocationToRemember({ location: "P1S - A2", extra: {} }), null);
    assert.equal(storageLocationToRemember({ location: "X1C - A1", extra: {} }), null);
});

test("an empty location keeps what is remembered", () => {
    assert.equal(storageLocationToRemember({ location: "", extra: { storage_location: '"Shelf A"' } }), null);
    assert.equal(storageLocationToRemember({ location: null, extra: {} }), null);
});

test("the default for unloaded spools is not remembered as a spool's own place", () => {
    settings.UNLOADED_LOCATION = "Inbox";
    assert.equal(storageLocationToRemember({ location: "Inbox", extra: {} }), null);
});

test("a location already remembered is not written again", () => {
    assert.equal(storageLocationToRemember({ location: "Shelf A", extra: { storage_location: '"Shelf A"' } }), null);
    assert.equal(storageLocationToRemember({ location: "Shelf B", extra: { storage_location: '"Shelf A"' } }), "Shelf B");
});

test("a released spool goes to its storage location first, then to the default, then nowhere", () => {
    settings.UNLOADED_LOCATION = "Inbox";
    assert.deepEqual(releaseTarget({ extra: { storage_location: '"Shelf A"' } }, ["X1C"]),
        { location: "Shelf A", source: "storage", collision: null });
    assert.deepEqual(releaseTarget({ extra: {} }, ["X1C"]),
        { location: "Inbox", source: "default", collision: null });
    settings.UNLOADED_LOCATION = null;
    assert.deepEqual(releaseTarget({ extra: {} }, ["X1C"]),
        { location: "", source: "none", collision: null });
});

test("a target that reads as a slot location is skipped and named", () => {
    settings.UNLOADED_LOCATION = "X1C - A9";
    assert.deepEqual(releaseTarget({ extra: {} }, ["X1C"]),
        { location: "", source: "none", collision: "X1C - A9" });
    settings.UNLOADED_LOCATION = "Inbox";
    assert.deepEqual(releaseTarget({ extra: { storage_location: '"X1C - B2"' } }, ["X1C"]),
        { location: "Inbox", source: "default", collision: "X1C - B2" });
});

test("a default that reads as a slot location names the printer it collides with", () => {
    assert.equal(unloadedLocationConflict("H3C - E1", "{printer} - {slot}", ["P1S", "H3C"]), "H3C");
    assert.equal(unloadedLocationConflict("H3C", "{printer}", ["H3C"]), "H3C");
    assert.equal(unloadedLocationConflict("H3C", "{printer} - {slot}", ["H3C"]), null);
    assert.equal(unloadedLocationConflict("Shelf A", "{printer} - {slot}", ["H3C"]), null);
    assert.equal(unloadedLocationConflict(null, "{printer}", ["H3C"]), null);
    // The old default template stays ours whatever the setting says
    assert.equal(unloadedLocationConflict("H3C - HT-A", "{printer}", ["H3C"]), "H3C");
});

test("a shelf named after the printer is not a slot location", () => {
    // Any word used to pass for a slot, so "H3C - Shelf" was refused as the
    // default and cleared when its spool left a slot (issue #304)
    assert.equal(unloadedLocationConflict("H3C - Shelf", "{printer} - {slot}", ["H3C"]), null);
    assert.equal(unloadedLocationConflict("H3C - Shelf 2", "{printer} - {slot}", ["H3C"]), null);
    assert.equal(ownsLocation("H3C - Shelf", "H3C"), false);
    assert.equal(storageLocationToRemember({ location: "H3C - Shelf", extra: {} }), "H3C - Shelf");
});

test("only real slot labels fill the slot and the unit", () => {
    for (const slot of ["A1", "D4", "E9", "Z", "HT-A", "HT-H", "External", "External-9"]) {
        assert.equal(ownsLocation(`X1C - ${slot}`, "X1C"), true, slot);
    }
    for (const word of ["a1", "Shelf", "HT-Z", "External-1", "External-10", "A123"]) {
        assert.equal(ownsLocation(`X1C - ${word}`, "X1C"), false, word);
    }
    settings.LOCATION_FORMAT = "{printer} AMS {unit}";
    assert.equal(ownsLocation("X1C AMS B", "X1C"), true);
    assert.equal(ownsLocation("X1C AMS External-2", "X1C"), true);
    assert.equal(ownsLocation("X1C AMS Box", "X1C"), false);
});

test("a spool on a shelf named after the printer keeps it when it leaves a slot", async () => {
    const spool = seed(1, "Test Printer - Shelf");

    await releaseSlotLocation(printer, spool);

    assert.deepEqual(patches, []);
});

test("a location of another printer is anybody's slot location", () => {
    assert.equal(ownedByAnyPrinter("P1S - A2", ["X1C", "P1S"]), true);
    assert.equal(ownedByAnyPrinter("Shelf A", ["X1C", "P1S"]), false);
});

test("the storage locations merge both sources and leave the slot locations out", () => {
    assert.deepEqual(
        storageLocationChoices(["Shelf B", "X1C - A1", "", null], ["Dry box", "Shelf B", " Shelf A "]),
        ["Dry box", "Shelf A", "Shelf B"],
    );
    assert.deepEqual(storageLocationChoices(undefined, undefined), []);
});

test("loading a spool from its shelf remembers the shelf in the same write", async () => {
    state.storageLocationField = true;
    const spool = seed(1, "Shelf A");

    await claimSlotLocation(printer, "A1", spool);

    assert.deepEqual(patches, [{
        id: 1,
        payload: { location: "Test Printer - A1", extra: { storage_location: '"Shelf A"' } },
    }]);
    assert.equal(spool.extra.storage_location, '"Shelf A"');
});

test("without the extra field in Spoolman the shelf is not sent", async () => {
    // Spoolman refuses a PATCH naming an unknown extra field as a whole, and
    // the slot location would be lost with it
    state.storageLocationField = false;
    const spool = seed(1, "Shelf A");

    await claimSlotLocation(printer, "A1", spool);

    assert.deepEqual(patches, [{ id: 1, payload: { location: "Test Printer - A1" } }]);
});

test("unloading puts the spool back on its shelf", async () => {
    settings.UNLOADED_LOCATION = "Inbox";
    const spool = seed(1, "Test Printer - A1", { storage_location: '"Shelf A"' });

    await releaseSlotLocation(printer, spool);

    assert.deepEqual(patches, [{ id: 1, payload: { location: "Shelf A" } }]);
    assert.equal(spool.location, "Shelf A");
});

test("unloading a spool without a shelf uses the default", async () => {
    settings.UNLOADED_LOCATION = "Inbox";
    const spool = seed(1, "Test Printer - A1");

    await releaseSlotLocation(printer, spool);

    assert.deepEqual(patches, [{ id: 1, payload: { location: "Inbox" } }]);
});

test("a whole round trip ends where it started", async () => {
    state.storageLocationField = true;
    const loaded = seed(1, "Shelf A");
    printer.spoolData = [];

    const loadSync = createLocationSync(printer);
    loadSync.claim("A1", loaded);
    await loadSync.flush();

    const unloadSync = createLocationSync(printer);
    unloadSync.release(spools.get(1));
    await unloadSync.flush();

    assert.equal(spools.get(1).location, "Shelf A");
    assert.equal(patches.length, 2);
});

test("a spool moved between two printers keeps its first shelf", async () => {
    state.storageLocationField = true;
    printers.push({ id: "other", name: "P1S" });
    const spool = seed(1, "P1S - A2", { storage_location: '"Shelf A"' });

    await claimSlotLocation(printer, "A1", spool);

    assert.deepEqual(patches, [{ id: 1, payload: { location: "Test Printer - A1" } }]);
});

test("slot locations of a printer this service does not know are no storage place", () => {
    // A Spoolman shared with a second installation carries its printer's slots
    assert.deepEqual(
        storageLocationChoices(["Bambu Lab P2S - A1", "Bambu Lab P2S - External", "P2S - HT-A", "Office - Shelf"], ["Bambu Lab P2S - B3"]),
        ["Office - Shelf"],
    );
    assert.equal(storageLocationToRemember({ location: "Bambu Lab P2S - B2", extra: {} }), null);
    assert.equal(storageLocationToRemember({ location: "Office - Shelf", extra: {} }), "Office - Shelf");
    // Remembered before the rule: not written back, the default takes over
    settings.UNLOADED_LOCATION = "Dry box";
    assert.deepEqual(releaseTarget({ extra: { storage_location: '"Bambu Lab P2S - A1"' } }, ["X1C"]),
        { location: "Dry box", source: "default", collision: "Bambu Lab P2S - A1" });
});
