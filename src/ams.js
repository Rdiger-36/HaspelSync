import { settings, legacyMode } from "./settings.js";
import { toClientSpool } from "./uispool.js";
import { orNull, slotColors, filamentColors, convertAMSandSlot, isExternalSlot } from "./utils.js";
import { consumptionKey, normColor } from "./gcode.js";

/**
 * Normalises the raw `print.ams.ams` payload so the rest of the pipeline sees
 * one consistent shape instead of the printer's mix of empty strings, nulls
 * and placeholder values.
 *
 * Missing material, colour and uuid all become the literal "N/A", which is the
 * marker every later stage tests against. An all zero `tray_uuid` means the
 * printer read no RFID chip and is treated the same as a missing one.
 *
 * `remain` becomes null when the printer does not know it. The AMS reports -1
 * after a spool is inserted, while it has the RFID tag but not yet the
 * remaining percentage, measured on a P2S at anything from 17 seconds to over a
 * minute, and a chipless spool reports -1 for good. That was clamped to 0, which is a real reading meaning "empty",
 * so a spool created inside that window was booked as fully used and came out
 * at 0 g left.
 *
 * PETG Translucent is a special case: it reports a fully transparent colour
 * that would render as invisible in the UI, so it is shown as white instead.
 *
 * `cols` is guaranteed to be an array from here on. A multi colour filament
 * reports every one of its colours there and only the first of them in
 * `tray_color`, so `cols` is the full truth about what is in the slot and
 * three matching functions read it. The printer does not always send it, and
 * those functions used to reach into `undefined.length`, so a slot without it
 * threw instead of falling back to the single colour it does report.
 *
 * @param {object[]} amsData - `print.ams.ams` from an MQTT report
 * @returns {object[]} the same structure with normalised tray entries
 */
export function processData(amsData) {
    return amsData.map(ams => ({
        ...ams,
        tray: ams.tray.map(slot => {
            const isPetgTranslucent = slot.tray_sub_brands === "PETG Translucent" && slot.tray_color === "00000000";
            const updatedTrayColor = isPetgTranslucent ? "FFFFFF00" : (slot.tray_color ?? "N/A");

            // Not written back onto `slot`: the raw value is what the next
            // report is compared against, and mutating it here desyncs that.
            const rawRemain = Number(slot.remain);
            const remain = Number.isFinite(rawRemain) && rawRemain >= 0 ? rawRemain : null;

            // The PETG Translucent substitution has to reach `cols` as well.
            // It used to be enough to correct `tray_color`, because that was
            // the only colour anything read. `cols` is read first now, so
            // leaving the transparent value in it renders the spool black,
            // which is the invisible colour turned into the wrong one.
            const reportedColors = Array.isArray(slot.cols) ? slot.cols.filter(Boolean) : [];
            const cols = reportedColors.length
                ? reportedColors.map(color => (isPetgTranslucent && color === "00000000") ? "FFFFFF00" : color)
                : (updatedTrayColor === "N/A" ? [] : [updatedTrayColor]);

            return {
                ...slot,
                remain,
                cols,
                tray_color: updatedTrayColor,
                tray_sub_brands: slot.tray_sub_brands === "" ? "N/A" : (slot.tray_sub_brands ?? "N/A"),
                tray_weight: slot.tray_weight ?? 0,
                tray_uuid: /^0+$/.test(slot.tray_uuid) ? "N/A" : (slot.tray_uuid ?? "N/A"),
            };
        }),
    }));
}

/**
 * Reduces normalised AMS data to just the fields that should trigger
 * reprocessing, so two consecutive MQTT reports can be compared as JSON.
 *
 * Everything volatile is dropped: humidity, temperature and the many fields
 * that tick on every message would otherwise make every report look like a
 * change. Units and trays are sorted by id, because the printer does not
 * guarantee an order.
 *
 * @param {object[]} amsArray - output of processData, or an empty array
 * @returns {object[]} a stable, comparable projection
 */
export function extractComparableTrayData(amsArray) {
    return amsArray.map(ams => ({
        id: ams.id,
        tray: ams.tray
            .filter(t => t && Object.keys(t).length > 6)
            .map(t => {
                // A spool the printer cannot identify carries no uuid and no
                // material, but it does carry what the user set on the AMS, so
                // that is compared alongside the bare occupancy. Occupancy alone
                // was not enough: swapping one chipless spool for another, or
                // setting material and colour on the printer, left the
                // projection unchanged and the slot was never reprocessed.
                //
                // `state` is deliberately not compared. It is undocumented, it
                // varies between reports about the same unchanged slot, and it
                // does not separate an empty slot from a loaded one either;
                // `slotIsOccupied` explains what replaced it.
                if (t.tray_uuid === "N/A" || t.tray_sub_brands === "N/A") {
                    return {
                        id: t.id,
                        occupied: slotIsOccupied(t),
                        // An empty slot and one the AMS is reading are the same
                        // two fields, so without this the slot is not
                        // reprocessed while the spool goes in and the "Reading
                        // spool" label never reaches a client. It is a boolean,
                        // so the states the AMS cycles through cost one update
                        // between them, not one each.
                        busy: slotIsBusy(t),
                        tray_type: t.tray_type ?? null,
                        tray_info_idx: t.tray_info_idx ?? null,
                        // `tray_color` alone misses a swap between two multi
                        // colour filaments that share their first colour, so
                        // the slot would keep the old colour set on screen.
                        cols: slotColors(t),
                        tray_color: t.tray_color,
                        tray_weight: t.tray_weight,
                    };
                }
                return {
                    id: t.id,
                    tray_uuid: t.tray_uuid,
                    tray_weight: t.tray_weight,
                    tray_sub_brands: t.tray_sub_brands,
                    cols: slotColors(t),
                    tray_color: t.tray_color,
                    remain: t.remain,
                };
            })
            .sort((a, b) => a.id - b.id),
    })).sort((a, b) => a.id - b.id);
}

/**
 * Whether the tray data changed in a way that should trigger reprocessing.
 *
 * Legacy mode compares the projections as they are: the remaining percentage is
 * what it writes to Spoolman, so every tick of it matters.
 *
 * G-code mode takes the weight from the sliced file instead, so a drifting
 * percentage there would mean endless reprocessing and log output for nothing.
 * The value is dropped, but whether there is one at all is kept. The AMS
 * answers -1, which `processData` turns into null, for anything from 17 seconds
 * to well over a minute after a spool goes in, and that transition has to be
 * noticed: `printer.spoolData` is the snapshot the create and merge actions
 * build their Spoolman payload from, and while it still says "no reading" they
 * fall back to creating a full spool. A spool inserted at 53 % and created from
 * the UI was stored as untouched, because nothing had refreshed the snapshot
 * between the insert and the click.
 *
 * @param {object[]} nextTrayData - output of extractComparableTrayData
 * @param {object[]} lastTrayData - the same projection of the previous report
 * @returns {boolean}
 */
export function hasTrayDataChanged(nextTrayData, lastTrayData) {
    if (legacyMode()) return JSON.stringify(nextTrayData) !== JSON.stringify(lastTrayData);

    const project = data => data.map(ams => ({
        ...ams,
        tray: ams.tray.map(({ remain, ...tray }) => ({ ...tray, remainKnown: remain != null })),
    }));

    return JSON.stringify(project(nextTrayData)) !== JSON.stringify(project(lastTrayData));
}

