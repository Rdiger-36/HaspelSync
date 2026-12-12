/**
 * Theme handling for the Web UI: system, light and dark.
 *
 * Kept per browser in localStorage under "theme". An older installation that
 * only stored the boolean "dark-mode" keeps its explicit light or dark choice;
 * a browser with neither stored follows the operating system colour scheme and
 * reacts live when that preference changes.
 *
 * A classic script on purpose, loaded in the head of every page (the login
 * page included) before the first paint so switching pages never flashes. It
 * touches nothing but globalThis at load time, so the tests can import it as
 * it is.
 */
(function (global) {
    const STORAGE_KEY = "theme";
    const LEGACY_STORAGE_KEY = "dark-mode";
    const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";
    const MODES = ["system", "light", "dark"];

    // The three icons for the menu bar switch, drawn inline so an installation
    // without internet access never shows broken images. Each icon shows the
    // active mode: a half filled circle for system, a sun for light, a moon
    // for dark.
    const ICONS = {
        system: `
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
                <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="2"/>
                <path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor"/>
            </svg>`,
        light: `
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
                <path d="M12 1.8v3.2M12 19v3.2M1.8 12H5M19 12h3.2M4.8 4.8l2.2 2.2M17 17l2.2 2.2M4.8 19.2 7 17M17 7l2.2-2.2"
                      fill="none" stroke="#f0932b" stroke-width="2.2" stroke-linecap="round"/>
                <circle cx="12" cy="12" r="5.2" fill="#f9ca24" stroke="#f0932b" stroke-width="1.2"/>
            </svg>`,
        dark: `
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
                <path d="M20.5 14.6A8.5 8.5 0 0 1 9.4 3.5a8.5 8.5 0 1 0 11.1 11.1z" fill="currentColor"/>
            </svg>`,
    };

    const LABEL_KEYS = {
        system: "settings.ui.themeSystem",
        light: "settings.ui.themeLight",
        dark: "settings.ui.themeDark",
    };

    const listeners = new Set();

    /** Reads the stored theme mode, migrating the legacy boolean key if needed. */
    function readStored() {
        try {
            const stored = global.localStorage?.getItem(STORAGE_KEY);
            if (MODES.includes(stored)) return stored;
            const legacy = global.localStorage?.getItem(LEGACY_STORAGE_KEY);
            if (legacy === "true") return "dark";
            if (legacy === "false") return "light";
        } catch {
            // Storage blocked: fall back to system
        }
        return "system";
    }

    /** Persists the chosen mode and clears the legacy key once superseded. */
    function writeStored(value) {
        try {
            global.localStorage?.setItem(STORAGE_KEY, value);
            global.localStorage?.removeItem(LEGACY_STORAGE_KEY);
        } catch {
            // Storage blocked: the choice lasts for this page only
        }
    }

    /** Whether the browser currently prefers a dark colour scheme. */
    function systemPrefersDark() {
        if (typeof global.matchMedia !== "function") return false;
        return Boolean(global.matchMedia(DARK_MEDIA_QUERY)?.matches);
    }

    /**
     * Resolves a mode into the actual palette shown on screen.
     *
     * @param {string} value - "system", "light" or "dark"
     * @returns {"light"|"dark"}
     */
    function resolve(value) {
        if (value === "dark") return "dark";
        if (value === "light") return "light";
        return systemPrefersDark() ? "dark" : "light";
    }

    /** Updates the dark-mode class on <html> for the given mode. */
    function applyToDocument(value) {
        const dark = resolve(value) === "dark";
        global.document?.documentElement?.classList.toggle("dark-mode", dark);
        return dark;
    }

    let current = readStored();
    applyToDocument(current);

    /** Notifies every subscriber of the current mode and resolved palette. */
    function notify() {
        const active = resolve(current);
        for (const listener of listeners) listener(current, active);
    }

    /** Returns the selected theme mode ("system", "light" or "dark"). */
    function mode() {
        return current;
    }

    /** Returns the effective palette ("light" or "dark"). */
    function resolved() {
        return resolve(current);
    }

    /**
     * Switches to a specific theme mode and saves it for this browser.
     *
     * @param {string} next - "system", "light" or "dark"
     * @returns {string} the active mode after the call
     */
    function set(next) {
        if (!MODES.includes(next)) return current;
        current = next;
        writeStored(current);
        applyToDocument(current);
        notify();
        return current;
    }

    /** Cycles through system, light and dark in order. */
    function cycle() {
        const next = MODES[(MODES.indexOf(current) + 1) % MODES.length];
        return set(next);
    }

    /** Re-reads storage and the system preference, then updates the document. */
    function reload() {
        current = readStored();
        applyToDocument(current);
        notify();
        return current;
    }

    /**
     * Subscribes to theme changes, including live OS colour scheme changes.
     *
     * @param {function(string, string): void} listener - called with (mode, resolved)
     * @returns {function(): void} unsubscribe function
     */
    function onChange(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
    }

    /** Human readable name of a mode in the active UI language. */
    function labelFor(value) {
        const key = LABEL_KEYS[value] || LABEL_KEYS.system;
        if (typeof global.t === "function") return global.t(key);
        return value.charAt(0).toUpperCase() + value.slice(1);
    }

    /**
     * Wires a menu bar theme toggle button and its icon span to this module.
     *
     * Keeps the icon, title and aria-label in sync whenever the mode changes
     * from this button, from the settings select or from another tab.
     *
     * @param {HTMLElement|null} button - the toggle button
     * @param {HTMLElement|null} icon - the element receiving the SVG icon
     */
    function bindToggle(button, icon) {
        if (!button || !icon) return;

        const root = global.document?.documentElement;
        const render = () => {
            const label = labelFor(current);
            icon.innerHTML = ICONS[current] || ICONS.system;
            const title = typeof global.t === "function"
                ? global.t("menu.theme", { mode: label })
                : `Theme: ${label}`;
            const ariaLabel = typeof global.t === "function"
                ? global.t("menu.themeToggle", { mode: label })
                : `Switch theme, currently ${label}`;
            button.title = title;
            button.setAttribute("aria-label", ariaLabel);
        };

        render();
        onChange(render);

        // Added late so the theme does not animate in on every page load.
        if (root) setTimeout(() => root.classList.add("transition-enabled"), 100);

        button.addEventListener("click", () => cycle());
    }

    if (typeof global.matchMedia === "function") {
        const media = global.matchMedia(DARK_MEDIA_QUERY);
        if (media && typeof media.addEventListener === "function") {
            media.addEventListener("change", () => {
                if (current !== "system") return;
                applyToDocument(current);
                notify();
            });
        }
    }

    if (typeof global.addEventListener === "function") {
        global.addEventListener("storage", event => {
            if (event.key === null || event.key === STORAGE_KEY || event.key === LEGACY_STORAGE_KEY) {
                reload();
            }
        });
    }

    global.THEME = { MODES, ICONS, mode, resolved, resolve, set, cycle, reload, onChange, bindToggle };
})(globalThis);
