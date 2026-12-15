import { settings } from "./settings.js";
import { state } from "./state.js";
import { printers } from "./printers.js";
import {
    patchSpoolLocation,
    getSpoolmanSpool,
    getSpoolmanLocations,
    getSpoolmanSavedLocations,
    STORAGE_LOCATION_FIELD,
} from "./spoolman.js";
import { DEFAULT_LOCATION_FORMAT, matchesLocationFormat, readsAsSlotLocation, slotLocation as buildSlotLocation } from "../public/shared.js";

/**
 * The Spoolman location of a spool sitting in an AMS slot.
 *
 * Everything that writes a location goes through this, so the string the
 * service writes and the one the "new spool" dialog suggests cannot drift
 * apart. Both build it with `slotLocation()` from `public/shared.js`, from the
 * `LOCATION_FORMAT` setting.
 *
 * @param {string} printerName - the printer's display name
 * @param {string} amsId - slot label, e.g. "A1", "HT-A" or "External"
 * @returns {string} the location to store in Spoolman
 */
export function slotLocation(printerName, amsId) {
    return buildSlotLocation(settings.LOCATION_FORMAT, printerName, amsId);
}

/**
 * Whether a stored location was written by this service for this printer.
 *
 * The clearing paths used to patch an empty string onto any spool that left a
 * slot, which wiped locations the user had set by hand ("Shelf A") for no
 * reason other than the spool having been in an AMS once. A location is only
 * ours to clear when it fits the template with this printer's name in it, so
 * anything else survives.
 *
 * The slot part is not checked: a spool moved from A1 to A2 carries
 * `Printer - A1` until the new slot is written, and that is still ours.
 *
 * The default template counts as well, whatever the setting says. It was the
 * only format before the setting existed, so every installation carries
 * locations written with it, and a spool taken out after the template was
 * changed would otherwise keep its old location for good.
 *
 * @param {string|null|undefined} location - the spool's current location
 * @param {string} printerName - the printer whose slot released the spool
 * @param {string|null} [format] - the template to test, the current one by default
 * @returns {boolean} whether the location may be cleared
 */
export function ownsLocation(location, printerName, format = settings.LOCATION_FORMAT) {
    return matchesLocationFormat(location, format, printerName)
        || matchesLocationFormat(location, DEFAULT_LOCATION_FORMAT, printerName);
}

/** The names of every configured printer, the ones whose slot locations are ours. */
function printerNames() {
    return printers.map(printer => printer.name);
}

/**
 * Whether a location reads as a slot location of any of these printers.
 *
 * Checked against all of them, not only the printer at hand: a spool moved
 * straight from one printer's AMS into another's still carries the first
 * one's slot, and that is no place to keep a spool or to send it back to.
 *
 * @param {string|null|undefined} location
 * @param {string[]} names - the printer names
 * @param {string|null} [format] - the template to test, the current one by default
 * @returns {boolean}
 */
export function ownedByAnyPrinter(location, names, format = settings.LOCATION_FORMAT) {
    return names.some(name => ownsLocation(location, name, format));
}

/**
 * Whether a location reads as a slot location of some printer, configured
 * here or not, under the current template or the default one.
 *
 * What is offered and remembered as a storage place is held to this, not to
 * the configured printers alone: a Spoolman shared with a second installation
 * carries that one's slot locations ("P2S - A1"), and they were offered as
 * shelves and remembered as the place a spool came from.
 *
 * @param {string|null|undefined} location
 * @returns {boolean}
 */
export function isAnySlotLocation(location) {
    return readsAsSlotLocation(location, settings.LOCATION_FORMAT)
        || readsAsSlotLocation(location, DEFAULT_LOCATION_FORMAT);
}

/**
 * The storage location a spool remembers, from its extra field.
 *
 * Spoolman stores a text extra field JSON encoded, so `"Shelf A"` arrives
 * with its quotes. A value that does not decode is taken as it is: the field
 * can be edited by hand in Spoolman, and what a person typed there is meant.
 *
 * @param {object|null} spool - the Spoolman spool
 * @returns {string|null} the location, or null when none is remembered
 */
export function rememberedStorageLocation(spool) {
    const raw = spool?.extra?.[STORAGE_LOCATION_FIELD];
    if (typeof raw !== "string" || raw === "") return null;

    let value = raw;
    try {
        const decoded = JSON.parse(raw);
        if (typeof decoded === "string") value = decoded;
    } catch {
        // Typed by hand without the quotes Spoolman adds itself
    }
    value = value.trim();
    return value || null;
}