/**
 * Converts the AMS remain percentage into a percentage of the spool's real
 * size.
 *
 * Defined in `public/shared.js`, because the dashboard shows the same
 * percentage from the same payload, and re-exported here so that `mqtt.js` and
 * `spoolman.js` keep importing it from the AMS module.
 */
export { correctRemainInt } from "../public/shared.js";

/**
 * The fields an empty AMS slot reports. Anything beyond these is filament data.
 *
 * The names are the ones left after `processData`, which fills `cols`,
 * `tray_color`, `tray_sub_brands`, `tray_weight` and `tray_uuid` with
 * placeholders on every tray, so those five say nothing about occupancy.
 * Every field the normalisation adds unconditionally has to be listed here, or
 * it alone makes an empty slot look occupied.
 *
 * `print_status` is the H3C's: its AMS 3H reports an empty slot as `id`,
 * `state` 160 and `print_status` 0, and a loaded one carries the field too,
 * 1 on the slot the print runs from (issue #262). It says whether the slot is
 * printing, not whether it holds anything, and without it here all five empty
 * slots of that report read as 3rd party spools nobody could identify.
 */
const EMPTY_TRAY_KEYS = new Set(["id", "state", "print_status", "remain", "cols", "tray_color", "tray_sub_brands", "tray_weight", "tray_uuid"]);

/**
 * Whether the AMS reports something physically sitting in the slot.
 *
 * Occupancy is read from the payload the tray carries, not from `state`.
 *
 * A loaded slot always comes with the full tray record, whether the RFID chip
 * was read or not: the AMS fills `tray_info_idx` (`GFL99` for anything it
 * cannot identify), `tray_type`, `cols`, `tag_uid` and the temperature fields
 * from its own defaults. An empty slot reports `id` and `state` and nothing
 * else, which is the whole difference between the two.
 *
 * `state` used to be the test and it is wrong. It is undocumented, and on a
 * P2S with two AMS 2 Pro units it reads 9 or 10 on an empty slot and 11 or 27
 * on a loaded one, so "non zero means occupied" marked every empty slot as
 * holding an unidentifiable spool. That is what put an "N/A" row with an
 * "Assign Spool" button on every emptied slot, and it also froze change
 * detection: `extractComparableTrayData` reduces an unidentified tray to its
 * occupancy, so with occupancy stuck at true, removing or inserting a chipless
 * spool produced a byte identical projection and was never processed.
 *
 * The trade off runs the other way round now. Firmware that reports a loaded
 * chipless slot with no filament fields at all would read as empty here, where
 * the old heuristic invented a spool on every empty one. Nothing observed so
 * far reports such a tray.
 */
export function slotIsOccupied(slot) {
    if (!slot) return false;
    return Object.keys(slot).some(key => !EMPTY_TRAY_KEYS.has(key));
}

// The `state` values seen on a sparse tray while the AMS was moving filament in
// or out of the slot, as opposed to 9 and 10, which it reports while a slot sits
// there empty. Undocumented, so this is an observation on a P2S, not a
// specification.
const BUSY_EMPTY_STATES = new Set([1, 5, 17, 21]);

/**
 * Whether an empty looking slot is one the AMS is currently working on.
 *
 * Purely cosmetic, and the one place `state` is still read. It has to be: a
 * spool being read reports `{ id, state }` and nothing else, byte for byte what
 * an empty slot reports, so there is no field to tell them apart. The AMS takes
 * around 20 seconds from the spool going in to the first tray record, and for
 * that whole time the dashboard would otherwise call the slot empty while the
 * user is watching the spool sit in it.
 *
 * Compared by `extractComparableTrayData()`, so the slot is reprocessed when it
 * starts and stops being busy. Without that the label would only ever reach a
 * client when some other slot happened to change in the same update.
 *
 * Deliberately an allow list of values seen while busy, not of values seen at
 * rest. A value nobody has observed yet reads as "at rest", so the slot says
 * "Empty slot", which is what it says today. The other way round an empty slot
 * could claim to be reading a spool for good. Nothing acts on this either way:
 * occupancy comes from `slotIsOccupied()`, which does not look at `state`.
 */
export function slotIsBusy(slot) {
    if (!slot || slotIsOccupied(slot)) return false;
    return BUSY_EMPTY_STATES.has(Number(slot.state));
}

/**
 * The slot tag a Spoolman spool carries, or null.
 *
 * The service writes the tag JSON encoded, `"\"UUID\""`, and read it back in
 * three different ways: a bare `JSON.parse` in the slot loop, a quote strip in
 * the spool search, and a trim in the merge search. The bare parse threw on a
 * tag somebody edited by hand into something that is not JSON, and because it
 * ran inside the AMS update, every report after that ended in "Error
 * processing message" and nothing was processed any more. One reader, which
 * takes the JSON form and a bare UUID alike and answers null for anything
 * else, and the five callers agree on what a tag is.
 *
 * @param {object|null} spool - a Spoolman spool
 * @returns {string|null} the tag as the printer reports it in `tray_uuid`
 */
export function spoolTag(spool) {
    const raw = spool?.extra?.tag;
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        const parsed = JSON.parse(trimmed);
        return typeof parsed === "string" && parsed.trim() ? parsed.trim() : null;
    } catch {
        const bare = trimmed.replace(/^"+|"+$/g, "").trim();
        return bare || null;
    }
}

/** What Spoolman calls the tag of a Bambu Lab spool in `tags[].format`. */
export const BAMBU_TAG_FORMAT = "bambu";

/**
 * A tag in the one spelling every comparison uses, or null when it names
 * nothing.
 *
 * Spoolman stores a native tag as uppercase hexadecimal without separators
 * and accepts a `0x` in front, so the same is done here to both sides: the
 * printer reports `tray_uuid` in upper case, a hand edited `extra.tag` need
 * not be. The placeholder `processData()` writes and the all zero value of a
 * slot without a chip are no tags. Spoolman allows a tag on exactly one spool,
 * so registering the zeros would tie one record to every chipless slot.
 *
 * @param {*} value - a `tray_uuid`, an `extra.tag` or a native tag uid
 * @returns {string|null}
 */
export function normalizeTagUid(value) {
    if (typeof value !== "string") return null;
    const uid = value.replace(/[\s:_-]/g, "").replace(/^0x/i, "").toUpperCase();
    if (!uid || uid === "N/A" || /^0+$/.test(uid)) return null;
    return uid;
}

/**
 * The native Spoolman tags of a spool, normalised. Empty for a Spoolman that
 * does not know native tags, whose records carry no `tags` at all.
 *
 * @param {object|null} spool - a Spoolman spool
 * @returns {{uid: string, format: string|null}[]}
 */
export function nativeTags(spool) {
    if (!Array.isArray(spool?.tags)) return [];
    return spool.tags
        .map(tag => ({
            uid: normalizeTagUid(tag?.uid),
            format: typeof tag?.format === "string" ? tag.format.toLowerCase() : null,
        }))
        .filter(tag => tag.uid);
}

/** Whether one of the spool's native tags is this `tray_uuid`. */
export function hasNativeTag(spool, trayUuid) {
    const uid = normalizeTagUid(trayUuid);
    return !!uid && nativeTags(spool).some(tag => tag.uid === uid);
}

