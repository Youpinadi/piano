/**
 * MusicVisualizer — occasional fireworks in the sky above the keyboard,
 * synchronised with the music, independent from the smoke rising from the keys.
 *
 * Sync — fireworks burst on LEFT-HAND BASS notes:
 *  - With the melody player, the score is known in advance: a rocket is
 *    launched 1–2.5 s before a bass note on a strong beat (bar start or middle
 *    of the bar) and its flight is timed on the audio clock so it bursts
 *    exactly when that bass note sounds.
 *  - When playing live, a rocket launches on one of your bass notes (below G3)
 *    and bursts on your next bass note.
 *
 * Look: every burst uses an iridescent gradient (magenta→cyan, gold→rose…),
 * a fan of sparks flying upwards, then two waves of shimmering glitter.
 * Every 2–4 seconds (often two or three at once), only while music is playing.
 */
class MusicVisualizer {
    // Iridescent gradients: [start hue, end hue] (hues may go past 1, they wrap)
    static GRADIENTS = [
        [0.83, 0.50],   // magenta → cyan
        [0.13, -0.05],  // gold → rose
        [0.55, 0.78],   // turquoise → violet
        [0.62, 0.92],   // sapphire → pink
        [0.30, 0.52],   // lime → aqua
        [0.98, 0.14],   // coral → gold
    ];

    // Notes below G3 count as left-hand bass when playing live
    static BASS_LIMIT = 55;

    constructor(fluid, audio, piano) {
        this.fluid = fluid;
        this.audio = audio;
        this.piano = piano;
        this.player = null;          // set from outside (MelodyPlayer)
        this.time = 0;
        this.level = 0;
        this.rockets = [];
        this.nextEvent = 3 + Math.random() * 3;
    }

    static iridescent(gradient, t, amount, sat = 0.8) {
        const [h0, h1] = MusicVisualizer.GRADIENTS[gradient];
        const h = (((h0 + (h1 - h0) * t) % 1) + 1) % 1;
        const [r, g, b] = FluidSim.hsv(h, sat, 1);
        return [r * amount, g * amount, b * amount];
    }

    _now() {
        return this.audio.now ? this.audio.now() : this.time;
    }

    /** A note started (from the user or the melody player), at the moment it sounds. */
    onNote(midi, velocity) {
        if (this.player?.playing) return;   // the player path is planned ahead
        if (midi >= MusicVisualizer.BASS_LIMIT) return;   // only the left hand drives fireworks

        // Live: a rising rocket bursts on your next bass note...
        const rising = this.rockets.find(r => r.live && !r.burst && this._now() - r.launch > 0.45);
        if (rising) {
            rising.burstNow = true;
            rising.power = Math.max(rising.power, 0.5 + 0.5 * velocity);
            return;
        }
        // ...and, from time to time, one of your bass notes launches a rocket.
        if (this.time >= this.nextEvent && !this.rockets.some(r => r.live && !r.burst)) {
            this._launch({ midi, power: 0.5 + 0.5 * velocity, duration: 2.2, live: true });
            this.nextEvent = this.time + 2 + Math.random() * 2;
        }
    }

    /** Smoothed overall loudness of what is heard (0..1). */
    _readLevel(dt) {
        const an = this.audio.analyser;
        if (!an) return;
        if (!this.freq || this.freq.length !== an.frequencyBinCount) {
            this.freq = new Uint8Array(an.frequencyBinCount);
        }
        an.getByteFrequencyData(this.freq);
        const binHz = this.audio.ctx.sampleRate / an.fftSize;
        const a = Math.max(1, Math.floor(30 / binHz));
        const b = Math.min(this.freq.length - 1, Math.ceil(8000 / binHz));
        let sum = 0;
        for (let i = a; i <= b; i++) sum += this.freq[i];
        const target = Math.min(1, 2.2 * sum / ((b - a + 1) * 255));
        const speed = target > this.level ? 18 : 2.5;   // fast attack, slow release
        this.level += (target - this.level) * Math.min(1, speed * dt);
    }

    /** Space available for effects (above the keyboard), in px. */
    _sky() {
        const top = this.piano.container.getBoundingClientRect().top;
        return { w: window.innerWidth, top: Math.max(120, Math.min(top, window.innerHeight)) };
    }

