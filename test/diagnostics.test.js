import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import AdmZip from "adm-zip";
import fs from "fs";
import path from "path";

import { startTestApp, call, UI_HEADERS } from "./helpers/app.js";

// Its own app so the bundle is built against a data directory this file owns.
let app;

const printer = { id: "01P00A000000042", code: "87654321", ip: "192.168.178.55", name: "Test printer" };

const TRACE_CURRENT = [
    `[2026-12-20 10:00:00] {"camera":{"command":"liveview","sequence_id":"0","result":"success","authkey":"q8Zr3TmYfake","passwd":"Kx91LmnoFake","ttcode_enc":"ZmFrZS10dGNvZGUtZW5j"}}`,
    `[2026-12-20 10:00:01] {"print":{"command":"push_status","sn":"01P00A000000042","subtask_name":"Birthday present for Anna","gcode_file":"/sdcard/Birthday present for Anna.gcode.3mf","task_id":"512345678","model_id":"US1a2b3c4d5e","net":{"info":[{"ip":1291954368,"mac":"9ba46a30e93156de"}]},"ams":{"ams":[{"tray":[{"tag_uid":"3C7249E100000100","tray_uuid":"18F1DE9B4FF74902A7CAA100D8F2CB5F"}]}]}}}`,
].join("\n") + "\n";
const TRACE_ROTATED = `[2026-12-19 09:00:00] {"camera":{"command":"liveview","authkey":"OldKeyFake99","passwd":"OldPassFake9","ttcode_enc":"b2xkLXR0Y29kZQ=="}} code 87654321\n`;
// Everything in the trace that must never leave the installation, in either variant
const CREDENTIALS = ["q8Zr3TmYfake", "Kx91LmnoFake", "ZmFrZS10dGNvZGUtZW5j", "OldKeyFake99", "OldPassFake9", "b2xkLXR0Y29kZQ==", "87654321"];
// Everything that only the anonymised variant removes
const IDENTIFYING = ["01P00A000000042", "Birthday present for Anna", "512345678", "US1a2b3c4d5e", "9ba46a30e93156de", "3C7249E100000100", "18F1DE9B4FF74902A7CAA100D8F2CB5F", "1291954368"];

/**
 * Writes the raw MQTT trace the credentials of issue #297 leaked from: a camera
 * liveview answer and a print report, synthetic values only. Two files, so the
 * rotated one takes the zip branch of the log download. Written by the test
 * that reads it, because the tests before it leave reports of their own there.
 */
function writeTrace() {
    fs.writeFileSync(path.join(process.env.LOG_DIR, "01P00A000000042.mqtt.log"), TRACE_CURRENT);
    fs.writeFileSync(path.join(process.env.LOG_DIR, "01P00A000000042.mqtt.log.1"), TRACE_ROTATED);
}

/** The text of a log download, a single file or every file of a zip. */
async function downloadText(query) {
    const response = await fetch(`${app.url}/api/logs/01P00A000000042/download${query}`, { headers: UI_HEADERS });
    assert.equal(response.status, 200);
    const body = Buffer.from(await response.arrayBuffer());
    if (!/zip/.test(response.headers.get("content-type"))) return body.toString("utf-8");
    return new AdmZip(body).getEntries().map(entry => entry.getData().toString("utf-8")).join("\n");
}

before(async () => {
    // Seeded through the file rather than POST /api/printers: adding a printer
    // over the API also creates its log file, with a truncating write that lands
    // whenever it lands, and that race ate the fixture below.
    app = await startTestApp({ seedPrinters: [printer] });

    // A log line carrying everything the masking is supposed to remove
    fs.writeFileSync(
        path.join(process.env.LOG_DIR, "01P00A000000042.log"),
        "Printer 01P00A000000042 with IP 192.168.178.55 and code 87654321 is unreachable\n",
    );

    // Written rather than waited for. Nothing in this app writes a server log on
    // its own unless debug logging happens to be on, which is what a developer
    // has in their .env and CI does not, so the bundle had a server log locally
    // and none on the runner.
    fs.writeFileSync(
        path.join(process.env.LOG_DIR, "server.log"),
        "Server started, printer 01P00A000000042 at 192.168.178.55 registered\n",
    );
});

after(async () => { await app.close(); });

/** Downloads a bundle and returns its entries as a name to text map. */
async function bundle(query = "") {
    const response = await fetch(`${app.url}/api/diagnostics/download${query}`, { headers: UI_HEADERS });
    assert.equal(response.status, 200);

    const zip = new AdmZip(Buffer.from(await response.arrayBuffer()));
    return Object.fromEntries(zip.getEntries().map(entry => [entry.entryName, entry.getData().toString("utf-8")]));
}