/** Whether the spool's `extra.tag` is this `tray_uuid`. */
export function hasLegacyTag(spool, trayUuid) {
    const uid = normalizeTagUid(trayUuid);
    return !!uid && normalizeTagUid(spoolTag(spool)) === uid;
}

/**
 * Whether a spool is the one behind this `tray_uuid`, by its native tags or by
 * `extra.tag`.
 *
 * For one record alone. A lookup across a list goes through
 * `findSpoolByTrayUuid()`, because the two sources can name different spools
 * and only a look at the whole list can tell.
 */
export function spoolMatchesTrayUuid(spool, trayUuid) {
    return hasNativeTag(spool, trayUuid) || hasLegacyTag(spool, trayUuid);
}

/**
 * The spool in `list` behind this `tray_uuid`, or null.
 *
 * A native tag wins over `extra.tag`. Spoolman guarantees that a native tag
 * sits on one spool only, while `extra.tag` is free text that two records can
 * carry at once, so where the two disagree the native one is the fact and the
 * other the leftover. `extra.tag` still answers on its own for every spool
 * that was linked before native tags existed and has not been migrated.
 *
 * @param {object[]} list - Spoolman spools
 * @param {string} trayUuid - the slot's `tray_uuid`
 * @returns {object|null}
 */
export function findSpoolByTrayUuid(list, trayUuid) {
    if (!normalizeTagUid(trayUuid)) return null;
    const spools = list || [];
    return spools.find(spool => hasNativeTag(spool, trayUuid))
        || spools.find(spool => hasLegacyTag(spool, trayUuid))
        || null;
}

/** The shape of a `tray_uuid` once normalised: 32 hexadecimal characters. */
const TRAY_UUID = /^[0-9A-F]{32}$/;

/**
 * Whether a native tag is a `tray_uuid` link, the kind this service writes.
 *
 * The format alone does not say so. A reader held against a Bambu Lab spool
 * sees the UID of the chip, eight or sixteen characters, never the `tray_uuid`
 * stored on it, and a tool that registers that UID calls it "bambu" as well.
 * Such a tag belongs to that tool: counting it as a link here kept the spool
 * from being merged with its own slot, and replacing it on a merge deleted
 * somebody else's tag. The price is the eight character tag of an old AMS,
 * which has the shape of a chip UID and is therefore left alone too.
 *
 * @param {{uid: string, format: string|null}} tag - one entry of `nativeTags()`
 * @returns {boolean}
 */
export function isTrayUuidTag(tag) {
    return tag?.format === BAMBU_TAG_FORMAT && TRAY_UUID.test(tag.uid ?? "");
}

/**
 * Whether a spool is linked to a Bambu Lab chip already, the old way or the
 * new one.
 *
 * Any other native tag does not count, see `isTrayUuidTag()`: an NFC sticker
 * somebody put on the spool for a reader of their own says nothing about which
 * chip is inside, and such a spool is exactly the one that still has to be
 * merged with its slot.
 */
export function hasBambuTag(spool) {
    return !!normalizeTagUid(spoolTag(spool))
        || nativeTags(spool).some(isTrayUuidTag);
}

/**
 * What a migration of `extra.tag` to native tags has to do, without doing it.
 *
 * `pending` are the spools whose `extra.tag` is not among their native tags
 * yet. `conflicts` are the ones that cannot be migrated, because Spoolman
 * allows a tag on one record only: the tag is already native on another spool,
 * or an earlier spool in the list carries the same `extra.tag`. Of two such
 * duplicates the one that is not archived goes first, it is the one in use.
 *
 * `migrated` also counts a spool that carries its tag natively and nothing in
 * `extra.tag`, which is what a spool looks like once the extra field is no
 * longer written or was cleared. Without it a fully cleaned up Spoolman would
 * read as one that holds no tagged spool at all.
 *
 * `redundant` are the spools whose `extra.tag` repeats one of their own native
 * tags, see `planTagCleanup()`.
 *
 * @param {object[]} spools - every Spoolman spool, archived ones included
 * @returns {{pending: {id: number, uid: string}[], conflicts: {id: number, uid: string, heldBy: number}[], migrated: number, redundant: {id: number, uid: string}[]}}
 */
export function planTagMigration(spools) {
    const list = [...(spools || [])].sort((a, b) => Number(!!a.archived) - Number(!!b.archived));
    const owner = new Map();
    for (const spool of list) {
        for (const tag of nativeTags(spool)) owner.set(tag.uid, spool.id);
    }

    const pending = [];
    const conflicts = [];
    let migrated = 0;

    for (const spool of list) {
        const uid = normalizeTagUid(spoolTag(spool));
        if (!uid) {
            if (nativeTags(spool).some(isTrayUuidTag)) migrated++;
            continue;
        }

        const heldBy = owner.get(uid);
        if (heldBy === spool.id) {
            migrated++;
        } else if (heldBy !== undefined) {
            conflicts.push({ id: spool.id, uid, heldBy });
        } else {
            owner.set(uid, spool.id);
            pending.push({ id: spool.id, uid });
        }
    }

    return { pending, conflicts, migrated, redundant: planTagCleanup(list) };
}

/**
 * The spools whose `extra.tag` can be cleared without losing anything: the
 * same value is one of the spool's own native tags.
 *
 * Deliberately narrow. A spool that is still pending keeps its extra field,
 * it is the only link it has, and so does one in conflict, where the field is
 * what says which physical spool the record was meant for.
 *
 * @param {object[]} spools - every Spoolman spool, archived ones included
 * @returns {{id: number, uid: string}[]}
 */
export function planTagCleanup(spools) {
    const redundant = [];
    for (const spool of spools || []) {
        const uid = normalizeTagUid(spoolTag(spool));
        if (uid && nativeTags(spool).some(tag => tag.uid === uid)) redundant.push({ id: spool.id, uid });
    }
    return redundant;
}

/**
 * Finds the Spoolman spool already connected to this slot.
 *
 * The connection is the slot's `tray_uuid`, held by a native Spoolman tag or by
 * the `extra.tag` field, which only Bambu Lab spools have. Material and colour must agree as well, so a tag
 * left over from a previous spool cannot resurface as a match. Multi colour
 * filaments compare the whole sorted colour set instead of a single hex.
 *
 * @param {object} amsSpool - a normalised AMS slot
 * @param {object[]} allSpools - the Spoolman spool list
 * @returns {object|null} the connected spool, or null
 */
export function findExistingSpool(amsSpool, allSpools) {
    const amsColors = slotColors(amsSpool);
    const sortedAmsColors = [...amsColors].sort();

    return allSpools.find(spoolmanSpool => {
        const materialMatches = spoolmanSpool.filament.material === amsSpool.tray_sub_brands;
        const tagMatches = spoolMatchesTrayUuid(spoolmanSpool, amsSpool.tray_uuid);

        // One comparison for both shapes. A count that differs is what keeps a
        // multi colour record from matching a single colour slot on its first
        // hex, which is the case the two separate branches here used to cover.
        const spoolColors = filamentColors(spoolmanSpool.filament);
        if (spoolColors.length !== amsColors.length) return false;

        return materialMatches && tagMatches
            && JSON.stringify([...spoolColors].sort()) === JSON.stringify(sortedAmsColors);
    }) || null;
}

