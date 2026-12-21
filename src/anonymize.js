/**
 * Masking for everything that leaves the installation.
 *
 * Logs and configuration end up attached to bug reports, and both carry enough
 * to describe somebody's home network: the address of every printer and of
 * Spoolman, the serial numbers, and in `printers.json` the access codes. The
 * anonymised download replaces all of it before the file is handed out, so a
 * user does not have to choose between helping with a report and publishing
 * their network.
 *
 * What is deliberately *not* masked: printer names, because they are chosen by
 * the user and are what makes a log readable. A user who considers their
 * printer name identifying should pick the full export and redact it
 * themselves.
 *
 * Every function here is pure, which is what lets the tests pin the exact shape
 * of the output rather than just its absence.
 */

import { isPasswordHash } from "./passwords.js";

/** Replaces an access code entirely, per the rule that none of it is useful. */
export const MASKED_CODE = "XXX";

const IPV4 = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;
// Bambu serial numbers are 15 upper case alphanumerics with at least one digit.
// This is the fallback that catches the serial of a printer which was removed
// from the list but is still in an older log file; a configured printer is
// masked from the known list before this ever runs.
//
// It used to require a leading zero, which is what the P1S examples in the
// README look like. A real P2S reports 22E8BJ581201877, so that pattern missed
// every P2S. The tray_uuid of a spool is 32 characters and has no word boundary
// inside it, so this cannot bite a piece of it out.
const BAMBU_SERIAL = /\b(?=[0-9A-Z]{15}\b)[0-9A-Z]*\d[0-9A-Z]*\b/g;

