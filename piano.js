/**
 * Piano — builds the keyboard, handles mouse / touch / computer keyboard
 * input and emits coloured smoke into the fluid for every held note.
 */

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const BLACK = new Set([1, 3, 6, 8, 10]);

// Real keyboard geometry (in white-key widths)
const WHITE_KEY_LENGTH = 6.4;     // length / width of a white key (150 mm / 23.5 mm)
const BLACK_KEY_WIDTH = 0.58;     // 13.7 mm / 23.5 mm
// Offset of each black key's centre from the gap between its two white keys
const BLACK_OFFSET = { 1: -0.12, 3: 0.12, 6: -0.15, 8: 0, 10: 0.15 };

// Physical key positions (KeyboardEvent.code) → semitone offset from the
// current octave. Using `code` means it works the same on QWERTY and AZERTY.
const KEY_OFFSETS = {
    KeyA: 0, KeyW: 1, KeyS: 2, KeyE: 3, KeyD: 4, KeyF: 5, KeyT: 6, KeyG: 7,
    KeyY: 8, KeyH: 9, KeyU: 10, KeyJ: 11, KeyK: 12, KeyO: 13, KeyL: 14,
    KeyP: 15, Semicolon: 16, Quote: 17,
};
const QWERTY_LABELS = {
    KeyA: 'A', KeyW: 'W', KeyS: 'S', KeyE: 'E', KeyD: 'D', KeyF: 'F', KeyT: 'T',
    KeyG: 'G', KeyY: 'Y', KeyH: 'H', KeyU: 'U', KeyJ: 'J', KeyK: 'K', KeyO: 'O',
    KeyL: 'L', KeyP: 'P', Semicolon: ';', Quote: "'", KeyZ: 'Z', KeyX: 'X',
};

class Piano {
    constructor({ container, audio, fluid, statusEl }) {
        this.hueShift = Math.random(); // turning colour palette (see noteHue), random start
        this.container = container;
        this.audio = audio;
        this.fluid = fluid;
        this.statusEl = statusEl;

        this.keys = new Map();       // midi -> HTMLElement
        this.holders = new Map();    // midi -> Set of input sources holding it
        this.active = new Map();     // midi -> { age, velocity }
        this.pointers = new Map();   // pointerId -> midi | null
        this.heldCodes = new Map();  // KeyboardEvent.code -> midi
        this.labels = { ...QWERTY_LABELS };
        this.baseMidi = 60;          // computer keyboard starts on C4

        this.build();
        this.bindEvents();
        this.loadKeyboardLayout();
    }

    /* ---------------- Layout ---------------- */

    range() {
        // The full 88-key keyboard: A0 → C8.
        return [21, 108];
    }

    build() {
        const [lo, hi] = this.range();
        this.lo = lo;
        this.hi = hi;
        this.container.textContent = '';
        this.keys.clear();

        const whites = [];
        for (let m = lo; m <= hi; m++) if (!BLACK.has(m % 12)) whites.push(m);
        const whiteW = 100 / whites.length;

        // Real piano proportions: a white key is ~23.5 mm wide and ~150 mm long.
        // The keyboard keeps that ratio; it shrinks in width if the screen is too short.
        const ratio = `${whites.length} / ${WHITE_KEY_LENGTH}`;
        this.container.style.aspectRatio = ratio;
        this.container.style.width = `min(100%, calc(var(--piano-max-h) * ${ratio}))`;

        let whiteIndex = 0;
        for (let m = lo; m <= hi; m++) {
            const isBlack = BLACK.has(m % 12);
            const el = document.createElement('div');
            el.className = `key ${isBlack ? 'black' : 'white'}`;
            el.dataset.midi = m;
            el.setAttribute('aria-label', NOTE_NAMES[m % 12] + (Math.floor(m / 12) - 1));

            const label = document.createElement('span');
            label.className = 'label';
            el.appendChild(label);

            if (isBlack) {
                // Black keys: ~58% of a white key's width, not centred on the
                // gap but shifted like on a real keyboard (C#/D# apart, F#/A# apart).
                const bw = whiteW * BLACK_KEY_WIDTH;
                const center = (whiteIndex + BLACK_OFFSET[m % 12]) * whiteW;
                el.style.left = `${center - bw / 2}%`;
                el.style.width = `${bw}%`;
            } else {
                el.style.left = `${whiteIndex * whiteW}%`;
                el.style.width = `${whiteW}%`;
                whiteIndex++;
            }
            this.container.appendChild(el);
            this.keys.set(m, el);
        }

        this.baseMidi = Math.min(Math.max(this.baseMidi, lo), hi - 12);
        this.refreshLabels();
        requestAnimationFrame(() => this.centerOn(60));
    }