/**
 * Finds the SpoolmanDB catalogue entry for a slot, which is what supplies the
 * density, diameter and temperatures needed to create a filament.
 *
 * Catalogue ids are built from the product name, `bambulab_pla_mattecharcoal`
 * or `bambulab_petg_hfblack`, but the AMS names the line in a shape that does
 * not always match. Three transformations are tried in order, from strictest
 * to loosest: lowercase, lowercase with spaces turned into underscores, and
 * finally the first word stripped to letters only. Support material is keyed
 * differently and needs the base material from `tray_type` in the id as well.
 *
 * The colour set must match exactly in every attempt, so a looser material
 * match can never pull in the wrong colour.
 *
 * The loosest attempt matches every line of the material, so it has to choose
 * among them rather than take the first: the catalogue is alphabetical, and a
 * "PLA Basic" spool in black got `bambulab_pla_aeroblack`, Aero Black, because
 * that id sorts before `bambulab_pla_black`. The line the AMS names wins when
 * an id carries its word anywhere ("PLA Sparkle" is "Slate Gray Sparkle" in
 * the catalogue). Otherwise the entry without a line word does, which is how
 * the catalogue writes Basic: "Black" and "Jade White" against "Aero Black"
 * and "Aero White". Which words are lines is read off the catalogue itself
 * rather than kept in a list here: a word that starts the names of two
 * different colours, Aero, Lite, Matte, Silk+, names a line and not a colour.
 * The shortest name breaks what is left, and the catalogue order after that.
 *
 * Before any of that, a slot keeps to its side of the `translucent` flag the
 * catalogue carries. Bambu Lab names its translucent lines "Translucent", and
 * a slot that does not is never matched to a translucent entry while an
 * opaque one of the same colours is there. A white "PETG Basic" spool became
 * PETG "Clear": the catalogue has no Basic line for PETG, "Clear" and "White"
 * are equally long, and "Clear" sorts first (issue #278).
 *
 * @param {object|null} amsSpool - a normalised AMS slot
 * @param {object[]} externalFilaments - the SpoolmanDB catalogue
 * @returns {object|null} the catalogue entry, or null
 */
export function findMatchingExternalFilament(amsSpool, externalFilaments) {
    if (!amsSpool) return null;

    const subBrand = amsSpool.tray_sub_brands || "";
    const transformations = [
        material => material.toLowerCase(),
        material => material.replace(/\s+/g, "_").toLowerCase(),
        material => material.split(" ")[0].replace(/[^A-Za-z]/g, "").toLowerCase(),
    ];
    const loosest = transformations.length - 1;

    const amsColors = JSON.stringify(slotColors(amsSpool).sort());
    const sameColors = filament => {
        const filamentColors = filament.color_hex
            ? [filament.color_hex.toLowerCase()]
            : (filament.color_hexes || []).map(c => c.toLowerCase()).sort();
        return JSON.stringify(filamentColors) === amsColors;
    };

    // The words after the material, as the ids write them: "PLA Basic" gives
    // "basic", "Support for PLA" gives "forpla".
    const line = subBrand.split(" ").slice(1).join("").replace(/[^A-Za-z]/g, "").toLowerCase();
    const translucent = /translucent/i.test(subBrand);

    for (const [attempt, transform] of transformations.entries()) {
        const transformedMaterial = transform(subBrand);
        const prefix = subBrand.toLowerCase().includes("support")
            ? `bambulab_${amsSpool.tray_type.split("-")[0].toLowerCase()}_${transformedMaterial}`
            : `bambulab_${transformedMaterial}`;

        const matching = externalFilaments.filter(filament => filament.id.startsWith(prefix) && sameColors(filament));
        if (!matching.length) continue;

        // A preference, not a filter: an entry of the other side is still
        // better than no entry at all.
        const sameSide = matching.filter(filament => Boolean(filament.translucent) === translucent);
        const candidates = sameSide.length ? sameSide : matching;
        if (attempt < loosest) return candidates[0];

        const named = line && candidates.filter(filament => filament.id.includes(line));
        if (named && named.length) return named[0];

        const lines = lineWords(externalFilaments.filter(filament => filament.id.startsWith(prefix)));
        const plain = candidates.filter(filament => !lines.has(firstWord(filament)));
        return (plain.length ? plain : candidates)
            .reduce((best, filament) => nameLength(filament) < nameLength(best) ? filament : best);
    }
    return null;
}

/** The first word of a catalogue entry's name, falling back to its id. */
function firstWord(filament) {
    return (filament.name ?? filament.id).split(" ")[0];
}

/** The length a catalogue entry's name has, falling back to its id. */
function nameLength(filament) {
    return (filament.name ?? filament.id).length;
}

/**
 * The words that name a line rather than a colour among these catalogue
 * entries: a first word that starts the names of two different colour sets.
 * "Aero" starts Aero Black and Aero White; "Jade" starts Jade White alone.
 *
 * @param {object[]} filaments - the entries of one material
 * @returns {Set<string>} the line words
 */
function lineWords(filaments) {
    const colorsByWord = new Map();
    for (const filament of filaments) {
        const word = firstWord(filament);
        const colors = JSON.stringify(filament.color_hex ? [filament.color_hex.toLowerCase()] : (filament.color_hexes || []).map(c => c.toLowerCase()).sort());
        if (!colorsByWord.has(word)) colorsByWord.set(word, new Set());
        colorsByWord.get(word).add(colors);
    }
    return new Set([...colorsByWord].filter(([, colors]) => colors.size > 1).map(([word]) => word));
}

/**
 * Finds the filament already created in this Spoolman instance for a catalogue
 * entry, matched on `external_id`. A null result means the filament still has
 * to be created before a spool can reference it.
 */
export function findMatchingInternalFilament(externalFilament, internalFilaments) {
    if (!externalFilament) return null;
    return internalFilaments.find(f => f.external_id === externalFilament.id) || null;
}

/**
 * Finds the Spoolman spool that most plausibly is the spool now sitting in
 * this slot, so the two can be merged instead of creating a duplicate.
 *
 * This is the path for users who tracked their spools in Spoolman by hand
 * before connecting this service. Matching is deliberately looser than
 * findExistingSpool, since there is no tag to confirm the guess: material is
 * compared as a substring in either direction, so "PLA" matches "PLA Basic",
 * and a single colour hit is enough for a multi colour filament.
 *
 * A spool qualifies when its weight is within 15 % of what the AMS reports,
 * when it was never used, or when it is empty, and of several the best one in
 * that order is taken. One without a link to another Bambu Lab chip always
 * goes first. The first in the list used to win, which was the oldest: an
 * empty spool that still carried its tag was offered while full ones of the
 * same filament waited for theirs (issue #313).
 *
 * With the "never merge a tagged spool" setting on, a spool that is linked to
 * another chip is skipped outright.
 *
 * @param {object} amsSpool - a normalised AMS slot
 * @param {object[]} allSpools - the Spoolman spool list
 * @returns {object|undefined} the mergeable spool, or undefined
 */