/**
 * Which location to remember as the spool's storage place when it is loaded,
 * if any (issue #304).
 *
 * Only a location the user gave the spool counts. A slot location of any
 * printer, also one this service does not know, says nothing about a shelf,
 * see `isAnySlotLocation()`, and the configured default
 * for unloaded spools is where a spool without a place of its own ends up, so
 * remembering it would pin the spool there after the default was changed.
 * An empty location keeps what is remembered: a spool whose location was
 * cleared in Spoolman did not move to nowhere.
 *
 * @param {object|null} spool - the Spoolman spool as it is before the claim
 * @returns {string|null} the location to remember, or null to leave the field alone
 */
export function storageLocationToRemember(spool) {
    const location = spool?.location?.trim();
    if (!location) return null;
    if (isAnySlotLocation(location)) return null;
    if (location === settings.UNLOADED_LOCATION?.trim()) return null;
    if (location === rememberedStorageLocation(spool)) return null;
    return location;
}

/**
 * Where a spool goes when it leaves a slot (issue #304).
 *
 * Its own storage location first, then the configured default, then nowhere,
 * which is what the service always did. Either of the first two is skipped
 * when it reads as a slot location of a printer: written there, it would be
 * taken for ours on the next look and cleared or overwritten again. The
 * settings route refuses such a default, but a printer added or renamed later
 * can still make one collide. A remembered location is held to slot locations
 * of any printer, see `isAnySlotLocation()`, because one remembered before
 * that rule may be a slot of another installation's printer.
 *
 * @param {object|null} spool - the Spoolman spool that left the slot
 * @param {string[]} names - the names of every configured printer
 * @returns {{location: string, source: "storage"|"default"|"none", collision: string|null}}
 *   the location to write, where it came from, and a configured value that
 *   had to be skipped, for the log
 */
export function releaseTarget(spool, names) {
    let collision = null;

    const remembered = rememberedStorageLocation(spool);
    if (remembered) {
        if (!isAnySlotLocation(remembered)) return { location: remembered, source: "storage", collision };
        collision = remembered;
    }

    const fallback = settings.UNLOADED_LOCATION?.trim();
    if (fallback) {
        if (!ownedByAnyPrinter(fallback, names)) return { location: fallback, source: "default", collision };
        collision = fallback;
    }

    return { location: "", source: "none", collision };
}

/**
 * The printer whose slot locations a default location for unloaded spools
 * would be mistaken for, or null when it is safe.
 *
 * With the default template `{printer} - {slot}` a shelf called
 * "H3C - Shelf" reads as slot "Shelf" of a printer named H3C, and with
 * `{printer}` alone the printer's name itself is a slot location. Such a
 * default would be cleared again by the next release, so it is refused.
 *
 * @param {string|null} location - the default to check
 * @param {string|null} format - the location template it has to live with
 * @param {string[]} names - the names of every configured printer
 * @returns {string|null}
 */
export function unloadedLocationConflict(location, format, names) {
    const value = location?.trim();
    if (!value) return null;
    return names.find(name => ownsLocation(value, name, format)) ?? null;
}

/** `unloadedLocationConflict()` against the printers configured right now. */
export function currentUnloadedLocationConflict(location, format) {
    return unloadedLocationConflict(location, format, printerNames());
}

/**
 * The locations a spool can be stored at, for the suggestions next to the
 * default location field and in the create spool dialog.
 *
 * Spoolman answers the locations its spools carry, ours among them, and keeps
 * the empty ones, dashboard cards or shelves of the previous client, in its
 * settings, see `getSpoolmanSavedLocations()`.
 * Both are merged, and every slot location is left out, also the ones of a
 * printer this service does not know, see `isAnySlotLocation()`: it is no
 * place to put a spool down.
 *
 * @param {string[]} spoolLocations - what `/api/v1/location` answered
 * @param {string[]} settingLocations - the empty ones from Spoolman's settings
 * @returns {string[]} sorted, without duplicates
 */
export function storageLocationChoices(spoolLocations, settingLocations) {
    const merged = [...(spoolLocations || []), ...(settingLocations || [])]
        .filter(entry => typeof entry === "string")
        .map(entry => entry.trim())
        .filter(entry => entry && !isAnySlotLocation(entry));
    return [...new Set(merged)].sort((a, b) => a.localeCompare(b));
}

/**
 * Reads the storage locations from Spoolman, see `storageLocationChoices()`.
 * Rethrows when the spool locations cannot be read; the setting is optional.
 *
 * @returns {Promise<string[]>}
 */
