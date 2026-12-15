import test from "node:test";
import assert from "node:assert/strict";

import { convertAMSandSlot, decodePrintMapping, activeSlotFromReport } from "../src/utils.js";
import { amsModelsFromVersion, consumptionCandidate, matchConsumption } from "../src/ams.js";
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