    update(dt) {
        if (!this.fluid) return;
        this.time += dt;
        this._readLevel(dt);
        const now = this._now();

        // Songs whose fireworks follow a whole line (e.g. the Canon's ground bass):
        // one rocket per note, each timed to burst exactly when its note sounds.
        const p = this.player;
        if (p?.playing && p.song.fireworks?.voices) {
            if (this.plannedSong !== p.song || this.plannedRun !== p.uid) {
                this.plannedSong = p.song;
                this.plannedRun = p.uid;
                this.plannedBeat = -Infinity;
            }
            const RISE = 1.3;
            for (const acc of p.accentsBetween(now + 0.25, now + RISE)) {
                if (acc.beat <= this.plannedBeat) continue;
                this.plannedBeat = acc.beat;
                const { lo, hi } = p.accentRange;
                const pitch = hi > lo ? (acc.midi - lo) / (hi - lo) : 0.5;
                this._launch({
                    midi: acc.midi,
                    power: 0.45 + 0.35 * acc.strength,
                    duration: acc.time - now,
                    burstAt: acc.time,
                    x: 0.15 + 0.7 * pitch,                    // the bass line draws itself
                    gradient: (acc.midi % 12) % MusicVisualizer.GRADIENTS.length,  // one colour per note
                    glitter: acc.strength >= 1,               // bar starts sparkle more
                });
            }
        } else if (p?.playing && this.time >= this.nextEvent) {
            // Other songs: now and then, aim a rocket at a strong bass note coming up.
            const acc = this.player.upcomingAccent(now + 1.0, now + 2.5);
            if (acc) {
                this._launch({
                    midi: acc.midi,
                    power: Math.min(1, 0.45 + 0.25 * acc.strength + 0.2 * acc.velocity),
                    duration: acc.time - now,
                    burstAt: acc.time,
                });
                // Often a second (and sometimes a third) one on the same bass note
                const extra = (Math.random() < 0.6 ? 1 : 0) + (Math.random() < 0.3 ? 1 : 0);
                for (let k = 0; k < extra; k++) {
                    this._launch({ midi: 21 + Math.random() * 87, power: 0.6 + 0.2 * Math.random(), duration: acc.time - now, burstAt: acc.time });
                }
                this.nextEvent = this.time + 1.5 + Math.random() * 2;
            } else {
                this.nextEvent = this.time + 0.4;   // look again shortly
            }
        }

        for (const r of this.rockets) this._fly(r, now);
        this.rockets = this.rockets.filter(r => !r.done);
    }

    _launch({ midi, power, duration, burstAt = null, live = false, x = null, gradient = null, glitter = true }) {
        const sky = this._sky();
        const height = sky.top * (0.45 + Math.random() * 0.25);   // how high it climbs
        this.rockets.push({
            // Bass notes sit on the left of the keyboard: spread bursts over the whole sky
            x0: sky.w * (x ?? (0.12 + 0.76 * Math.random())),
            y0: sky.top - 6,
            drift: (Math.random() - 0.5) * 40,
            height,
            duration,
            launch: this._now(),
            burstAt,
            live,
            power,
            gradient: gradient ?? Math.floor(Math.random() * MusicVisualizer.GRADIENTS.length),
            glitter,
            burst: null,
            done: false,
        });
    }

    /** Position on a decelerating climb that reaches its top at `duration`. */
    _pos(r, e) {
        const t = Math.min(e, r.duration) / r.duration;
        return { x: r.x0 + r.drift * e, y: r.y0 - r.height * (2 * t - t * t) };
    }

    _fly(r, now) {
        const e = now - r.launch;
        if (!r.burst) {
            const due = r.burstAt !== null ? now >= r.burstAt : (r.burstNow || e >= r.duration);
            const { x, y } = this._pos(r, e);
            if (!due) {
                // Climbing: thin, almost white trail pushed upwards
                this.fluid.splat(x, y, r.drift * 0.2, 140 * r.power,
                    MusicVisualizer.iridescent(r.gradient, 0, 0.03 * r.power, 0.3), 7);
                return;
            }
            this._sparks(r, x, y);
            r.burst = { x, y, time: now, waves: 0 };
            return;
        }
        // Shimmering glitter in two waves after the burst
        const since = now - r.burst.time;
        if (!r.glitter) { r.done = true; return; }
        if (r.burst.waves === 0 && since > 0.16) { this._glitter(r, 1); r.burst.waves = 1; }
        if (r.burst.waves === 1 && since > 0.38) { this._glitter(r, 0.6); r.burst.waves = 2; r.done = true; }
    }

    _sparks(r, x, y) {
        // Fan of sparks over the upper half-circle, coloured along the gradient.
        const sparks = 16;
        const speed = 420 + 360 * r.power;
        for (let i = 0; i < sparks; i++) {
            const t = i / (sparks - 1);
            const a = Math.PI * (0.06 + 0.88 * t) + (Math.random() - 0.5) * 0.1;
            const dirX = -Math.cos(a);
            const dirY = Math.sin(a);                         // fluid y points up
            const dist = 10 + Math.random() * 8;
            const s = speed * (0.75 + Math.random() * 0.5);
            this.fluid.splat(
                x + dirX * dist, y - dirY * dist,
                dirX * s, dirY * s + 60,
                MusicVisualizer.iridescent(r.gradient, t, 0.18 * r.power, 0.92),
                13 + 7 * r.power,
            );
        }
    }

    _glitter(r, strength) {
        // Small specks scattered around the burst, random hues from the gradient.
        const { x, y } = r.burst;
        for (let i = 0; i < 9; i++) {
            const a = Math.PI * Math.random();
            const d = 40 + Math.random() * 70;
            this.fluid.splat(
                x - Math.cos(a) * d, y - Math.sin(a) * d,
                (Math.random() - 0.5) * 60, 50 + Math.random() * 80,
                MusicVisualizer.iridescent(r.gradient, Math.random(), 0.13 * strength * r.power, 0.65),
                3 + Math.random() * 3,
            );
        }
    }
}