export async function fetchStorageLocations() {
    const [spoolLocations, settingLocations] = await Promise.all([
        getSpoolmanLocations(),
        getSpoolmanSavedLocations(),
    ]);
    return storageLocationChoices(spoolLocations, settingLocations);
}

/**
 * Writes a slot's location onto a spool, unless it already says that.
 *
 * Skipping the equal case matters: this is called from every AMS update, and
 * Spoolman would otherwise see a PATCH per slot per update for a shelf full of
 * spools that never moved.
 *
 * A location the user had given the spool is remembered in its storage
 * location extra field in the same write, see `storageLocationToRemember()`,
 * so `releaseSlotLocation()` can put the spool back there. Only while the
 * field exists in Spoolman: a PATCH naming an extra field Spoolman does not
 * know is refused as a whole, and the slot location with it.
 *
 * Failures are logged and swallowed. A location is a convenience, and losing
 * it must not abort the slot processing that carries the weights.
 *
 * @param {object} printer - the printer runtime object
 * @param {string} amsId - slot label
 * @param {object|null} spool - the Spoolman spool now in the slot
 * @returns {Promise<boolean>} whether a write happened
 */
export async function claimSlotLocation(printer, amsId, spool) {
    if (!settings.SET_LOCATION || !spool?.id) return false;

    const target = slotLocation(printer.name, amsId);
    if (spool.location === target) return false;

    const remember = state.storageLocationField === true
        ? storageLocationToRemember(spool)
        : null;
    const extra = remember ? { [STORAGE_LOCATION_FIELD]: JSON.stringify(remember) } : null;

    try {
        await patchSpoolLocation(spool.id, target, extra);
        // The record the caller holds is reused for the rest of this update and
        // cached as `printer.spoolData`, so it has to carry what was written.
        spool.location = target;
        if (extra) spool.extra = { ...spool.extra, ...extra };
        console.log(printer.name, printer.logFilePath, remember
            ? `    Set location "${target}" for Spool-ID ${spool.id}, remembered "${remember}" as its storage location`
            : `    Set location "${target}" for Spool-ID ${spool.id}`);
        return true;
    } catch (err) {
        console.error(printer.name, printer.logFilePath, `    Failed to set location for Spool-ID ${spool.id}:`, err.message);
        return false;
    }
}

/**
 * Moves a spool that left a slot of this printer out of the slot location:
 * back to its storage location, else to the default for unloaded spools, else
 * to none, see `releaseTarget()`.
 *
 * A spool whose location points somewhere else is left alone, see
 * `ownsLocation()`.
 *
 * @param {object} printer - the printer runtime object
 * @param {object|null} spool - the Spoolman spool that left the slot
 * @returns {Promise<boolean>} whether a write happened
 */
export async function releaseSlotLocation(printer, spool) {
    if (!settings.SET_LOCATION || !spool?.id) return false;
    if (!ownsLocation(spool.location, printer.name)) return false;

    const { location, source, collision } = releaseTarget(spool, printerNames());
    if (collision) {
        console.error(printer.name, printer.logFilePath,
            `    Not moving Spool-ID ${spool.id} to "${collision}": it reads as a slot location of a printer and would be cleared again`);
    }

    try {
        await patchSpoolLocation(spool.id, location);
        spool.location = location;
        console.log(printer.name, printer.logFilePath, source === "none"
            ? `    Cleared location for Spool-ID ${spool.id}`
            : `    Moved Spool-ID ${spool.id} to "${location}", ${source === "storage" ? "its storage location" : "the location for unloaded spools"}`);
        return true;
    } catch (err) {
        console.error(printer.name, printer.logFilePath, `    Failed to release the location of Spool-ID ${spool.id}:`, err.message);
        return false;
    }
}

/**
 * Collects the location changes of one AMS update and applies them at the end.
 *
 * Writing them as the slots are walked was wrong for the case a spool changes
 * slot: moving one from A2 to A1 wrote `Printer - A1` while A1 was processed
 * and then, one slot later, cleared it again, because A2 saw the spool it used
 * to hold gone and had no way to know it had just reappeared elsewhere. Slot
 * order decided whether a move kept its location or lost it.
 *
 * Deferring makes the whole AMS the unit of decision instead of the slot: a
 * spool that ends up in any slot is claimed by it, and only a spool in none of
 * them is released. Claims run before releases so a Spoolman write can never
 * leave a spool that is physically in the AMS without a location.
 *
 * @param {object} printer - the printer runtime object
 * @returns {{claim: Function, release: Function, flush: Function}}
 */