    /** On small screens the keyboard scrolls horizontally: centre it on a note. */
    centerOn(midi) {
        const wrap = this.container.parentElement;
        const el = this.keys.get(midi);
        if (!wrap || !el || wrap.scrollWidth <= wrap.clientWidth) return;
        wrap.scrollLeft = el.offsetLeft + el.offsetWidth / 2 - wrap.clientWidth / 2;
    }

    /**
     * Living colour of a note: its place in the keyboard rainbow, plus a palette
     * that slowly turns over time, plus a drift while the key is held.
     */
    noteHue(midi, age = 0, offset = 0) {
        const h = this.hue(midi) + this.hueShift + offset + age * 0.1;
        return h - Math.floor(h);
    }

    hue(midi) {
        // Rainbow from red (low) to violet (high)
        return Math.min(1, Math.max(0, (midi - 21) / 87)) * 0.83;
    }

    refreshLabels() {
        const codeFor = new Map();
        for (const [code, off] of Object.entries(KEY_OFFSETS)) {
            const m = this.baseMidi + off;
            if (!codeFor.has(m)) codeFor.set(m, code);
        }
        for (const [m, el] of this.keys) {
            const code = codeFor.get(m);
            el.firstChild.textContent = code ? (this.labels[code] || '').toUpperCase() : '';
        }
        if (this.statusEl) {
            const down = this.labels.KeyZ?.toUpperCase() || 'Z';
            const up = this.labels.KeyX?.toUpperCase() || 'X';
            this.statusEl.textContent =
                `Mouse, touch or keyboard · ${down} / ${up}: octave (C${Math.floor(this.baseMidi / 12) - 1}) · Space: sustain`;
        }
    }

    async loadKeyboardLayout() {
        // Show the real characters of the user's layout (e.g. AZERTY) when supported.
        try {
            if (!navigator.keyboard?.getLayoutMap) return;
            const map = await navigator.keyboard.getLayoutMap();
            for (const code of Object.keys(this.labels)) {
                const ch = map.get(code);
                if (ch) this.labels[code] = ch;
            }
            this.refreshLabels();
        } catch (_) { /* not available (e.g. inside an iframe) */ }
    }

    /* ---------------- Input ---------------- */