test("the system info answers what a bug report asks first", async () => {
    const { status, body } = await call(`${app.url}/api/system`);

    assert.equal(status, 200);
    assert.equal(typeof body.version, "string");
    assert.equal(body.node, process.version);
    assert.equal(typeof body.uptime, "number");
    assert.equal(body.printers, 1);
});

test("the anonymised bundle carries the logs and the configuration", async () => {
    const files = await bundle();

    assert.ok(files["info.json"]);
    assert.ok(files["settings.json"]);
    assert.ok(files["printers.json"]);
    assert.ok(Object.keys(files).some(name => name.startsWith("logs/server.")));
    assert.equal(JSON.parse(files["info.json"]).anonymized, true);
});

test("the bundle carries every log unless the scope says which", async () => {
    const files = await bundle();
    assert.ok(Object.keys(files).some(name => name.startsWith("logs/server.")));
    assert.ok(Object.keys(files).some(name => name.startsWith("logs/01P00XXXXXXXXXX.")));
    assert.deepEqual(JSON.parse(files["info.json"]).logs, { server: true, printers: [{ id: "01P00XXXXXXXXXX", log: true, trace: true }] });
});

test("a scope of the server log alone leaves the printer logs out", async () => {
    const files = await bundle("?scope=server");
    assert.ok(Object.keys(files).some(name => name.startsWith("logs/server.")));
    assert.ok(!Object.keys(files).some(name => name.startsWith("logs/01P00")));
    // The configuration is in every bundle, the choice is over the logs alone
    assert.ok(files["settings.json"]);
    assert.ok(files["printers.json"]);
    assert.deepEqual(JSON.parse(files["info.json"]).logs, { server: true, printers: [] });
});

test("a scope of one printer leaves the server log out and keeps the serial masked", async () => {
    const files = await bundle("?scope=01P00A000000042");
    assert.ok(!Object.keys(files).some(name => name.startsWith("logs/server.")));
    assert.ok(Object.keys(files).some(name => name.startsWith("logs/01P00XXXXXXXXXX.")));
    assert.deepEqual(JSON.parse(files["info.json"]).logs, { server: false, printers: [{ id: "01P00XXXXXXXXXX", log: true, trace: true }] });

    const full = await bundle("?scope=01P00A000000042&anonymize=false");
    assert.deepEqual(JSON.parse(full["info.json"]).logs, { server: false, printers: [{ id: "01P00A000000042", log: true, trace: true }] });
});

test("a printer's two logs can be asked for one at a time", async () => {
    fs.writeFileSync(path.join(process.env.LOG_DIR, "01P00A000000042.mqtt.log"), "{\"print\":{}}\n");

    const both = await bundle("?scope=01P00A000000042");
    assert.ok(both["logs/01P00XXXXXXXXXX.current.log"]);
    assert.ok(both["logs/01P00XXXXXXXXXX.mqtt.current.log"]);

    const logOnly = await bundle("?scope=01P00A000000042/log");
    assert.ok(logOnly["logs/01P00XXXXXXXXXX.current.log"]);
    assert.ok(!logOnly["logs/01P00XXXXXXXXXX.mqtt.current.log"]);
    assert.deepEqual(JSON.parse(logOnly["info.json"]).logs.printers, [{ id: "01P00XXXXXXXXXX", log: true, trace: false }]);

    const traceOnly = await bundle("?scope=01P00A000000042/trace");
    assert.ok(!traceOnly["logs/01P00XXXXXXXXXX.current.log"]);
    assert.ok(traceOnly["logs/01P00XXXXXXXXXX.mqtt.current.log"]);
    assert.deepEqual(JSON.parse(traceOnly["info.json"]).logs.printers, [{ id: "01P00XXXXXXXXXX", log: false, trace: true }]);
});

test("a scope naming nothing or an unknown printer is refused", async () => {
    for (const query of ["?scope=", "?scope=,", "?scope=server,01P00B000000099", "?scope=01P00A000000042/video"]) {
        const response = await fetch(`${app.url}/api/diagnostics/download${query}`, { headers: UI_HEADERS });
        assert.equal(response.status, 400, query);
    }
});