// The RFID tag of a spool, as it appears in a log line: the slot lines put it
// in double brackets, `[[ A5F4AA83 ]]`. Anchoring on the brackets rather than
// on the value is what makes the short tags safe to touch at all. An older AMS
// reports eight hex characters, which is exactly the shape of a tray_color, so
// a bare hex pattern of that length would mask every colour in the file.
const BRACKETED_TAG = /\[\[ ([^\]]*?) \]\]/g;
// The same value in the debug dumps, which are whole JSON documents: the slot
// data carries it as `tray_uuid`, the Spoolman records as an `extra.tag` whose
// value is the JSON encoded string, so the quotes around it are escaped. A
// native Spoolman tag carries it as `uid`, and that one is not always 32
// characters: a sticker or a chip number somebody linked is 8 to 16, which
// only the key gives away. The raw printer report carries the chip number as
// `tag_uid` next to the `tray_uuid`, 16 hex characters, or all zeros for a
// slot without a chip.
const JSON_TAG = /("(?:tray_uuid|tag_uid|tag|uid)"\s*:\s*")((?:\\"|[^"])*)(")/g;
// The serial numbers in a raw printer report: the printer's own, those of the
// AMS units and, on a printer with a hotend rack, one per hotend under
// `device.nozzle.info`. A hotend serial is 16 characters, which is not the
// shape BAMBU_SERIAL looks for, so only the key gives it away (issue #262).
const JSON_SN = /("sn"\s*:\s*")([^"]*)(")/g;
// The printer's LAN address in the raw report, `net.info[].ip`: not a dotted
// string but the four octets read as one little endian 32 bit integer, so the
// IPV4 pass never sees it (issue #262).
const JSON_INT_IP = /("ip"\s*:\s*)(\d{1,10})\b/g;
// A tag of a current AMS is 32 hex characters, which nothing else in a log is,
// so this catches one wherever it turns up without an anchor to hold on to.
//
// Except the md5 in the project_file command, which has the same shape when
// Bambu Studio sends it. It is the md5 of the sliced file, says nothing about
// the user, and is what ties the print to its file on the USB stick, so a
// report about a file that was not found needs it (issue #179).
const LONG_TAG = /(?<!"md5"\s*:\s*")\b[0-9A-F]{32}\b/g;
// The address a cloud print is fetched from, echoed by the printer in the
// project_file command Bambu Studio sent and so written into the MQTT trace: a
// signed link into Bambu's upload bucket whose path carries the user's cloud
// account id and whose query carries the signature. Neither is of any use in
// a report; the host says which cloud the print came through and stays.
const JSON_URL = /("url"\s*:\s*")(https?:\/\/[^"]*)(")/g;

// A key whose value is a credential. Matched by its name rather than listed
// one by one, because the one that leaked was not a key anybody had thought of:
// a camera liveview answer in the MQTT trace carries `authkey`, `passwd` and
// `ttcode_enc`, and the next firmware may call the same thing something else.
// What it may not match is a harmless key that only contains one of these
// words: `wifi_signal`, `enc_type`, `encrypted_type` and the `*_code` error
// numbers of a report all stay, which is why `sign`, `enc` and `code` appear
// only as whole words or as a suffix that means what it says.
const SECRET_KEY = /passw|pwd|secret|token|authkey|auth_key|api_?key|access_?code|ttcode|cookie|credential|signature|private_?key|authori[sz]ation|_enc$|_key$|^(?:auth|key|pass|sign|sig)$/i;
// A key and its value in a JSON document, the value being a string or a
// scalar. Objects and arrays are left to the keys inside them.
const JSON_SCALAR = /("([A-Za-z0-9_.-]+)"\s*:\s*)("(?:\\.|[^"\\])*"|-?\d[\d.eE+-]*|true|false)/g;
// The same inside a JSON string, where a payload logged as text is encoded once
// more and every quote of it is escaped.
const ESCAPED_JSON_SCALAR = /(\\"([A-Za-z0-9_.-]+)\\"\s*:\s*)(\\"(?:[^"\\]|\\(?!"))*\\"|-?\d[\d.eE+-]*|true|false)/g;
// A credential handed over as a parameter, `?token=...` in a URL or
// `passwd=...` in a line of text.
const PARAM = /\b([A-Za-z0-9_.-]+)=([^\s&"',;]+)/g;
// The user and password part of a URL: `rtsps://bblp:secret@192.168.1.2/...`
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'?#]+@/gi;
// An HTTP credential as it is written in a header. Basic and Digest only after
// the header's name: on their own they are words of a log line, and "PLA Basic"
// is followed by the eight hex digits of its colour.
const AUTH_HEADER = /\b(Authorization\s*[:=]\s*)(?:(Basic|Digest|Bearer)\s+)?[^\s"',;]+/gi;
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g;

// The name of a print job: the file name a user gave the model, which can say
// a lot more about them than a serial number does. The extension is kept,
// because whether a job came as a .gcode.3mf or a .gcode is part of what a
// report about a sliced file that was not found needs.
const JSON_JOB_NAME = /("(?:subtask_name|project_name)"\s*:\s*")((?:\\.|[^"\\])*)(")/g;
// The ids of a print in Bambu's cloud and on MakerWorld. They tie a report to
// the user's print history and to the model they printed, so they keep four
// characters like a tag: enough to see that two lines are about the same print,
// which is what a report about a mixed up file needs (issue #179).
const JSON_PRINT_ID = /("(?:design_id|task_id|lan_task_id|project_id|subtask_id|job_id|profile_id|model_id|user_id|userid)"\s*:\s*)("(?:\\.|[^"\\])*"|\d+)/g;
// A hardware address under its key in a raw report, `net.info[].mac`, which a
// printer reports without separators, and anywhere in the text in its usual
// form.
const JSON_MAC = /("mac"\s*:\s*")([^"]*)(")/g;
const MAC = /\b([0-9A-Fa-f]{2}([:-])[0-9A-Fa-f]{2}\2[0-9A-Fa-f]{2})\2[0-9A-Fa-f]{2}\2[0-9A-Fa-f]{2}\2[0-9A-Fa-f]{2}\b/g;

/** True for a key whose value is a credential. */
export function isSecretKey(key) {
    return SECRET_KEY.test(String(key ?? ""));
}

/**
 * Removes every credential from a text, whatever key it sits under.
 *
 * Runs on the full export as well as on the anonymised one, for the reason
 * access codes do: a camera key or a password is never useful in a report and
 * always harmful in one. An empty value stays, because "not set" is something
 * a report may need and is no secret.
 *
 * @param {string} text - the text
 * @returns {string} the text without them
 */
export function maskSecrets(text) {
    let out = String(text ?? "");

    const scalar = (match, head, key, value) => {
        if (!isSecretKey(key) || value === '""' || value === '\\"\\"') return match;
        return value.startsWith("\\") ? `${head}\\"${MASKED_CODE}\\"` : `${head}"${MASKED_CODE}"`;
    };
    out = out.replace(JSON_SCALAR, scalar);
    out = out.replace(ESCAPED_JSON_SCALAR, scalar);
    out = out.replace(PARAM, (match, key) => (isSecretKey(key) ? `${key}=${MASKED_CODE}` : match));
    out = out.replace(URL_USERINFO, (match, scheme) => `${scheme}${MASKED_CODE}@`);
    out = out.replace(AUTH_HEADER, (match, head, scheme) => `${head}${scheme ? `${scheme} ` : ""}${MASKED_CODE}`);
    out = out.replace(BEARER, (match, scheme) => `${scheme} ${MASKED_CODE}`);

    return out;
}

/**
 * Masks the name of a print job and keeps its extension.
 *
 * @param {string} value - the job name
 * @returns {string} the mask, followed by the extension when there is one
 */
export function maskJobName(value) {
    const name = String(value ?? "");
    if (!name) return name;
    const extension = name.match(/(?:\.gcode)?\.3mf$|\.gcode$/i)?.[0] ?? "";
    return MASKED_CODE + extension;
}

/**
 * Keeps the half of a hardware address that names the maker and masks the
 * half that names the device, the way an IP address keeps its subnet.
 * Anything not shaped like one is masked like a tag.
 *
 * @param {string} value - the address
 * @returns {string} the masked address, the same length as the input
 */
export function maskMac(value) {
    const mac = String(value ?? "");
    if (/^[0-9A-Fa-f]{2}([:-][0-9A-Fa-f]{2}){5}$/.test(mac)) return mac.slice(0, 8) + mac.slice(8).replace(/[0-9A-Fa-f]/g, "X");
    if (/^[0-9A-Fa-f]{12}$/.test(mac)) return mac.slice(0, 6) + "X".repeat(6);
    return maskTag(mac);
}

/**
 * Masks the job names in a text: under their keys first, and then wherever else
 * the same name turns up, a log line or the `gcode_file` of the same report.
 * A name shorter than four characters is only masked under its key, because
 * replacing it everywhere would cut up words that merely contain it.
 */
function maskJobNames(text) {
    const names = new Set();
    let out = text.replace(JSON_JOB_NAME, (match, head, value, tail) => {
        if (value.length >= 4) names.add(value);
        return head + maskJobName(value) + tail;
    });

    // Longest first, so a name that contains another one cannot leave a tail
    for (const name of [...names].sort((a, b) => b.length - a.length)) {
        const bare = name.replace(/(?:\.gcode)?\.3mf$|\.gcode$/i, "");
        if (bare.length >= 4) out = out.replaceAll(bare, MASKED_CODE);
    }

    return out;
}

/** The placeholders a slot reports instead of a tag. Neither identifies a spool. */
function isTagPlaceholder(value) {
    return value === "" || value === "N/A" || /^0+$/.test(value);
}

/**
 * Keeps the first four characters of an RFID tag and replaces the rest.
 *
 * A tag names one physical spool. On its own that is not a person, but a bundle
 * carries every tag of a shelf next to the printer they sit in, and read across
 * several reports it says what somebody owns and prints with. Four characters
 * keep the one thing a report needs, that two lines are about the same spool or
 * about two different ones, and are far too few to recognise a spool by.
 *
 * The placeholders a slot reports instead of a tag are returned unchanged. They
 * say "this slot has no chip", which is half of every question about a 3rd
 * party spool and identifies nothing.
 *
 * @param {string} value - the tag
 * @returns {string} the masked tag, the same length as the input
 */
export function maskTag(value) {
    const tag = String(value ?? "");
    if (isTagPlaceholder(tag) || tag.length <= 4) return tag;
    return tag.slice(0, 4) + "X".repeat(tag.length - 4);
}

/**
 * Masks a serial number found under an `sn` key in a raw printer report.
 *
 * A printer or AMS serial keeps five characters, exactly as `maskSerial` leaves
 * it everywhere else in the file, so the same device still reads the same in
 * every line. Anything else under that key, a hotend serial in particular,
 * keeps four like a tag: it names one part, not a model or a batch.
 *
 * @param {string} value - the serial
 * @param {string[]} serials - the serials of the configured printers
 * @returns {string} the masked serial, the same length as the input
 */
function maskReportSerial(value, serials) {
    if (serials.includes(value) || /^(?=[0-9A-Z]{15}$)[0-9A-Z]*\d[0-9A-Z]*$/.test(value)) return maskSerial(value);
    return maskTag(value);
}

/**
 * Masks an IPv4 address that a printer report carries as an integer.
 *
 * The integer holds the octets little endian, so the last octet of the dotted
 * form is the high byte: 1291954368 is 192.168.1.77. The result is the dotted
 * form with its last octet masked, the same as every other address in the file.
 * Zero is what an interface without an address reports and stays.
 *
 * @param {string|number} value - the address as an unsigned 32 bit integer
 * @returns {string} the masked dotted address, or the input when it is not one
 */
export function maskIntIp(value) {
    const number = Number(value);
    if (!Number.isInteger(number) || number <= 0 || number > 0xFFFFFFFF) return String(value);
    const octets = [0, 8, 16].map(shift => (number >>> shift) & 0xFF);
    return `${octets.join(".")}.XXX`;
}

/** True for a string that is an IPv4 address and nothing else. */
function isIpv4(value) {
    return /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);
}

/**
 * Masks the last octet of an IPv4 address, or the tail of an IPv6 one.
 *
 * The network part is kept on purpose: "192.168.1.XXX" still says the printer
 * and Spoolman are on the same subnet, which is half of the connection problems
 * people report, while the host itself is gone.
 *
 * @param {string} value - the address
 * @returns {string} the masked address, or the input when it is not one
 */
export function maskIp(value) {
    const address = String(value ?? "");

    if (isIpv4(address)) return address.replace(/\.\d{1,3}$/, ".XXX");

    if (address.includes(":") && /^[0-9a-fA-F:]+$/.test(address)) {
        const groups = address.split(":");
        return groups.map((group, index) => (index < 2 || group === "" ? group : "XXXX")).join(":");
    }

    return address;
}

/**
 * Keeps the first five characters of a serial number and replaces the rest.
 *
 * Five is enough to tell the printer model and the batch apart, which is what a
 * report is usually about, and short enough not to identify the device.
 *
 * @param {string} value - the serial number
 * @returns {string} the masked serial, the same length as the input
 */
export function maskSerial(value) {
    const serial = String(value ?? "");
    if (serial.length <= 5) return serial;
    return serial.slice(0, 5) + "X".repeat(serial.length - 5);
}

/**
 * Masks a host name or address.
 *
 * An address loses its last octet. A name keeps only its last label, so
 * `spoolman.example.net` becomes `XXX.XXX.net`: the shape survives, the domain
 * does not. A single label, `localhost` or a container name, is not identifying
 * and is kept.
 *
 * @param {string} value - host name or address
 * @returns {string} the masked host
 */
export function maskHost(value) {
    const host = String(value ?? "").trim();
    if (!host) return host;
    if (isIpv4(host) || (host.includes(":") && /^[0-9a-fA-F:]+$/.test(host))) return maskIp(host);

    const labels = host.split(".");
    if (labels.length < 2) return host;

    return labels.map((label, index) => (index === labels.length - 1 ? label : "XXX")).join(".");
}

/**
 * Masks the host of a URL and keeps everything that makes it debuggable: the
 * scheme, the port and the path, because a wrong port or a forgotten subfolder
 * is exactly the kind of thing a report is about.
 *
 * @param {string} value - the URL
 * @returns {string} the URL with a masked host
 */
export function maskUrl(value) {
    const raw = String(value ?? "").trim();
    if (!raw) return raw;

    let url;
    try {
        url = new URL(raw);
    } catch {
        // Not a URL, so there is nothing to keep the shape of
        return maskHost(raw);
    }

    // Rebuilt rather than serialised through URL, whose hostname setter lower
    // cases what it is given and would turn the mask back into "xxx". Building
    // it by hand also drops any user and password in the URL, which is the right
    // thing to do in an export.
    const masked = maskHost(url.hostname);
    const host = masked.includes(":") ? `[${masked}]` : masked;
    const port = url.port ? `:${url.port}` : "";
    const path = url.pathname === "/" && !raw.replace(/^\w+:\/\/[^/]*/, "") ? "" : url.pathname;

    return `${url.protocol}//${host}${port}${path}${url.search}`;
}

/**
 * Reduces a cloud upload address to its host.
 *
 * `maskUrl` keeps the path and the query because a wrong port or a forgotten
 * subfolder is what a Spoolman address report is about. The address in a
 * project_file echo is the opposite case: the path is the user's cloud account
 * id and the upload's model id, the query is an AWS signature, and the only
 * thing worth reading is which host it points at.
 *
 * @param {string} value - the URL
 * @returns {string} the scheme and the host, followed by the mask
 */
export function maskCloudUrl(value) {
    let url;
    try {
        url = new URL(String(value ?? ""));
    } catch {
        return MASKED_CODE;
    }
    return `${url.protocol}//${url.host}/${MASKED_CODE}`;
}

/**
 * Shortens a file system path to its last two segments.
 *
 * A container path is `/app/printers` and says nothing, but the same service run
 * from a checkout carries the home directory and with it the user's name. Only
 * the tail is ever interesting in a report.
 *
 * @param {string} value - the path
 * @returns {string} the shortened path
 */
export function maskPath(value) {
    const parts = String(value ?? "").split("/").filter(Boolean);
    if (parts.length <= 2) return value;
    return `.../${parts.slice(-2).join("/")}`;
}

/** Escapes a string for use inside a regular expression. */
function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replaces access codes wherever they appear in a text.
 *
 * Split out of `maskText` because it runs on the *full* export as well: the
 * service never writes an access code to a log on purpose, but "on purpose" is
 * not a guarantee worth exporting, and a code is the one value that is never
 * useful in a bug report.
 *
 * @param {string} text - the text
 * @param {string[]} codes - the access codes to remove
 * @returns {string} the text without them
 */
export function maskCodes(text, codes = []) {
    let out = String(text ?? "");

    // Longest first, so a code that contains another one cannot leave a tail
    for (const code of [...codes].filter(Boolean).sort((a, b) => b.length - a.length)) {
        out = out.replaceAll(code, MASKED_CODE);
    }

    return out;
}

/**
 * Masks a block of text, typically a log file.
 *
 * The known values are replaced first and the generic patterns after them, so
 * an access code that happens to look like something else is still gone. The
 * generic passes are what covers a printer that has since been removed from the
 * list, whose address and serial are still in the older log files.
 *
 * @param {string} text - the text to mask
 * @param {object} [known]
 * @param {string[]} [known.codes] - access codes, replaced wherever they appear
 * @param {string[]} [known.serials] - serial numbers
 * @param {string[]} [known.hosts] - host names that no generic pattern catches
 * @returns {string} the masked text
 */
export function maskText(text, known = {}) {
    // Credentials before anything else, so no later pass can leave a piece of
    // one behind by masking part of it in its own way
    let out = maskSecrets(text);
    out = maskJobNames(out);
    out = out.replace(JSON_PRINT_ID, (match, head, value) => {
        const quoted = value.startsWith('"');
        const id = quoted ? value.slice(1, -1) : value;
        const masked = maskTag(id);
        // Quoted, like an address read from an integer: a masked id is no number
        return masked === id ? match : `${head}"${masked}"`;
    });
    out = out.replace(JSON_MAC, (match, head, value, tail) => head + maskMac(value) + tail);
    out = out.replace(MAC, match => maskMac(match));

    // Tags first, and only where the text around the value says that it is one.
    // A masked tag keeps four characters and is filled with X from there, so
    // nothing a later pass looks for survives inside it.
    out = out.replace(BRACKETED_TAG, (match, tag) => `[[ ${maskTag(tag)} ]]`);
    out = out.replace(JSON_TAG, (match, head, value, tail) => {
        // extra.tag holds the tag JSON encoded inside the JSON, so the value is
        // the tag wrapped in its own escaped quotes. Those are part of what the
        // field looks like in Spoolman and stay.
        const quoted = value.startsWith('\\"') && value.endsWith('\\"');
        const tag = quoted ? value.slice(2, -2) : value;
        const masked = maskTag(tag);
        return head + (quoted ? `\\"${masked}\\"` : masked) + tail;
    });
    out = out.replace(LONG_TAG, match => maskTag(match));

    // Before the serial passes, which would otherwise mask a printer serial
    // here first and leave this pass a value it can no longer recognise
    const serials = [...(known.serials ?? [])].filter(Boolean);
    out = out.replace(JSON_SN, (match, head, value, tail) => head + maskReportSerial(value, serials) + tail);

    // Serials before codes, and not the other way round: an eight character
    // access code can appear inside a fifteen character serial number, and
    // replacing it first would cut the serial into pieces that the serial pass
    // no longer recognises. Masking the serial first removes that overlap.
    for (const serial of serials) {
        out = out.replaceAll(serial, maskSerial(serial));
    }
    out = out.replace(BAMBU_SERIAL, match => maskSerial(match));

    out = maskCodes(out, known.codes ?? []);

    // Only names here; addresses are handled by the generic pass below
    for (const host of [...(known.hosts ?? [])].filter(Boolean).sort((a, b) => b.length - a.length)) {
        if (isIpv4(host)) continue;
        out = out.replace(new RegExp(escapeRegExp(host), "g"), maskHost(host));
    }

    out = out.replace(IPV4, (match, a, b, c) => `${a}.${b}.${c}.XXX`);
    // Quoted, because the masked address is no longer a number. The trace is
    // read by people, nothing parses an exported one back.
    out = out.replace(JSON_INT_IP, (match, head, value) => {
        const masked = maskIntIp(value);
        return masked === value ? match : `${head}"${masked}"`;
    });
    out = out.replace(JSON_URL, (match, head, value, tail) => head + maskCloudUrl(value) + tail);

    return out;
}

/**
 * The printer list as it is handed out in an export.
 *
 * The access code is replaced in both variants. It is the one value that is
 * never useful in a bug report and always harmful in one, so the full export
 * does not carry it either; "full" refers to the addresses and serials.
 *
 * @param {object[]} entries - printer entries
 * @param {boolean} anonymize - whether to mask addresses and serials as well
 * @returns {object[]} the entries for the export
 */
export function exportPrinters(entries, anonymize) {
    return entries.map(entry => ({
        id: anonymize ? maskSerial(entry.id) : entry.id,
        ip: anonymize ? maskIp(entry.ip) : entry.ip,
        name: entry.name,
        code: MASKED_CODE,
    }));
}

/**
 * The settings as they are handed out in an export.
 *
 * Only the fields that carry an address are touched; every other setting is a
 * number or a flag and says nothing about the installation. A stored password
 * hash is removed from both variants, like the printer access code: the values
 * handed to this function come from the settings view, which already leaves it
 * out, and this is what keeps that true if the caller ever changes.
 *
 * @param {object} values - the settings values
 * @param {boolean} anonymize - whether to mask the addresses
 * @returns {object} the values for the export
 */
export function exportSettings(values, anonymize) {
    const withoutSecrets = { ...values };
    for (const [key, value] of Object.entries(withoutSecrets)) {
        if (isPasswordHash(value)) withoutSecrets[key] = MASKED_CODE;
    }

    if (!anonymize) return withoutSecrets;

    const out = withoutSecrets;
    for (const key of ["SPOOLMAN_ENDPOINT", "SPOOLMAN_FQDN"]) {
        if (out[key]) out[key] = maskUrl(out[key]);
    }
    if (out.SPOOLMAN_IP) out.SPOOLMAN_IP = maskHost(out.SPOOLMAN_IP);

    return out;
}
