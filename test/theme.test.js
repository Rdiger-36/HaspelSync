import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import vm from "vm";

const THEME_SOURCE = fs.readFileSync(new URL("../public/theme.js", import.meta.url), "utf8");

/**
 * Loads public/theme.js into an isolated browser-like global context.
 *
 * @param {object} [options]
 * @param {object} [options.storage] - initial localStorage key/value pairs
 * @param {boolean} [options.throwStorage] - simulate a browser with blocked storage
 * @param {boolean} [options.prefersDark] - initial prefers-color-scheme: dark match
 */
function loadTheme({ storage = {}, throwStorage = false, prefersDark = false } = {}) {
    const store = new Map(Object.entries(storage));
    const classes = new Set();
    const mediaListeners = new Set();
    const storageListeners = new Set();
    let darkMatches = prefersDark;

    const localStorage = {
        getItem(key) {
            if (throwStorage) throw new Error("blocked");
            return store.has(key) ? store.get(key) : null;
        },
        setItem(key, value) {
            if (throwStorage) throw new Error("blocked");
            store.set(key, String(value));
        },
        removeItem(key) {
            if (throwStorage) throw new Error("blocked");
            store.delete(key);
        },
    };

    const matchMedia = () => ({
        get matches() {
            return darkMatches;
        },
        addEventListener(event, fn) {
            if (event === "change") mediaListeners.add(fn);
        },
    });

    const document = {
        documentElement: {
            classList: {
                toggle(name, force) {
                    if (force) classes.add(name);
                    else classes.delete(name);
                    return classes.has(name);
                },
                add(name) {
                    classes.add(name);
                },
                contains(name) {
                    return classes.has(name);
                },
            },
        },
    };

    const labels = {
        "settings.ui.themeSystem": "System",
        "settings.ui.themeLight": "Light",
        "settings.ui.themeDark": "Dark",
        "menu.theme": "Theme: {mode}",
        "menu.themeToggle": "Switch theme, currently {mode}",
    };

    const t = (key, params = {}) => (labels[key] || key).replace(/\{(\w+)\}/g, (_, k) => params[k] ?? `{${k}}`);

    const context = {
        localStorage,
        matchMedia,
        document,
        t,
        setTimeout: fn => { fn(); return 0; },
        addEventListener(event, fn) {
            if (event === "storage") storageListeners.add(fn);
        },
    };
    context.globalThis = context;

    vm.runInNewContext(THEME_SOURCE, context);

    return {
        THEME: context.THEME,
        store,
        classes,
        setSystemDark(next) {
            darkMatches = next;
            for (const fn of mediaListeners) fn({ matches: next });
        },
        fireStorage(key) {
            for (const fn of storageListeners) fn({ key });
        },
    };
}

test("defaults to system and follows prefers-color-scheme", () => {
    const light = loadTheme({ prefersDark: false });
    assert.equal(light.THEME.mode(), "system");
    assert.equal(light.THEME.resolved(), "light");
    assert.equal(light.classes.has("dark-mode"), false);

    const dark = loadTheme({ prefersDark: true });
    assert.equal(dark.THEME.mode(), "system");
    assert.equal(dark.THEME.resolved(), "dark");
    assert.equal(dark.classes.has("dark-mode"), true);
});

test("migrates legacy dark-mode boolean and clears it on write", () => {
    const legacyDark = loadTheme({ storage: { "dark-mode": "true" }, prefersDark: false });
    assert.equal(legacyDark.THEME.mode(), "dark");
    assert.equal(legacyDark.THEME.resolved(), "dark");
    assert.equal(legacyDark.classes.has("dark-mode"), true);

    const legacyLight = loadTheme({ storage: { "dark-mode": "false" }, prefersDark: true });
    assert.equal(legacyLight.THEME.mode(), "light");
    assert.equal(legacyLight.THEME.resolved(), "light");
    assert.equal(legacyLight.classes.has("dark-mode"), false);

    legacyDark.THEME.set("system");
    assert.equal(legacyDark.store.get("theme"), "system");
    assert.equal(legacyDark.store.has("dark-mode"), false);
    assert.equal(legacyDark.classes.has("dark-mode"), false);
});

test("cycles through system, light and dark in order", () => {
    const env = loadTheme({ prefersDark: false });
    assert.equal(env.THEME.mode(), "system");

    assert.equal(env.THEME.cycle(), "light");
    assert.equal(env.classes.has("dark-mode"), false);

    assert.equal(env.THEME.cycle(), "dark");
    assert.equal(env.classes.has("dark-mode"), true);

    assert.equal(env.THEME.cycle(), "system");
    assert.equal(env.classes.has("dark-mode"), false);
});

test("ignores unknown modes and falls back from unknown stored values", () => {
    const env = loadTheme({ storage: { theme: "sepia" }, prefersDark: true });
    assert.equal(env.THEME.mode(), "system");
    assert.equal(env.classes.has("dark-mode"), true);

    assert.equal(env.THEME.set("sepia"), "system");
    assert.equal(env.THEME.mode(), "system");
});

test("reacts live to system colour scheme changes only in system mode", () => {
    const env = loadTheme({ prefersDark: false });
    const events = [];
    env.THEME.onChange((mode, resolved) => events.push([mode, resolved]));

    env.setSystemDark(true);
    assert.equal(env.classes.has("dark-mode"), true);
    assert.deepEqual(events, [["system", "dark"]]);

    env.THEME.set("light");
    events.length = 0;
    env.setSystemDark(false);
    env.setSystemDark(true);
    assert.equal(env.classes.has("dark-mode"), false);
    assert.deepEqual(events, []);
});

test("stays functional when localStorage is blocked", () => {
    const env = loadTheme({ throwStorage: true, prefersDark: true });
    assert.equal(env.THEME.mode(), "system");
    assert.equal(env.classes.has("dark-mode"), true);

    env.THEME.set("light");
    assert.equal(env.THEME.mode(), "light");
    assert.equal(env.classes.has("dark-mode"), false);
});

test("syncs across tabs on storage events", () => {
    const env = loadTheme({ prefersDark: false });
    env.store.set("theme", "dark");
    env.fireStorage("theme");
    assert.equal(env.THEME.mode(), "dark");
    assert.equal(env.classes.has("dark-mode"), true);
});

test("bindToggle updates icon, labels and stays in sync with set()", () => {
    const env = loadTheme({ prefersDark: false });
    const attrs = {};
    const clicks = [];
    const button = {
        title: "",
        setAttribute(k, v) { attrs[k] = v; },
        addEventListener(event, fn) { if (event === "click") clicks.push(fn); },
    };
    const icon = { innerHTML: "" };

    env.THEME.bindToggle(button, icon);
    assert.equal(icon.innerHTML, env.THEME.ICONS.system);
    assert.equal(button.title, "Theme: System");
    assert.equal(attrs["aria-label"], "Switch theme, currently System");

    clicks[0]();
    assert.equal(env.THEME.mode(), "light");
    assert.equal(icon.innerHTML, env.THEME.ICONS.light);
    assert.equal(button.title, "Theme: Light");

    env.THEME.set("dark");
    assert.equal(icon.innerHTML, env.THEME.ICONS.dark);
    assert.equal(button.title, "Theme: Dark");
    assert.equal(attrs["aria-label"], "Switch theme, currently Dark");
});