export function createLocationSync(printer) {
    // Keyed by spool id: the same spool cannot be in two slots, but the AMS can
    // report it that way for an update while a move is in flight, and the last
    // slot to claim it is the one that wins.
    const claims = new Map();
    const releases = new Map();

    return {
        /** Records that `spool` occupies `amsId`. Null spools are ignored. */
        claim(amsId, spool) {
            if (!spool?.id) return;
            claims.set(spool.id, { amsId, spool });
            releases.delete(spool.id);
        },

        /**
         * Records that `spool` used to occupy a slot that no longer holds it.
         * Ignored when the same spool is claimed by another slot, now or later
         * in this update.
         */
        release(spool) {
            if (!spool?.id || claims.has(spool.id)) return;
            releases.set(spool.id, spool);
        },

        /** Applies the collected changes. Claims first, then releases. */
        async flush() {
            if (!settings.SET_LOCATION) return;

            for (const { amsId, spool } of claims.values()) {
                await claimSlotLocation(printer, amsId, spool);
            }
            for (const spool of releases.values()) {
                await releaseSlotLocation(printer, spool);
            }
        },
    };
}

/**
 * The spools this printer's slots currently hold, as Spoolman has them now.
 *
 * Only the slots with a real link count: a merge or creation candidate found by
 * filament match sits in the cached slot data too, but it is not in the AMS and
 * never got a location from us.
 *
 * The records are refetched rather than taken from the cache, because both
 * callers decide what to write from the location Spoolman holds right now.
 *
 * @param {object} printer - the printer runtime object
 * @returns {Promise<Array<{amsId: string, spool: object}>>}
 */
async function occupiedSlots(printer) {
    const slots = [];

    for (const uiSpool of printer.spoolData || []) {
        if (!uiSpool.connectedViaTag && !uiSpool.connectedViaMapping) continue;
        const id = uiSpool.existingSpool?.id;
        if (!id) continue;

        const spool = await getSpoolmanSpool(id).catch(() => uiSpool.existingSpool);
        slots.push({ amsId: uiSpool.amsId, spool });
    }

    return slots;
}

/**
 * Clears the locations of every spool in this printer's slots.
 *
 * Called before a printer is removed. The ownership check matches on the
 * printer's name, so once the printer is gone its locations are
 * indistinguishable from ones the user set by hand and would stay behind
 * forever.
 *
 * @param {object} printer - the printer runtime object
 */
export async function releasePrinterLocations(printer) {
    if (!settings.SET_LOCATION) return;

    for (const { spool } of await occupiedSlots(printer)) {
        await releaseSlotLocation(printer, spool);
    }
}

/**
 * Rewrites the locations of this printer's spools after it was renamed.
 *
 * Without this the spools keep naming the old printer, which is both wrong on
 * the shelf and invisible to `ownsLocation()`, so nothing would ever clear them
 * again either.
 *
 * @param {object} printer - the printer runtime object, already renamed
 * @param {string} previousName - the name the locations were written with
 */
export async function renamePrinterLocations(printer, previousName) {
    if (!settings.SET_LOCATION) return;

    for (const { amsId, spool } of await occupiedSlots(printer)) {
        if (!ownsLocation(spool?.location, previousName)) continue;
        await claimSlotLocation(printer, amsId, spool);
    }
}

/**
 * Rewrites the locations of this printer's spools after the template changed.
 *
 * Without this a spool sitting in a slot keeps the old string until something
 * about its slot changes, which on a shelf of spools nobody touches can be
 * never. Only a location this service wrote with the previous template is
 * rewritten; one the user set by hand stays.
 *
 * @param {object} printer - the printer runtime object
 * @param {string|null} previousFormat - the template the locations were written with
 */
export async function reformatPrinterLocations(printer, previousFormat) {
    if (!settings.SET_LOCATION) return;

    for (const { amsId, spool } of await occupiedSlots(printer)) {
        if (!ownsLocation(spool?.location, printer.name, previousFormat)) continue;
        await claimSlotLocation(printer, amsId, spool);
    }
}

/**
 * Writes the location of every spool this printer's slots hold.
 *
 * Called when the setting is switched on. A slot only claims its location
 * while it is processed, and a slot is only processed when something about it
 * changed, so the spools that were already loaded went without a location
 * until they were moved or ran a print.
 *
 * @param {object} printer - the printer runtime object
 */
export async function claimPrinterLocations(printer) {
    if (!settings.SET_LOCATION) return;

    for (const { amsId, spool } of await occupiedSlots(printer)) {
        await claimSlotLocation(printer, amsId, spool);
    }
}
