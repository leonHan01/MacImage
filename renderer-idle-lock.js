const APP_IDLE_TIMEOUT_MS = 3 * 60 * 1000;

function bindAppIdleLock() {
    const content = document.getElementById('appContent');
    const screen = document.getElementById('appIdleLock');
    const unlockButton = document.getElementById('unlockAppBtn');
    let lastActivityAt = Date.now();
    let timer;
    let locked = false;
    let previousFocus = null;

    function lock() {
        clearTimeout(timer);
        locked = true;
        previousFocus = document.activeElement;
        document.body.classList.add('app-locked');
        content.inert = true;
        content.setAttribute('aria-hidden', 'true');
        screen.hidden = false;
        unlockButton.focus({ preventScroll: true });
    }

    function checkDeadline() {
        if (locked) return;
        clearTimeout(timer);
        const remaining = APP_IDLE_TIMEOUT_MS - (Date.now() - lastActivityAt);
        if (remaining <= 0) lock();
        else timer = setTimeout(checkDeadline, remaining);
    }

    function unlock(event) {
        event.preventDefault();
        event.stopPropagation();
        if (!locked) return;
        locked = false;
        lastActivityAt = Date.now();
        content.inert = false;
        content.removeAttribute('aria-hidden');
        document.body.classList.remove('app-locked');
        screen.hidden = true;
        if (previousFocus?.isConnected && content.contains(previousFocus)) {
            previousFocus.focus({ preventScroll: true });
        }
        previousFocus = null;
        checkDeadline();
    }

    function blockInteraction(event) {
        if (event.cancelable) event.preventDefault();
        event.stopImmediatePropagation();
    }

    function handleInteraction(event) {
        const wasLocked = locked;
        // Check before recording input: returning after sleep must not skip the lock.
        if (!locked && Date.now() - lastActivityAt >= APP_IDLE_TIMEOUT_MS) lock();
        if (!locked) {
            lastActivityAt = Date.now();
            return;
        }

        if (!wasLocked) {
            blockInteraction(event);
            return;
        }
        const targetsUnlock = unlockButton.contains(event.target);
        if (event.type === 'keydown') {
            blockInteraction(event);
            if (event.key === 'Tab') unlockButton.focus({ preventScroll: true });
            const isActivation = event.key === 'Enter' || event.key === ' ';
            if (targetsUnlock && isActivation && !event.repeat &&
                !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
                unlockButton.click();
            }
            return;
        }
        if (targetsUnlock && ['pointerdown', 'pointerup', 'click'].includes(event.type)) return;
        blockInteraction(event);
    }

    // Only actual interface input renews the deadline; rendering/downloads do not.
    for (const type of [
        'pointermove', 'pointerdown', 'pointerup', 'click', 'dblclick', 'contextmenu',
        'wheel', 'keydown', 'keyup', 'input', 'change', 'dragstart', 'drop'
    ]) {
        document.addEventListener(type, handleInteraction, { capture: true, passive: false });
    }
    document.addEventListener('visibilitychange', checkDeadline);
    window.addEventListener('focus', checkDeadline);
    window.addEventListener('pageshow', checkDeadline);
    unlockButton.addEventListener('click', unlock);
    checkDeadline();

    return {
        isLocked() {
            checkDeadline();
            return locked;
        }
    };
}