test("the scope parser answers in the installation's order", async () => {
    const { parseDiagnosticsScope } = await import("../src/diagnostics.js");
    const known = [{ id: "A" }, { id: "B" }];

    const both = id => ({ id, log: true, trace: true });
    assert.deepEqual(parseDiagnosticsScope(undefined, known), { server: true, printers: [both("A"), both("B")] });
    assert.deepEqual(parseDiagnosticsScope("B, server ,A", known), { server: true, printers: [both("A"), both("B")] });
    assert.deepEqual(parseDiagnosticsScope("B", known), { server: false, printers: [both("B")] });
    assert.deepEqual(parseDiagnosticsScope("B/trace", known), { server: false, printers: [{ id: "B", log: false, trace: true }] });
    assert.deepEqual(parseDiagnosticsScope("B/trace,B/log", known), { server: false, printers: [both("B")] });
    assert.equal(typeof parseDiagnosticsScope("", known).error, "string");
    assert.equal(typeof parseDiagnosticsScope("C", known).error, "string");
    assert.equal(typeof parseDiagnosticsScope("A/video", known).error, "string");
});

test("nothing identifying survives the anonymised bundle", async () => {
    const files = await bundle();
    const everything = Object.values(files).join("\n");

    assert.doesNotMatch(everything, /01P00A000000042/);
    assert.doesNotMatch(everything, /192\.168\.178\.55/);
    assert.doesNotMatch(everything, /87654321/);

    // And what is left is still readable
    assert.match(everything, /01P00XXXXXXXXXX/);
    assert.match(everything, /192\.168\.178\.XXX/);
});

test("the mapping file keeps its wrapper and loses only the serial", async () => {
    // The assignments sit under "printers" with the schema version beside them,
    // and masking the top level would have renamed those two rather than the
    // serials one level down
    fs.writeFileSync(
        path.join(process.env.DATA_DIR, "mappings.json"),
        JSON.stringify({ schemaVersion: 1, printers: { "01P00A000000042": { A1: { spoolId: 3 } } } }),
    );

    const mappings = JSON.parse((await bundle())["mappings.json"]);

    assert.equal(mappings.schemaVersion, 1);
    assert.deepEqual(Object.keys(mappings.printers), ["01P00XXXXXXXXXX"]);
    assert.equal(mappings.printers["01P00XXXXXXXXXX"].A1.spoolId, 3);
});

test("the serial is masked in the log file names as well", async () => {
    const files = await bundle();

    assert.ok(Object.keys(files).some(name => name.startsWith("logs/01P00XXXXXXXXXX.")));
    assert.ok(!Object.keys(files).some(name => name.includes("01P00A000000042")));
});

test("the full bundle keeps the addresses but never the access code", async () => {
    const files = await bundle("?anonymize=false");
    const everything = Object.values(files).join("\n");

    assert.match(everything, /01P00A000000042/);
    assert.match(everything, /192\.168\.178\.55/);
    // The one value that is never useful in a report and always harmful in one.
    // The log fixture contains it, so this covers the log text as well as
    // printers.json, which is the whole point of masking it in both variants.
    assert.doesNotMatch(everything, /87654321/);
    assert.equal(JSON.parse(files["info.json"]).anonymized, false);
});

test("the log download is anonymised unless it is asked not to be", async () => {
    const anonymized = await fetch(`${app.url}/api/logs/01P00A000000042/download`, { headers: UI_HEADERS });
    const text = await anonymized.text();
    assert.match(text, /01P00XXXXXXXXXX/);
    assert.doesNotMatch(text, /192\.168\.178\.55/);
    assert.match(anonymized.headers.get("content-disposition"), /01P00XXXXXXXXXX/);

    const full = await fetch(`${app.url}/api/logs/01P00A000000042/download?anonymize=false`, { headers: UI_HEADERS });
    assert.match(await full.text(), /192\.168\.178\.55/);
    assert.match(full.headers.get("content-disposition"), /_full/);
});

test("monitoring is switched for every printer at once", async () => {
    const stopped = await call(`${app.url}/api/monitoring/stop`, "POST", {});
    assert.equal(stopped.status, 200);
    assert.deepEqual(stopped.body.changed, ["01P00A000000042"]);

    const list = await call(`${app.url}/api/printers/config`);
    assert.equal(list.body[0].monitoringEnabled, false);

    // A second call changes nothing and says so rather than reporting success
    const again = await call(`${app.url}/api/monitoring/stop`, "POST", {});
    assert.deepEqual(again.body.changed, []);
    assert.equal(again.body.total, 1);
});