    bindEvents() {
        const c = this.container;

        c.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 && e.pointerType === 'mouse') return;
            e.preventDefault();
            this.audio.unlock();
            try { c.setPointerCapture(e.pointerId); } catch (_) { }
            const m = this.keyAt(e.clientX, e.clientY);
            this.pointers.set(e.pointerId, m);
            if (m != null) this.press(m, 'p' + e.pointerId, this.velocityFromPointer(e, m));
        });

        c.addEventListener('pointermove', (e) => {
            if (!this.pointers.has(e.pointerId)) return;
            const prev = this.pointers.get(e.pointerId);
            const m = this.keyAt(e.clientX, e.clientY);
            if (m === prev) return;
            if (prev != null) this.release(prev, 'p' + e.pointerId);
            if (m != null) this.press(m, 'p' + e.pointerId, this.velocityFromPointer(e, m));
            this.pointers.set(e.pointerId, m);
        });

        const end = (e) => {
            if (!this.pointers.has(e.pointerId)) return;
            const m = this.pointers.get(e.pointerId);
            if (m != null) this.release(m, 'p' + e.pointerId);
            this.pointers.delete(e.pointerId);
        };
        c.addEventListener('pointerup', end);
        c.addEventListener('pointercancel', end);
        c.addEventListener('lostpointercapture', end);
        c.addEventListener('contextmenu', (e) => e.preventDefault());

        window.addEventListener('keydown', (e) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            if (e.target.closest?.('select, input, textarea')) return;
            if (e.code === 'Space') {
                e.preventDefault();
                if (!e.repeat) { this.audio.unlock(); this.audio.setSustain(true); }
                return;
            }
            if (e.repeat) return;
            if (e.code === 'KeyZ' || e.code === 'KeyX') {
                this.shiftOctave(e.code === 'KeyZ' ? -1 : 1);
                return;
            }
            const off = KEY_OFFSETS[e.code];
            if (off === undefined) return;
            e.preventDefault();
            const m = this.baseMidi + off;
            this.heldCodes.set(e.code, m);
            this.audio.unlock();
            this.press(m, 'k' + e.code, 0.7);
        });

        window.addEventListener('keyup', (e) => {
            if (e.code === 'Space') { this.audio.setSustain(false); return; }
            const m = this.heldCodes.get(e.code);
            if (m === undefined) return;
            this.heldCodes.delete(e.code);
            this.release(m, 'k' + e.code);
        });

        // Never leave notes stuck when the window loses focus.
        window.addEventListener('blur', () => this.releaseAll());
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) this.releaseAll();
        });
    }

    keyAt(x, y) {
        const el = document.elementFromPoint(x, y)?.closest('.key');
        return el && this.container.contains(el) ? Number(el.dataset.midi) : null;
    }

    velocityFromPointer(e, midi) {
        // Pressing closer to the front of the key plays louder.
        const r = this.keys.get(midi).getBoundingClientRect();
        const t = (e.clientY - r.top) / r.height;
        return Math.min(1, Math.max(0.3, 0.35 + 0.65 * t));
    }

    shiftOctave(dir) {
        const next = this.baseMidi + dir * 12;
        if (next < this.lo || next > this.hi - 12) return;
        this.baseMidi = next;
        this.refreshLabels();
    }

    /* ---------------- Notes ---------------- */

    /** `silent`: light the key + emit smoke only (sound already scheduled by the player). */
    press(midi, source, velocity, { silent = false } = {}) {
        let set = this.holders.get(midi);
        if (!set) this.holders.set(midi, (set = new Set()));
        const first = set.size === 0;
        set.add(source);
        if (!first) return;

        if (!silent) this.audio.noteOn(midi, velocity);
        this.onnote?.(midi, velocity);
        // Every press gets its own twist of colour, so repeated notes never look the same.
        const offset = (Math.random() - 0.5) * 0.4;
        this.keys.get(midi)?.classList.add('active');
        this.active.set(midi, { age: 0, velocity, offset });
        this.emit(midi, velocity, true);
    }

    release(midi, source, { silent = false } = {}) {
        const set = this.holders.get(midi);
        if (!set || !set.delete(source) || set.size > 0) return;
        if (!silent) this.audio.noteOff(midi);
        this.keys.get(midi)?.classList.remove('active');
        this.active.delete(midi);
    }

    /** Release every note held by the user (the melody player manages its own). */
    releaseAll() {
        for (const [midi, set] of this.holders) {
            for (const src of [...set]) {
                if (!src.startsWith('auto')) this.release(midi, src);
            }
        }
        this.pointers.clear();
        this.heldCodes.clear();
        this.audio.setSustain(false);
    }

    /** Called every frame. */
    update(dt) {
        this.splatBudget = { burst: 18, hold: 32 };   // max smoke splats per frame
        // The whole palette turns: one full turn of the colour wheel in ~20 s.
        this.hueShift = (this.hueShift + dt / 20) % 1;
        for (const [midi, info] of this.active) {
            info.age += dt;
            const intensity = info.velocity * (0.3 + 0.7 * Math.exp(-info.age * 2.5));
            this.emit(midi, intensity, false);
        }
    }

    emit(midi, intensity, burst) {
        if (!this.fluid) return;
        const budget = this.splatBudget;
        if (budget) {
            const k = burst ? 'burst' : 'hold';
            if (budget[k] <= 0) return;
            budget[k]--;
        }
        const el = this.keys.get(midi);
        if (!el) return;   // note played outside the visible range

        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = Math.min(r.top, window.innerHeight - 2);   // keyboard hidden: bottom of the screen
        const info = this.active.get(midi);
        const [cr, cg, cb] = FluidSim.hsv(this.noteHue(midi, info?.age ?? 0, info?.offset ?? 0), 0.9, 1);

        const radius = Math.max(r.width, 14) * (burst ? 0.65 : 0.4);
        const amount = burst ? 1.35 * intensity : 0.26 * intensity;
        const vy = burst ? 520 * intensity : 60 * intensity;
        const vx = (Math.random() - 0.5) * (burst ? 120 : 30);

        this.fluid.splat(x, y, vx, vy, [cr * amount, cg * amount, cb * amount], radius);
    }
}