export function findMergeableSpool(amsSpool, allSpools) {
    const amsColors = slotColors(amsSpool);

    const matchingSpools = allSpools.filter(spoolmanSpool => {
        const materialA = (spoolmanSpool.filament?.material || "").toLowerCase();
        const materialB = (amsSpool.tray_sub_brands || "").toLowerCase();
        // Allow partial match to handle naming differences (e.g. "PLA" vs "PLA Basic")
        const materialMatches = materialA === materialB || materialA.includes(materialB) || materialB.includes(materialA);
        if (!materialMatches) return false;

        if (amsColors.length > 1) {
            const multiColorHexes = spoolmanSpool.filament?.multi_color_hexes
                ? spoolmanSpool.filament.multi_color_hexes.split(",").map(h => (h || "").toLowerCase())
                : [];
            return amsColors.some(c => multiColorHexes.includes(c));
        }

        const colorHex = (spoolmanSpool.filament?.color_hex || "").toLowerCase();
        return amsColors.some(c => colorHex === c);
    });

    let best;
    let bestRank = Infinity;
    for (const spool of matchingSpools) {
        const rank = mergeRank(amsSpool, spool);
        if (rank !== null && rank < bestRank) {
            best = spool;
            bestRank = rank;
        }
    }
    return best;
}

/**
 * How well a spool of the right filament fits as a merge candidate, lower is
 * better, or null when it is none. The order is the one `findMergeableSpool()`
 * describes.
 */
function mergeRank(amsSpool, spoolmanSpool) {
    // Only a link to another Bambu Lab chip counts as tagged. A spool
    // carrying NFC stickers for some other reader is still waiting to be
    // merged with its slot, and skipping it creates the duplicate.
    const tagged = hasBambuTag(spoolmanSpool);
    if (settings.NEVER_MERGE_IF_TAG && tagged) return null;

    // Without a remain reading there is nothing to compare the weight
    // against. Treating the missing value as 0 matched every spool that
    // happened to be empty, so the test is skipped instead and the
    // remaining criteria decide on their own.
    const spoolRemainingWeight = amsSpool.remain == null
        ? null
        : (amsSpool.remain / 100) * spoolmanSpool.initial_weight;
    const weightMatches = spoolRemainingWeight !== null &&
        spoolmanSpool.remaining_weight >= spoolRemainingWeight * 0.85 &&
        spoolmanSpool.remaining_weight <= spoolRemainingWeight * 1.15;
    const neverUsed = spoolmanSpool.used_weight === 0 || spoolmanSpool.used_weight == null;

    let rank;
    if (weightMatches) rank = 0;
    else if (spoolmanSpool.remaining_weight === 0) rank = 2;
    else if (neverUsed) rank = 1;
    else return null;

    return tagged ? rank + 3 : rank;
}

/** The native tags of a spool as one comparable string, whatever their order. */
function nativeTagKey(spool) {
    return nativeTags(spool).map(tag => `${tag.uid}|${tag.format ?? ""}`).sort().join(",");
}

/**
 * The merge candidate a slot may still report once its links are known.
 *
 * A candidate is an offer to link the slot to a spool, so it ends where a link
 * begins. The automatic merge is what made this visible: the candidate was
 * found, merged and looked up again within one pass, and the slot then reported
 * the spool it had just been linked to as a spool it could still be merged
 * with, until something else changed the slot. A manual assignment is a link
 * for the same purpose, and the slot offers to remove it rather than to merge.
 *
 * @param {object|null|undefined} candidate - what `findMergeableSpool()` found
 * @param {object} links - whether the slot is linked by tag or by assignment
 * @returns {object|null} the candidate, or null for a linked slot
 */
export function openMergeCandidate(candidate, { connectedViaTag = false, connectedViaMapping = false } = {}) {
    if (connectedViaTag || connectedViaMapping) return null;
    return candidate ?? null;
}

/**
 * Whether the Spoolman side changed in a way that should trigger reprocessing.
 *
 * Only the fields this service reacts to are compared: the tag link in both
 * its forms, the remaining weight and the filament record. A null or non-array baseline counts
 * as changed, which is how the very first pass is forced to process everything.
 *
 * @param {object[]} spools - the current Spoolman spool list
 * @param {object[]|null} lastSpoolData - the previous list, null when unseeded
 * @returns {Promise<boolean>}
 */
export async function haveSpoolDataChanged(spools, lastSpoolData) {
    if (!Array.isArray(spools) || !Array.isArray(lastSpoolData)) return true;
    if (spools.length !== lastSpoolData.length) return true;

    // Compare by spool id rather than array position: Spoolman may return the
    // list in a different order between calls (e.g. sorted by last_used),
    // which would otherwise look like a content change on every PATCH.
    const lastById = new Map(lastSpoolData.map(s => [s.id, s]));

    return !spools.every((spool) => {
        const lastSpool = lastById.get(spool.id);
        if (!spool || !lastSpool) return false;
        return (
            spool?.extra?.tag === lastSpool?.extra?.tag &&
            nativeTagKey(spool) === nativeTagKey(lastSpool) &&
            spool.remaining_weight === lastSpool.remaining_weight &&
            JSON.stringify(spool.filament) === JSON.stringify(lastSpool.filament)
        );
    });
}

/**
 * Whether anything the UI actually displays changed between two versions of a
 * slot, used to suppress redundant SSE broadcasts.
 *
 * Compares what the client is sent, not the runtime objects: `toClientSpool()`
 * already drops everything the firmware reports without the UI showing it, so
 * this needs no key list of its own. That list was the trap it replaces, a new
 * displayed field that nobody added to it never reached the UI on its own.
 *
 * @param {object|undefined} next - the freshly built UI spool
 * @param {object|undefined} prev - the previous one for the same slot
 * @returns {boolean} true when unknown or different, so the caller broadcasts
 */
export function hasSpoolUiChanged(next, prev) {
    if (!next || !prev) return true;
    return JSON.stringify(toClientSpool(next)) !== JSON.stringify(toClientSpool(prev));
}

/**
 * Fallback identity for a filament, used where no tray_info_idx is available.
 *
 * Third party spools report the generic profile or none at all, so the material
 * and the colour are all there is to compare them by.
 */
function materialKey(type, color) {
    return `${type || "?"}|${normColor(color)}`;
}

/**
 * One slot in the shape `matchConsumption()` compares.
 *
 * Takes either a runtime UI spool or the client projection of one, which is
 * what makes the booking and the dashboard ask the same question: the fields
 * read here carry the same meaning in both.
 *
 * @param {object} uiSpool - a runtime UI spool or its `toClientSpool()` result
 * @returns {object} the candidate record
 */
export function consumptionCandidate(uiSpool) {
    const slot = uiSpool.slot || {};
    const idx = orNull(slot.tray_info_idx);
    const color = orNull(slot.tray_color);
    const colors = slotColors(slot);

    return {
        id:     uiSpool.existingSpool?.id ?? null,
        amsId:  uiSpool.amsId,
        mapped: !!uiSpool.connectedViaMapping,
        idx,
        colors,
        key:    idx ? consumptionKey(idx, color, colors) : null,
        matKey: materialKey(orNull(slot.tray_type), color),
    };
}

/**
 * Whether a slot really holds what the slice expected in it.
 *
 * The gate on stage 0 of `matchConsumption()`. A slot label out of the sliced
 * file is where the slicer meant a filament to come from, and the printer is
 * free to have decided otherwise, so it counts only when the profile and the
 * colours agree with what the AMS reports for that slot right now.
 *
 * Colours are compared as sorted sets, not as the single first colour: Bambu
 * Studio and the RFID chip do not have to agree on which colour of a set comes
 * first, and a comparison that depended on that would reject the very spools
 * this is for. A side that reports one colour is compared as one colour, so an
 * older slicer, which carries no colour set at all, simply does not confirm and
 * the later stages take over.
 *
 * @param {object} candidate - a bookable slot
 * @param {object} info - one entry of the consumption map
 * @returns {boolean}
 */