test("an unknown monitoring action is refused", async () => {
    const { status } = await call(`${app.url}/api/monitoring/pause`, "POST", {});
    assert.equal(status, 404);
});

test("an explicit reconnect is not swallowed by the retry cooldown", async () => {
    // setupMqtt ignores a call within 30 seconds of the last attempt, which is
    // there so the monitor loop cannot hammer a printer. A button the user
    // pressed is not the monitor loop: pressing reconnect twice in a row used to
    // do nothing the second time, and the printer only came back on the next
    // monitor pass, up to half a minute later.
    const { printers } = await import("../src/printers.js");
    const printer = printers[0];

    await call(`${app.url}/api/monitoring/start`, "POST", {});

    const blocked = Date.now();
    printer.lastReconnectAttempt = blocked;
    await call(`${app.url}/api/printers/reconnect`, "POST", {});

    // setupMqtt stamps the field again when it actually runs, so an unchanged
    // value is exactly what the cooldown having won looks like.
    assert.notEqual(printer.lastReconnectAttempt, blocked);
});

test("resuming monitoring is not swallowed by it either", async () => {
    const { printers } = await import("../src/printers.js");
    const printer = printers[0];

    await call(`${app.url}/api/monitoring/stop`, "POST", {});

    const blocked = Date.now();
    printer.lastReconnectAttempt = blocked;
    await call(`${app.url}/api/monitoring/start`, "POST", {});

    assert.notEqual(printer.lastReconnectAttempt, blocked);
});

test("a reconnect skips the printers whose monitoring is off", async () => {
    await call(`${app.url}/api/monitoring/stop`, "POST", {});

    const { status, body } = await call(`${app.url}/api/printers/reconnect`, "POST", {});

    assert.equal(status, 200);
    assert.deepEqual(body.reconnected, []);
    assert.equal(body.skipped, 1);
});

test("the log bundle carries the logs the scope names and nothing of the configuration", async () => {
    const response = await fetch(`${app.url}/api/logs/download?scope=server,01P00A000000042/log`, { headers: UI_HEADERS });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/zip");
    assert.match(response.headers.get("content-disposition"), /haspelsync-logs_/);

    const zip = new AdmZip(Buffer.from(await response.arrayBuffer()));
    const names = zip.getEntries().map(entry => entry.entryName).sort();
    assert.deepEqual(names, ["logs/01P00XXXXXXXXXX.current.log", "logs/server.current.log"]);
    // Anonymised like every other download, so the address and the serial are masked
    assert.doesNotMatch(zip.readAsText("logs/server.current.log"), /192\.168\.178\.55|01P00A000000042/);

    const refused = await fetch(`${app.url}/api/logs/download?scope=01P00B000000099`, { headers: UI_HEADERS });
    assert.equal(refused.status, 400);
});

test("no credential of the MQTT trace survives any export", async () => {
    writeTrace();
    const exports = {
        "anonymised trace download": await downloadText("?stream=mqtt"),
        "full trace download": await downloadText("?stream=mqtt&anonymize=false"),
        "anonymised bundle": Object.values(await bundle()).join("\n"),
        "full bundle": Object.values(await bundle("?anonymize=false")).join("\n"),
    };
    for (const [name, text] of Object.entries(exports)) {
        // Both trace files are in every one of them
        assert.match(text, /liveview/, name);
        assert.match(text, /2026-12-19 09:00:00/, name);
        for (const secret of CREDENTIALS) assert.ok(!text.includes(secret), `${secret} in the ${name}`);
    }
});

test("the anonymised trace loses what identifies the user and keeps what a report needs", async () => {
    writeTrace();
    const text = await downloadText("?stream=mqtt");

    for (const value of IDENTIFYING) assert.ok(!text.includes(value), value);
    assert.match(text, /"authkey":"XXX","passwd":"XXX","ttcode_enc":"XXX"/);
    assert.match(text, /"sn":"01P00XXXXXXXXXX"/);
    assert.match(text, /"subtask_name":"XXX","gcode_file":"\/sdcard\/XXX\.gcode\.3mf"/);
    assert.match(text, /"task_id":"5123XXXXX","model_id":"US1aXXXXXXXX"/);
    assert.match(text, /"ip":"192\.168\.1\.XXX","mac":"9ba4XXXXXXXXXXXX"/);
    assert.match(text, /"tag_uid":"3C72XXXXXXXXXXXX","tray_uuid":"18F1XXXXXXXXXXXXXXXXXXXXXXXXXXXX"/);
    assert.match(text, /"command":"push_status"/);
});
