const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '..', 'renderer-idle-lock.js'), 'utf8');
const idleTimeout = 180000;

function idleApp() {
    let now = 1000;
    let nextTimer = 1;
    const timers = new Map();
    const classes = new Set();
    const listeners = new Map();
    const windowListeners = new Map();
    let document;

    function element(parent = null) {
        const attributes = new Map();
        const handlers = new Map();
        const node = {
            parent, handlers, isConnected: true, inert: false, hidden: false,
            setAttribute: (name, value) => attributes.set(name, value),
            removeAttribute: name => attributes.delete(name),
            getAttribute: name => attributes.get(name) ?? null,
            contains(target) {
                for (let current = target; current; current = current.parent) {
                    if (current === node) return true;
                }
                return false;
            },
            addEventListener: (type, handler) => handlers.set(type, handler),
            focus() { document.activeElement = node; },
            click() { dispatch('click', node); }
        };
        return node;
    }

    const content = element();
    const screen = element();
    screen.hidden = true;
    const unlockButton = element(screen);
    const buttonIcon = element(unlockButton);
    const photoControl = element(content);
    photoControl.score = 3;
    const elements = { appContent: content, appIdleLock: screen, unlockAppBtn: unlockButton };
    document = {
        activeElement: photoControl,
        body: { classList: { add: name => classes.add(name), remove: name => classes.delete(name) } },
        getElementById: id => elements[id],
        addEventListener(type, handler, options) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push({ handler, capture: options?.capture === true });
        }
    };
    const context = vm.createContext({
        document,
        window: { addEventListener: (type, handler) => windowListeners.set(type, handler) },
        Date: { now: () => now },
        setTimeout(callback, delay) {
            const id = nextTimer++;
            timers.set(id, { callback, at: now + delay });
            return id;
        },
        clearTimeout: id => timers.delete(id)
    });
    vm.runInContext(source, context);
    const controller = context.bindAppIdleLock();

    function dispatch(type, target = photoControl, options = {}) {
        let stopped = false;
        const event = {
            type, target, cancelable: true, defaultPrevented: false,
            preventDefault() { this.defaultPrevented = true; },
            stopPropagation() { stopped = true; },
            stopImmediatePropagation() { stopped = true; },
            ...options
        };
        const entries = listeners.get(type) || [];
        for (const { handler } of entries.filter(entry => entry.capture)) {
            handler(event);
            if (stopped) return event;
        }
        for (let node = target; node && !stopped; node = node.parent) {
            node.handlers?.get(type)?.(event);
        }
        if (!stopped) {
            for (const { handler } of entries.filter(entry => !entry.capture)) {
                handler(event);
                if (stopped) break;
            }
        }
        return event;
    }

    function advance(milliseconds) {
        const end = now + milliseconds;
        while (true) {
            const next = [...timers].filter(([, timer]) => timer.at <= end)
                .sort((a, b) => a[1].at - b[1].at)[0];
            if (!next) break;
            const [id, timer] = next;
            now = timer.at;
            timers.delete(id);
            timer.callback();
        }
        now = end;
    }

    return {
        controller, content, screen, unlockButton, buttonIcon, photoControl, document, classes,
        dispatch, advance, timers,
        suspend: milliseconds => { now += milliseconds; },
        focusWindow: () => windowListeners.get('focus')()
    };
}

test('three minutes of inactivity locks every content surface and moves focus to Unlock', () => {
    const app = idleApp();
    app.advance(idleTimeout - 1);
    assert.equal(app.controller.isLocked(), false);
    app.advance(1);
    assert.equal(app.controller.isLocked(), true);
    assert.equal(app.classes.has('app-locked'), true);
    assert.equal(app.screen.hidden, false);
    assert.equal(app.content.inert, true);
    assert.equal(app.content.getAttribute('aria-hidden'), 'true');
    assert.equal(app.document.activeElement, app.unlockButton);
});

test('mouse, keyboard, scrolling and form input renew inactivity without creating extra timers', () => {
    const app = idleApp();
    for (const type of ['pointermove', 'pointerdown', 'wheel', 'keydown', 'input', 'change']) {
        app.advance(idleTimeout - 2);
        app.dispatch(type);
        app.advance(1);
        assert.equal(app.controller.isLocked(), false, type);
        assert.equal(app.timers.size, 1);
    }
    app.advance(idleTimeout - 1);
    assert.equal(app.controller.isLocked(), true);
});

test('a locked screen blocks ordinary keys and background clicks without dismissing it', () => {
    const app = idleApp();
    let actions = 0;
    for (const type of ['keydown', 'click', 'dblclick', 'wheel', 'contextmenu']) {
        app.document.addEventListener(type, () => { actions++; });
    }
    app.advance(idleTimeout);
    for (const key of ['ArrowDown', 'ArrowUp', 'Delete', 'Escape', 'f', '1']) {
        assert.equal(app.dispatch('keydown', app.unlockButton, { key }).defaultPrevented, true);
    }
    for (const type of ['pointermove', 'click', 'dblclick', 'wheel', 'contextmenu']) {
        app.dispatch(type, app.content);
    }
    assert.equal(app.controller.isLocked(), true);
    assert.equal(actions, 0);
    assert.equal(app.photoControl.score, 3);
});

test('only the unlock control restores content and focus, then starts a fresh three minutes', () => {
    const app = idleApp();
    app.advance(idleTimeout);
    app.advance(idleTimeout);
    app.dispatch('click', app.buttonIcon);
    assert.equal(app.controller.isLocked(), false);
    assert.equal(app.screen.hidden, true);
    assert.equal(app.content.inert, false);
    assert.equal(app.content.getAttribute('aria-hidden'), null);
    assert.equal(app.classes.has('app-locked'), false);
    assert.equal(app.document.activeElement, app.photoControl);
    assert.equal(app.photoControl.score, 3);
    app.advance(idleTimeout - 1);
    assert.equal(app.controller.isLocked(), false);
    app.advance(1);
    assert.equal(app.controller.isLocked(), true);
});

test('delayed timers after sleep cannot let the first keyboard action bypass the lock', () => {
    const app = idleApp();
    let deletes = 0;
    app.document.addEventListener('keydown', () => { deletes++; });
    app.suspend(idleTimeout + 10000);
    app.dispatch('keydown', app.photoControl, { key: 'Delete' });
    assert.equal(app.controller.isLocked(), true);
    assert.equal(deletes, 0);
});

test('window focus and visibility changes check elapsed time without counting as activity', () => {
    const app = idleApp();
    app.advance(idleTimeout - 1);
    app.focusWindow();
    app.dispatch('visibilitychange', app.content);
    app.advance(1);
    assert.equal(app.controller.isLocked(), true);

    const resumed = idleApp();
    resumed.suspend(idleTimeout);
    resumed.focusWindow();
    assert.equal(resumed.controller.isLocked(), true);
});

test('Unlock supports keyboard activation and traps Tab without triggering gallery shortcuts', () => {
    for (const key of ['Enter', ' ']) {
        const app = idleApp();
        let shortcuts = 0;
        app.document.addEventListener('keydown', () => { shortcuts++; });
        app.advance(idleTimeout);
        app.dispatch('keydown', app.unlockButton, { key: 'Tab', shiftKey: true });
        assert.equal(app.document.activeElement, app.unlockButton);
        app.dispatch('keydown', app.unlockButton, { key, repeat: true });
        assert.equal(app.controller.isLocked(), true);
        app.dispatch('keydown', app.unlockButton, { key });
        assert.equal(app.controller.isLocked(), false);
        assert.equal(shortcuts, 0);
    }
});