export function slotConfirmsSlice(candidate, info) {
    if (!candidate.idx || candidate.idx !== info.tray_info_idx) return false;

    const sliceColors = (info.colors?.length ? info.colors : [info.color]).map(normColor).filter(Boolean);
    const slotColorSet = candidate.colors.map(normColor).filter(Boolean);
    if (!sliceColors.length || !slotColorSet.length) return false;

    return JSON.stringify([...sliceColors].sort()) === JSON.stringify([...slotColorSet].sort());
}

/**
 * Decides which slot each filament of a sliced print belongs to.
 *
 * The one implementation of that decision. `bookConsumption()` runs it over the
 * spools it may book on, so a slot that is neither tag linked nor assigned
 * cannot take an amount, and the dashboard route runs it over every loaded slot,
 * so a slot nobody can book on still shows what the print needs from it. It used
 * to exist twice, once here and once in the browser, and the two drifted apart:
 * both defects fixed at the end of PR #89 sat in that copy.
 *
 * Slots are matched to slice filaments in four stages, most specific first:
 *   0. the slot named for the filament: the printer reports which slot each of
 *      them is running from, and where it does not, the position in the
 *      slicer's list is the estimate. It is the one stage that can tell two
 *      identical spools apart, because nothing else can: they differ in nothing
 *      but where they sit
 *   1. tray_info_idx + colours: the filament identity, which separates e.g.
 *      PLA Black from PLA Jade White despite a shared profile, and a gradient
 *      spool from the plain spool it shares both a profile and a first colour
 *      with
 *   2. material type + colour: for 3rd party spools, which report no usable
 *      tray_info_idx
 *   3. tray_info_idx alone: the colours did not line up, and the profile
 *      identifies one filament of this print, so there is nothing else it
 *      could belong to
 *
 * The two sources of that slot are trusted differently, which is the whole of
 * stage 0. What the printer reports is taken as it stands. What the list order
 * estimates has to be confirmed by `slotConfirmsSlice()`, because an unconfirmed
 * guess would book a real amount onto a real spool the print never touched.
 * When it does not confirm, the stages below decide as they did before stage 0
 * existed.
 *
 * Confirming what the printer reports would be wrong, and was: a print
 * configured to take a filament from a slot holding a different colour than the
 * sliced one is not a mistake to correct, it is the substitution the whole field
 * exists to report. Checking it against the sliced colour rejected the one
 * answer that was right and fell through to the colour stages, which found the
 * spool that was sliced instead of the spool that would have been consumed.
 *
 * The last stage speaks only where the profile identifies a single filament of
 * the print. Bambu Studio slices PLA Basic black and PLA Basic white as the
 * same GFA00, so with only the black spool loaded the white filament reached it
 * on the profile alone and its grams were booked onto a spool that never
 * printed it. Where the profile says nothing, the filament stays unplaced and
 * the log asks for an assignment, which is the honest answer.
 *
 * A slot the printer named for one filament is off limits to every other one.
 * The fallback stages compare colours, and a print running from remapped slots
 * has two of them agreeing on a colour: the slot being consumed and the slot
 * that merely holds what the file was sliced with. Without this the second one
 * claimed the same amount, which the dashboard showed on both rows and the
 * booking would have written onto the wrong spool.
 *
 * A filament whose slot the printer named never reaches the fallback stages.
 * They exist for prints where nobody says where a filament came from. Where
 * the printer says it, a slot without a bookable spool is an answer, not a gap
 * to fill: issue #273 printed white from an unassigned A3 while an identical
 * white spool sat assigned in A1, and the colour stage booked the grams onto
 * A1, a spool the print never touched. The filament now stays unplaced and the
 * summary asks for an assignment.
 *
 * Within a stage, manually assigned spools win over tag connected ones: an
 * assignment is the user explicitly resolving what the automatic match cannot,
 * namely two connected spools identical in both profile and colour.
 *
 * @param {object[]} entries - the consumption entries, after resolveSliceSlots()
 * @param {object[]} candidates - slots from consumptionCandidate()
 * @returns {Map<object, object[]>} every entry to its matching candidates, best
 *   stage first and possibly empty. More than one means they are truly
 *   indistinguishable; the caller decides what to do about it.
 */
export function matchConsumption(entries, candidates) {
    const claimed = new Set(
        entries.filter(entry => entry.amsIdFromPrinter && entry.amsId).map(entry => entry.amsId),
    );
    const unclaimed = candidates.filter(candidate => !claimed.has(candidate.amsId));

    // How many filaments of this print carry each profile, for the last stage.
    const perProfile = {};
    for (const entry of entries) {
        if (entry.tray_info_idx) perProfile[entry.tray_info_idx] = (perProfile[entry.tray_info_idx] ?? 0) + 1;
    }

    const result = new Map();

    for (const info of entries) {
        const wantedKey    = consumptionKey(info.tray_info_idx, info.color, info.colors);
        const wantedMatKey = materialKey(info.type, info.color);

        const reported = info.amsIdFromPrinter && !!info.amsId;
        const stages = [
            [candidates, c => !!info.amsId && c.amsId === info.amsId && (info.amsIdFromPrinter || slotConfirmsSlice(c, info))],
            [unclaimed,  c => c.key === wantedKey],
            [unclaimed,  c => c.matKey === wantedMatKey],
            [unclaimed,  c => c.idx && c.idx === info.tray_info_idx && perProfile[info.tray_info_idx] === 1],
        ];

        let matches = [];
        // A slot the printer named is the only one the filament can come from
        // (issue #273), so the colour stages are never asked for it.
        for (const [pool, predicate] of reported ? stages.slice(0, 1) : stages) {
            matches = pool.filter(predicate);
            if (matches.length) break;
        }

        const mapped = matches.filter(c => c.mapped);
        result.set(info, mapped.length ? mapped : matches);
    }

    return result;
}

/**
 * The filaments of a print that take turns on one external spool holder, by
 * their index in the sliced file.
 *
 * Bambu Studio's "Use Multicolor with External" sends every filament of a plate
 * to the holder, and the printer stops at each change for the spool to be
 * swapped by hand. Traced on a P2S on 2026-10-08 (issue #233): `print.mapping`
 * read 0xFF00 for all four filaments, the change came as print error 07FFC030
 * with `gcode_state` staying RUNNING, and the holder went on reporting the first
 * spool for the whole print. Nothing the printer sends says which spool was
 * loaded, and its screen offers no way to say it during the print, so the
 * spool assigned to the holder names one of them at most and the user has to
 * name the others.
 *
 * Only a holder the printer itself named for two or more filaments counts. An
 * AMS slot named twice is one spool printing two project filaments, which the
 * slot assignment already books correctly, and a list order estimate is not
 * evidence of anything.
 *
 * @param {object[]} entries - the consumption entries, after resolveSliceSlots()
 * @returns {Set<number>} the indices of the filaments that need a spool each
 */
export function holderSwapIndices(entries) {
    const byHolder = {};
    for (const entry of entries) {
        if (!entry.amsIdFromPrinter || !isExternalSlot(entry.amsId)) continue;
        (byHolder[entry.amsId] ||= new Set()).add(entry.index);
    }
    return new Set(Object.values(byHolder).filter(indices => indices.size > 1).flatMap(indices => [...indices]));
}

