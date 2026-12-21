// Shared export dialog. Every download that can carry the user's network asks
// the same question in the same words, on the log page and on the settings
// page, so that the anonymised variant is a visible choice rather than a
// checkbox somebody has to find.
//
// The dialog is built here instead of being written into both pages, which is
// what keeps the wording from drifting apart between them.

const EXPORT_DIALOG_ID = "export-mode-dialog";

/**
 * What the anonymised variant changes, in the viewer's language.
 *
 * Kept in one place: this is a promise to the user about what leaves the
 * machine, and it has to match what src/anonymize.js actually does. The
 * examples are markup put into the translated sentence, so a table carries
 * plain text only.
 */
function anonymizedNote() {
    return `
    <ul class="set-list">
        <li>${t("export.note.ip", { from: "<code>192.168.1.42</code>", to: "<code>192.168.1.XXX</code>" })}</li>
        <li>${t("export.note.serial", { mask: "<code>X</code>" })}</li>
        <li>${t("export.note.accessCode")}</li>
        <li>${t("export.note.spoolmanHost")}</li>
        <li>${t("export.note.jobName")}</li>
        <li>${t("export.note.printIds")}</li>
        <li>${t("export.note.mac", { from: "<code>a4:c1:38:12:34:56</code>", to: "<code>a4:c1:38:XX:XX:XX</code>" })}</li>
    </ul>
    <p class="set-note">${t("export.note.kept")}</p>`;
}

function ensureExportDialog() {
    let dialog = document.getElementById(EXPORT_DIALOG_ID);
    if (dialog) return dialog;

    dialog = document.createElement("dialog");
    dialog.id = EXPORT_DIALOG_ID;
    dialog.innerHTML = `
        <h3 id="export-mode-title"></h3>
        <div id="export-mode-text"></div>
        <div id="export-mode-choices"></div>
        <div class="button-container">
            <button class="btn" type="button" id="export-mode-cancel">${t("export.cancel")}</button>
            <button class="btn" type="button" id="export-mode-full">${t("export.full")}</button>
            <button class="btn btn-primary" type="button" id="export-mode-anon">${t("export.anonymized")}</button>
        </div>`;
    document.body.appendChild(dialog);
    return dialog;
}

/**
 * Asks whether an export should be anonymised or complete, and which parts it
 * should carry where there is a choice.
 *
 * @param {object} options
 * @param {string} options.title - headline of the dialog
 * @param {string} options.what - one sentence naming what is about to be downloaded
 * @param {{heading: string, options: {id: string, label: string, checked?: boolean}[]}} [options.choices] - parts to
 *   tick on or off, ticked to begin with unless an option says otherwise; without it the dialog asks the mode alone
 * @param {string} [options.note] - markup for a line under the choices, for a pointer to a wider export elsewhere
 * @returns {Promise<{mode: "anonymized"|"full", selected: string[]}|null>} null when the user cancelled
 */
function askExportMode({ title, what, choices = null, note = "" }) {
    const dialog = ensureExportDialog();

    document.getElementById("export-mode-title").textContent = title;
    // "what" names printers, so it is text and never markup
    const text = document.getElementById("export-mode-text");
    text.innerHTML = `
        <p class="export-what"></p>
        <p>${t("export.anonymizedIntro", { mode: `<strong>${t("export.anonymized")}</strong>` })}</p>
        ${anonymizedNote()}
        <p>${t("export.fullIntro", { mode: `<strong>${t("export.full")}</strong>` })}</p>`;
    text.querySelector(".export-what").textContent = what;

    const choiceBox = document.getElementById("export-mode-choices");
    choiceBox.innerHTML = choices ? `
        <p><strong>${choices.heading}</strong></p>
        <div class="set-checks">
            ${choices.options.map(option => `
                <label class="set-check">
                    <input type="checkbox" value="${option.id}"${option.checked === false ? "" : " checked"}>
                    <span>${option.label}</span>
                </label>`).join("")}
        </div>` : "";
    if (note) choiceBox.insertAdjacentHTML("beforeend", `<p class="set-note export-note">${note}</p>`);

    const anon = document.getElementById("export-mode-anon");
    const full = document.getElementById("export-mode-full");
    const cancel = document.getElementById("export-mode-cancel");
    const boxes = [...choiceBox.querySelectorAll("input[type=checkbox]")];
    const selected = () => boxes.filter(box => box.checked).map(box => box.value);

    // Nothing ticked is nothing to download, so the two buttons that would
    // start one wait until something is
    const guard = () => {
        const none = choices && !selected().length;
        anon.disabled = none;
        full.disabled = none;
    };
    for (const box of boxes) box.addEventListener("change", guard);
    guard();

    return new Promise(resolve => {
        const finish = mode => {
            anon.onclick = null;
            full.onclick = null;
            cancel.onclick = null;
            dialog.close();
            resolve(mode ? { mode, selected: selected() } : null);
        };

        anon.onclick = () => finish("anonymized");
        full.onclick = () => finish("full");
        cancel.onclick = () => finish(null);
        dialog.addEventListener("cancel", () => finish(null), { once: true });

        dialog.showModal();
        // The safe choice takes the focus, so Enter cannot hand out the full one
        anon.focus();
    });
}

/**
 * Asks, then starts the download.
 *
 * @param {object} options - passed to askExportMode, plus the URL
 * @param {string|function(string[]): string} options.url - the download endpoint without the query, or a
 *   function of the ticked choices that returns it, for a page whose endpoint depends on what was ticked
 * @param {string} [options.scopeParam] - the query parameter the ticked choices go into, comma separated;
 *   null leaves them to the url function
 * @returns {Promise<boolean>} whether a download was started
 */
async function downloadWithExportMode({ url, title, what, choices = null, note = "", scopeParam = "scope" }) {
    const answer = await askExportMode({ title, what, choices, note });
    if (!answer) return false;

    const params = new URLSearchParams({ anonymize: String(answer.mode === "anonymized") });
    if (choices && scopeParam) params.set(scopeParam, answer.selected.join(","));

    const target = typeof url === "function" ? url(answer.selected) : url;
    const separator = target.includes("?") ? "&" : "?";
    window.location.href = `${target}${separator}${params}`;
    return true;
}
