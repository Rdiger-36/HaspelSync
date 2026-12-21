import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { convertAMSandSlot, decodePrintMapping, activeSlotFromReport } from "../src/utils.js";
import { amsModelsFromVersion, consumptionCandidate, matchConsumption, processData, slotIsOccupied, extractAmsEnvironment } from "../src/ams.js";
import { externalSpoolUnits } from "../src/mqtt.js";
import { decodeStudioMapping, orderedAmsSlots, resolveSliceSlots } from "../src/gcode.js";
import { groupSlotsByUnit } from "../public/shared.js";

// Unit 33, seven trays and module n11a are reported in ha-bambulab issue 2422.
// The mapping and snow values below are derived from the existing wire format.
const labels = Array.from({ length: 7 }, (_, slot) => convertAMSandSlot(33, slot));

test("AMS 3P has seven unique slot labels without changing older units", () => {
    assert.deepEqual(labels, ["F1", "F2", "F3", "F4", "F5", "F6", "F7"]);
    assert.equal(new Set(labels).size, 7);
    assert.equal(convertAMSandSlot(33, null), "F");
    assert.equal(convertAMSandSlot(33, 7), "Z");
    assert.equal(convertAMSandSlot(32, 0), "E1");
    assert.equal(convertAMSandSlot(0, 0), "A1");
});

test("AMS 3P module and dashboard use one unit", () => {
    assert.deepEqual(amsModelsFromVersion([{ name: "n11a", id: 33 }]), {
        F: { model: "AMS 3P", hardware: null, firmware: null },
    });
    assert.deepEqual(amsModelsFromVersion([{ name: "n11a" }]), {});
    assert.deepEqual(groupSlotsByUnit(labels.map(amsId => ({ amsId }))).map(group => group.map(slot => slot.amsId)), [labels]);
});

test("print mapping and active nozzle resolve each AMS 3P slot", () => {
    const mapping = labels.map((_, slot) => (33 << 8) | slot);
    assert.deepEqual(decodePrintMapping(mapping), labels);
    assert.deepEqual(decodeStudioMapping({ ams_mapping2: labels.map((_, slot) => ({ ams_id: 33, slot_id: slot })) }), labels);
    assert.equal(decodePrintMapping([(33 << 8) | 7])[0], null);
    for (const [slot, label] of labels.entries()) {
        const print = { device: { extruder: { state: 0, info: [{ id: 0, snow: mapping[slot] }] } } };
        assert.equal(activeSlotFromReport(print).slot, label);
    }
    assert.equal(activeSlotFromReport({ device: { extruder: { state: 0, info: [{ id: 0, snow: (33 << 8) | 7 }] } } }).slot, null);
});

test("an assigned AMS 3P slot receives its own consumption", () => {
    const slots = labels.map((amsId, index) => consumptionCandidate({
        amsId,
        connectedViaMapping: index === 5,
        connectedViaTag: false,
        existingSpool: { id: index + 1 },
        slot: { tray_info_idx: "GFA00", tray_type: "PLA", tray_color: "FFFFFF", cols: ["FFFFFF"] },
    }));
    const consumption = { filament: { index: 0, tray_info_idx: "GFA00", type: "PLA", color: "#FFFFFF", grams: 2 } };
    resolveSliceSlots(consumption, decodePrintMapping([(33 << 8) | 5]), { reportedByPrinter: true });
    assert.equal(consumption.filament.amsId, "F6");
    assert.equal(consumption.filament.amsIdFromPrinter, true);
    assert.deepEqual(matchConsumption([consumption.filament], slots).get(consumption.filament).map(slot => slot.id), [6]);
    assert.deepEqual(orderedAmsSlots(["F7", "F1", "E9", "A1", "External"]), ["A1", "E9", "F1", "F7", "External"]);
});

/**
 * The P3C of issue #297 as it really reported: test/fixtures/reports/p3c.json,
 * the first report of the user's raw MQTT trace, a print running from unit 33
 * slot 3 with six of the seven slots loaded.
 */
const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "reports", "p3c.json");
const print = JSON.parse(fs.readFileSync(FIXTURE, "utf8")).pushall.print;

test("the real AMS 3P is unit 33 with seven slots F1 to F7", () => {
    const [unit] = print.ams.ams;
    assert.equal(print.ams.ams.length, 1);
    assert.equal(unit.id, "33");
    assert.deepEqual(unit.tray.map(slot => convertAMSandSlot(unit.id, slot.id)), labels);
    assert.equal(print.ams.ams_exist_bits, "4000");
    assert.equal(print.ams.tray_exist_bits, "fe000000000");
});

test("every slot of the real AMS 3P reads as loaded, the last one as 3rd party", () => {
    const [unit] = processData(print.ams.ams);
    assert.deepEqual(unit.tray.map(slotIsOccupied), [true, true, true, true, true, true, true]);
    // Six spools with a tag, and one without that reports remain -1, which
    // the pipeline reads as no reading at all
    assert.equal(print.ams.ams[0].tray[6].remain, -1);
    const untagged = unit.tray.filter(slot => /^0+$/.test(slot.tag_uid));
    assert.deepEqual(untagged.map(slot => [slot.id, slot.remain]), [["6", null]]);
});

test("snow names F4 in the real report, where tray_now would be A4", () => {
    assert.equal(print.device.extruder.info[0].snow, (33 << 8) | 3);
    assert.equal(print.ams.tray_now, "3");
    assert.deepEqual(activeSlotFromReport(print), { slot: "F4", nozzle: 0, fromSnow: true });
});

test("print.mapping of the real report decodes to six AMS 3P slots", () => {
    assert.deepEqual(print.mapping, [8452, 8448, 8450, 8449, 8451, 8453]);
    assert.deepEqual(decodePrintMapping(print.mapping), ["F5", "F1", "F3", "F2", "F4", "F6"]);
});

test("the real AMS 3P reports its readings in one zone of all seven slots", () => {
    const [env] = extractAmsEnvironment(print.ams.ams, { F: { model: "AMS 3P" } });
    assert.equal(env.amsId, "F");
    // The unit carries no reading of its own, the zone does, and the
    // dashboard shows the one zone the way it shows a unit's readings
    assert.equal(env.humidityPercent, null);
    assert.equal(env.temperature, null);
    assert.deepEqual(env.zones, [
        { slots: labels, dryer: false, humidity: 3, humidityPercent: 26, temperature: 30.1 },
    ]);
});

test("the seven empty holders of the real P3C add no slot", () => {
    // A P3C has one nozzle and still lists vir_slot 249 to 255, which read as
    // holders External to External-7. All of them are empty, and an empty
    // holder becomes no unit, so the dashboard shows none of them.
    assert.deepEqual(print.vir_slot.map(tray => tray.id), ["249", "250", "251", "252", "253", "254", "255"]);
    assert.ok(print.vir_slot.every(tray => tray.tray_type === ""));
    assert.deepEqual(externalSpoolUnits(print), []);
});