/**
 * A finite number from one of the string fields the AMS reports, or null.
 *
 * Every environment value arrives as a string, and an unsupported reading
 * arrives as an empty string, a placeholder or a missing field. `Number("")` is
 * 0, which would turn "this AMS has no sensor" into a real measurement, so the
 * empty string is rejected before the conversion.
 *
 * @param {*} value - the raw field
 * @returns {number|null} the number, or null when there is no reading
 */
function amsNumber(value) {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

/**
 * The environment readings of every AMS unit, for the dashboard header.
 *
 * What a unit reports depends on which AMS it is, and the differences are the
 * whole reason this is one function rather than four field reads:
 *
 *   - AMS 2 Pro and AMS HT carry a real sensor and a dryer. They report
 *     `humidity` as a level, `humidity_raw` as percent relative humidity,
 *     `temp` in °C, `dry_time` as the minutes of drying left and `dry_setting`
 *     as what was set for it.
 *   - The original AMS on older firmware reports `humidity` and nothing else
 *     usable: no `humidity_raw`, no drying fields, and `temp` is the literal
 *     "0.0", which is the absence of a sensor rather than a freezing AMS. A
 *     temperature of zero or below is therefore dropped. On current firmware
 *     the same unit reports a percentage, a temperature and `dry_time` 0, read
 *     off a P1S and an X1E on 2026-09-07, so the fields no longer say which
 *     unit sent them. What does is the printer's `get_version` answer, see
 *     `amsModelsFromVersion()`, and the model rides along in `model`.
 *   - The AMS Lite reports the same two fields as the original AMS, a level and
 *     a "0.0" temperature, although it has no sensor at all: the level observed
 *     on one (issue #4) is a constant 5. There is nothing in the payload that
 *     separates that from an original AMS whose air really is that humid, so
 *     the level is shown for both and the dashboard says where it comes from.
 *   - A unit that reports none of it is left out entirely, so the dashboard
 *     shows no empty header. The external spool holder is the case that
 *     reaches this. A unit the printer named in `get_version` stays, without
 *     readings: the AMS 3H of an H3C reports its humidity and temperature per
 *     drying zone in `zone_info` and nothing for the unit (issue #262). Its
 *     entry carries the zones in `zones`, see `amsZones()`, and its drying
 *     state comes from the zone with the heater.
 *
 * `humidity` is a level from 1 (driest) to 5. An AMS HT was observed reporting
 * level "0" alongside a valid 24% reading, so 0 is treated as "no level yet"
 * and only the percentage is shown for it.
 *
 * The external spool holder passes through here as well, since it is appended
 * to the unit list before processing. It reports no environment data and drops
 * out with the units that have no sensor.
 *
 * @param {object[]} amsArray - `print.ams.ams`, or the processed unit list
 * @param {object} [models] - what `amsModelsFromVersion()` read, by unit label
 * @returns {object[]} one entry per unit that reports anything, in input order
 */
export function extractAmsEnvironment(amsArray, models = {}) {
    if (!Array.isArray(amsArray)) return [];

    return amsArray.map(unit => {
        const zones = amsZones(unit);
        // A unit with drying zones reports its dryer in the zone that has one
        const dryerZone = zones ? unit.zone_info.find(zone => isDryerZone(zone)) ?? null : null;
        const dryingSource = zones ? dryerZone ?? {} : unit;
        const { humidity, humidityPercent, temperature } = amsReadings(unit);
        const dryTime = amsNumber(dryingSource?.dry_time);
        const setting = dryingSource?.dry_setting || null;

        const amsId = convertAMSandSlot(unit?.id, null);
        const model = models?.[amsId]?.model ?? null;

        // Whether the unit has a dryer is a fact about the model, and the model
        // is what get_version says. Until that answer is in, the presence of
        // the field is all there is to go on, and it is wrong for an original
        // AMS on current firmware: an X1E's AMS08 sent `dry_time: 0` in every
        // one of 15,280 reports of a trace read on 2026-09-08. A unit that
        // cannot dry gets no drying section at all, rather than one reading
        // "not drying", which would claim it could.
        const canDry = modelCanDry(model) ?? (dryTime !== null || !!setting);
        const settingTemp = amsNumber(setting?.dry_temperature);
        const settingDuration = amsNumber(setting?.dry_duration);
        // What the cycle is doing, from the zone with the heater or, on a unit
        // without zones, from the unit's own info. A unit that reports no info
        // has the countdown alone, and a running one is all "active" can mean.
        const read = canDry ? dryState(dryingSource) : null;
        // Studio reads the bits only on a printer that can start a cycle from
        // afar, which nothing in a report says. Where they read "off" while
        // the countdown runs they say nothing, and the countdown decides as it
        // always did, so no printer loses a cycle it used to show.
        const state = read && !(read.status === "off" && (dryTime ?? 0) > 0) ? read : null;

        return {
            amsId,
            model,
            humidity,
            humidityPercent,
            temperature,
            ...(zones ? { zones } : {}),
            drying: canDry ? {
                active: state ? state.status !== "off" : (dryTime ?? 0) > 0,
                status: state?.status ?? null,
                phase: state?.phase ?? null,
                // Only a unit with drying zones dries some of its slots
                ...(zones ? { slots: zones.find(zone => zone.dryer)?.slots ?? [] } : {}),
                remainingMinutes: dryTime !== null && dryTime > 0 ? dryTime : null,
                // Both are -1 while nothing is set, which is not a temperature
                // and not a duration.
                targetTemp: settingTemp !== null && settingTemp > 0 ? settingTemp : null,
                durationHours: settingDuration !== null && settingDuration > 0 ? settingDuration : null,
                filament: setting?.dry_filament || null,
            } : null,
        };
    }).filter(entry =>
        entry.model !== null ||
        entry.zones?.length > 0 ||
        entry.humidity !== null ||
        entry.humidityPercent !== null ||
        entry.temperature !== null ||
        entry.drying !== null
    );
}

/**
 * Humidity and temperature as a unit or a drying zone reports them.
 *
 * `humidity` is a level from 1 (driest) to 5. An AMS HT was observed reporting
 * level "0" alongside a valid 24% reading, so 0 is treated as "no level yet".
 * A temperature of 0 is what a unit without a sensor sends.
 *
 * @param {object} source - a unit of `print.ams.ams` or an entry of its `zone_info`
 * @returns {{humidity: number|null, humidityPercent: number|null, temperature: number|null}}
 */
function amsReadings(source) {
    const level = amsNumber(source?.humidity);
    const percent = amsNumber(source?.humidity_raw);
    const temperature = amsNumber(source?.temp);
    return {
        humidity: level !== null && level >= 1 && level <= 5 ? level : null,
        humidityPercent: percent !== null && percent > 0 && percent <= 100 ? percent : null,
        temperature: temperature !== null && temperature > 0 ? temperature : null,
    };
}

/**
 * Whether a drying zone is the one with the heater.
 *
 * Bambu Studio's rule, `DevAmsZone::SupportDrying()` in
 * `src/slic3r/GUI/DeviceCore/DevFilaSystem.h`: a zone of two slots dries, any
 * other does not. The AMS 3H of an H3C dries in slots 6 and 8 and reports them
 * as zone 0 with `zone_slots` [5, 7] (issue #262), which ha-bambulab keys on
 * instead; the slot count is what the vendor's own client reads, and it does
 * not depend on the order the firmware numbers its zones in.
 */
function isDryerZone(zone) {
    return Array.isArray(zone?.zone_slots) && zone.zone_slots.length === 2;
}

/**
 * The drying states a zone reports, by the number in bits 4 to 7 of its
 * `info`, as Bambu Studio's `DevAms::DryStatus` names them.
 */
const DRY_STATUSES = ["off", "checking", "drying", "cooling", "stopping", "error", "heatOutOfControl", "testing"];

/** The two phases of a drying cycle, bits 22 to 23 of the same field. */
const DRY_PHASES = [null, "heating", "dehumidify"];

/**
 * `count` bits of a hex string from bit `start`, the way Bambu Studio's
 * `DevUtil::get_flag_bits()` reads the `info` fields. Done with arithmetic
 * rather than shifts: the value is wider than the 32 bits a JavaScript shift
 * works on ("240402026" is 36 bits).
 *
 * @returns {number|null} the bits, null where the field is no hex number
 */
function flagBits(hex, start, count) {
    if (typeof hex !== "string" || !/^[0-9a-fA-F]+$/.test(hex)) return null;
    const value = Number.parseInt(hex, 16);
    if (!Number.isSafeInteger(value)) return null;
    return Math.floor(value / 2 ** start) % 2 ** count;
}

/**
 * What an `info` field says about a drying cycle, null where there is none.
 *
 * Read the way Bambu Studio reads it (`DevFilaSystemParser`): the state in
 * bits 4 to 7, the phase in bits 22 to 23, from a zone of the AMS 3H and from
 * the unit itself on an AMS 2 Pro or an AMS HT. Undocumented by Bambu Lab, so
 * the vendor's client is the reference, and the fixtures agree with it: the
 * one AMS 2 Pro reporting a running cycle (`x1c-multi-ams`, unit 2, 583
 * minutes left) has "142023", state 2, drying, and every unit at rest reads 0.
 * The callers ask only for a unit that can dry; Studio also reads the bits
 * only where drying is something the unit does.
 *
 * @param {object} source - an entry of `zone_info`, or a unit of `print.ams.ams`
 * @returns {{status: string, phase: string|null}|null}
 */
function dryState(source) {
    const status = flagBits(source?.info, 4, 4);
    if (status === null) return null;
    return {
        status: DRY_STATUSES[status] ?? "unknown",
        phase: DRY_PHASES[flagBits(source.info, 22, 2)] ?? null,
    };
}

/**
 * The drying zones of a unit, null for a unit that reports none.
 *
 * The AMS 3H reports humidity and temperature per zone rather than for the
 * unit: the seven ordinary slots share one compartment and the two drying
 * slots have their own. Neither stands for the whole unit, so the unit's own
 * readings stay empty and the zones carry them, each with the slots it holds,
 * the zone with the heater last, the way Bambu Studio draws them.
 *
 * @param {object} unit - an entry of `print.ams.ams`
 * @returns {object[]|null} `{ slots, dryer, humidity, humidityPercent, temperature }` per zone
 */
function amsZones(unit) {
    if (!Array.isArray(unit?.zone_info) || !unit.zone_info.length) return null;

    return unit.zone_info
        .filter(zone => zone && typeof zone === "object")
        .map(zone => ({
            slots: (Array.isArray(zone.zone_slots) ? zone.zone_slots : [])
                .map(slot => convertAMSandSlot(unit.id, slot))
                .filter(label => label !== "Z"),
            dryer: isDryerZone(zone),
            ...amsReadings(zone),
        }))
        .sort((a, b) => Number(a.dryer) - Number(b.dryer));
}

/**
 * Whether a unit of this model has a dryer: true for an AMS 2 Pro, an AMS HT
 * and the AMS 3H, which dries in two of its slots, false for the original AMS and the AMS Lite, null while the model is not
 * known, which leaves the decision to the report.
 *
 * @param {string|null} model - as `amsModelsFromVersion()` names it
 * @returns {boolean|null}
 */
export function modelCanDry(model) {
    if (model === "AMS 2 Pro" || model === "AMS HT" || model === "AMS 3H") return true;
    if (model === "AMS" || model === "AMS Lite") return false;
    return null;
}

/**
 * The AMS units as the printer names them, read off its `get_version` answer.
 *
 * Nothing in a status report says which AMS a unit is: an original AMS on
 * current firmware sends the same humidity, temperature and drying fields as
 * an AMS 2 Pro, so the dashboard used to call every unit with a `dry_time` a
 * 2 Pro, which is what an X1E and a P1S with an original AMS showed. The
 * printer does know, and says so when asked with
 * `{"info":{"command":"get_version"}}`: the answer lists every module with a
 * name whose prefix is the unit's family and whose number is the unit id.
 *
 * The prefixes are the ones ha-bambulab keys on (`pybambu/models.py`,
 * `AMSList.info_update`), two of them confirmed here on real answers:
 *
 *   - `ams/`     the original AMS, `hw_ver` "AMS08", `product_name` "AMS (1)"
 *                on a P1S and an X1E
 *   - `ams_f1/`  the AMS Lite, `hw_ver` "AMS_F102" in ha-bambulab's sample
 *   - `n3f/`     the AMS 2 Pro
 *   - `n3s/`     the AMS HT, with the unit id 128 and up
 *   - `n10a`     the AMS 3H of an H3C, unit 32, `product_name` "AMS 3H" in
 *                ha-bambulab's H3C payload. This one carries no number in its
 *                name: the unit id is the module's own `id` field
 *   - `n11a`     the AMS 3P of a P3C, unit 33 with seven slots. Its module id
 *                is also read from the module's `id` field
 *
 * A module with another prefix (`ota`, `mc`, `th`, `esp32` and so on) is the
 * printer itself and is left out. A unit id the labels cannot name is left out
 * too, rather than filed under "Z".
 *
 * @param {object[]} modules - `info.module` of the answer
 * @returns {object} by unit label: `{ model, hardware, firmware }`
 */
export function amsModelsFromVersion(modules) {
    const FAMILIES = [
        ["ams_f1/", "AMS Lite"],
        ["ams/", "AMS"],
        ["n3f/", "AMS 2 Pro"],
        ["n3s/", "AMS HT"],
        ["n10a", "AMS 3H"],
        ["n11a", "AMS 3P"],
    ];
    const models = {};
    if (!Array.isArray(modules)) return models;

    for (const module of modules) {
        const name = typeof module?.name === "string" ? module.name : "";
        const family = FAMILIES.find(([prefix]) => prefix.endsWith("/") ? name.startsWith(prefix) : (name === prefix || name.startsWith(`${prefix}/`)));
        if (!family) continue;

        const suffix = name.slice(family[0].length).replace(/^\//, "");
        const id = Number(suffix === "" ? module.id ?? NaN : suffix);
        if (!Number.isInteger(id)) continue;
        const amsId = convertAMSandSlot(id, null);
        if (amsId === "Z") continue;

        models[amsId] = {
            model: family[1],
            hardware: typeof module.hw_ver === "string" && module.hw_ver ? module.hw_ver : null,
            firmware: typeof module.sw_ver === "string" && module.sw_ver ? module.sw_ver : null,
        };
    }

    return models;
}
