/**
 * Melody notation + player.
 *
 * Notation (one string per hand/voice):
 *   "E5/s D#5 E5 | A4/e r/s C4+E4+A4/q. | Eb4/h~ | Eb4/h"
 *   - NOTE = letter, optional # or b, octave (C4 = middle C). "r" = rest.
 *   - Chords: notes joined with "+".
 *   - Duration after "/": w h q e s (whole … sixteenth), "." = dotted.
 *     When omitted, the previous duration is reused.
 *   - "~" at the end ties the note into the next identical one.
 *   - "|" bar lines are only for readability / validation.
 * A voice can also be an array of parts: { s: "...", shift: 12 } transposes.
 */

const DURATIONS = { w: 4, h: 2, q: 1, e: 0.5, s: 0.25, t: 0.125 };
const NOTE_BASE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

function noteToMidi(name) {
    const m = /^([A-G])([#b]?)(\d)$/.exec(name);
    if (!m) throw new Error(`Invalid note "${name}"`);
    const acc = m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0;
    return NOTE_BASE[m[1]] + acc + (Number(m[3]) + 1) * 12;
}

function parseVoice(voice) {
    const parts = (Array.isArray(voice) ? voice : [voice])
        .map(p => (typeof p === 'string' ? { s: p, shift: 0 } : { shift: 0, ...p }));
    const events = [];
    const bars = [];
    let t = 0;
    let dur = 1;
    let tiePending = false;

    for (const { s, shift } of parts) {
        for (let tok of s.split(/\s+/).filter(Boolean)) {
            if (tok === '|') { bars.push(t); continue; }
            const tie = tok.endsWith('~');
            if (tie) tok = tok.slice(0, -1);

            const [pitch, d] = tok.split('/');
            if (d) {
                const base = DURATIONS[d[0]];
                if (base === undefined || d.length > 2 || (d[1] && d[1] !== '.')) {
                    throw new Error(`Invalid duration in "${tok}"`);
                }
                dur = d[1] === '.' ? base * 1.5 : base;
            }

            if (pitch !== 'r') {
                const midis = pitch.split('+').map(n => noteToMidi(n) + shift);
                const prev = events[events.length - 1];
                const continues = tiePending && prev &&
                    Math.abs(prev.start + prev.dur - t) < 1e-6 &&
                    prev.midis.join() === midis.join();
                if (continues) prev.dur += dur;
                else events.push({ start: t, dur, midis });
            }
            tiePending = tie;
            t += dur;
        }
    }
    return { events, length: t, bars };
}

/**
 * Plays a song with sample-accurate timing: notes are scheduled slightly ahead
 * on the AudioContext clock (a "lookahead scheduler"), so the rhythm never
 * depends on the screen frame rate. Keys and smoke follow that same clock.
 */
class MelodyPlayer {
    constructor(piano, audio) {
        this.piano = piano;
        this.audio = audio;
        this.playing = false;
        this.song = null;
        this.onchange = null;      // called with (playing:boolean)
        this.uid = 0;
        this.LOOKAHEAD = 0.12;     // seconds scheduled in advance
        this.TICK_MS = 25;
    }

    /** Tempo (quarter notes per minute) at a given beat; `bpm` may be a function. */
    bpmAt(beat) {
        const b = this.song.bpm;
        if (typeof b !== 'function') return b;
        const v = b(Math.max(0, beat));   // lead-in has a negative beat
        return Number.isFinite(v) && v > 0 ? v : 60;
    }

    play(song) {
        this.stop();
        this.song = song;
        this.actions = [];

        for (const n of MelodyPlayer.notes(song)) {
            const velocity = song.velocity
                ? song.velocity(n)
                : n.midiVel > 0
                    ? Math.min(1, n.midiVel / 127 + 0.05)            // dynamics written in the score
                    : song.voiceVelocity?.[n.voice] ?? (n.voice === 0 ? 0.85 : 0.55);
            // Small gap before the end so repeated notes re-articulate.
            const gap = Math.min(0.08, n.dur * 0.1);
            const src = 'auto' + this.uid++;
            this.actions.push({ beat: n.start, on: true, midi: n.midi, src, velocity, voice: n.voice });
            this.actions.push({ beat: n.start + n.dur - gap, on: false, midi: n.midi, src });
        }
        // Chronological; at equal times, note-offs before note-ons.
        this.actions.sort((a, b) => a.beat - b.beat || a.on - b.on);
        // Fireworks follow either every note of chosen voices (song.fireworks.voices)
        // or only left-hand bass notes on strong beats.
        const fw = song.fireworks;
        this.accents = fw?.voices
            ? MelodyPlayer.findAccents(this.actions, song.meter || 4, a => fw.voices.includes(a.voice), song.pickup || 0, 0)
            : MelodyPlayer.findAccents(this.actions, song.meter || 4, MelodyPlayer.bassTest(song), song.pickup || 0);
        // Pitch range of those notes, so effects can be placed by pitch
        const mids = this.accents.map(a => a.midi);
        this.accentRange = { lo: Math.min(...mids), hi: Math.max(...mids) };
        this.accentIndex = 0;

        this.index = 0;
        this.cursorBeat = -0.25;   // short lead-in
        this.cursorTime = null;    // set on the first scheduling pass
        this.sounding = new Map(); // midi -> number of scheduled voices holding it
        this.visual = [];          // { time, on, midi, src, velocity } waiting for display
        this.shown = new Map();    // src -> midi currently lit by the player
        this.playing = true;
        this.audio.unlock();
        this.timer = setInterval(() => this._schedule(), this.TICK_MS);
        this._schedule();
        this.onchange?.(true);
    }

    /** Flat list of { start, dur, midi, voice } for a song in either format. */
    static notes(song) {
        const out = [];
        if (song.events) {
            // Pre-computed (converted from MIDI): [start, dur, midi, voice(, midiVelocity), ...]
            const e = song.events;
            const stride = song.stride || 4;
            for (let i = 0; i < e.length; i += stride) {
                out.push({
                    start: e[i], dur: e[i + 1], midi: e[i + 2], voice: e[i + 3],
                    midiVel: stride > 4 ? e[i + 4] : 0,
                });
            }
        } else {
            song.voices.forEach((voice, vi) => {
                for (const ev of parseVoice(voice).events) {
                    for (const midi of ev.midis) out.push({ start: ev.start, dur: ev.dur, midi, voice: vi });
                }
            });
        }
        return out;
    }

    /** Which notes belong to the left hand (bass) for a song. */
    static bassTest(song) {
        if (song.bassVoices) return a => song.bassVoices.includes(a.voice);
        if (song.voices && song.voices.length > 1) return a => a.voice >= 1;
        return a => a.midi < 55;   // single line: low notes only
    }

    /**
     * Left-hand bass notes on strong beats (bar start, or middle of the bar),
     * used to synchronise visual effects: [{ beat, midi, velocity, strength }].
     */
    static findAccents(actions, meter, isBass, pickup = 0, minStrength = 0.6) {
        const byBeat = new Map();
        for (const a of actions) {
            if (!a.on || !isBass(a)) continue;
            const key = Math.round(a.beat * 1000);
            const g = byBeat.get(key) || { beat: a.beat, velocity: 0, midi: a.midi };
            g.velocity = Math.max(g.velocity, a.velocity);
            g.midi = Math.min(g.midi, a.midi);     // lowest bass note
            byBeat.set(key, g);
        }
        const out = [];
        const eps = 1e-6;
        for (const g of byBeat.values()) {
            // Bars start after the upbeat (pickup), if any
            const pos = (((g.beat - pickup) % meter) + meter) % meter;
            const downbeat = pos < eps || meter - pos < eps;
            const midBar = meter % 2 === 0 && Math.abs(pos - meter / 2) < eps;
            const strength = (downbeat ? 1 : midBar ? 0.6 : 0) + (g.velocity >= 0.7 ? 0.2 : 0);
            if (strength >= minStrength) out.push({ ...g, strength });
        }
        return out.sort((a, b) => a.beat - b.beat);
    }

    /**
     * Seconds elapsed between two beats. Integrated on a fixed grid of
     * quarter-beats so every caller gets exactly the same answer, even when
     * the tempo changes (accelerando).
     */
    secondsBetween(fromBeat, toBeat) {
        const map = this.song.tempo;   // [[beat, bpm], ...] from the score: exact integration
        if (map) {
            let t = 0;
            let b = fromBeat;
            for (let i = 0; i < map.length && b < toBeat; i++) {
                const segEnd = i + 1 < map.length ? map[i + 1][0] : Infinity;
                if (segEnd <= b) continue;
                const e = Math.min(toBeat, segEnd);
                t += (e - b) * 60 / map[i][1];
                b = e;
            }
            return t;
        }
        if (typeof this.song.bpm !== 'function') return (toBeat - fromBeat) * 60 / this.song.bpm;
        const grid = 0.25;
        let t = 0;
        let b = fromBeat;
        while (b < toBeat - 1e-9) {
            const next = Math.min(toBeat, (Math.floor(b / grid + 1e-9) + 1) * grid);
            t += (next - b) * 60 / this.bpmAt((Math.floor(b / grid + 1e-9) + 0.5) * grid);
            b = next;
        }
        return t;
    }

    /** AudioContext time at which a future beat will sound (null if unknown). */
    timeOfBeat(beat) {
        if (!this.playing || this.cursorTime === null || beat < this.cursorBeat) return null;
        return this.cursorTime + this.secondsBetween(this.cursorBeat, beat);
    }

    /** Every accent sounding between two AudioContext times, with its time. */
    accentsBetween(fromTime, toTime) {
        if (!this.playing || this.cursorTime === null) return [];
        while (this.accentIndex < this.accents.length &&
            this.accents[this.accentIndex].beat < this.cursorBeat) this.accentIndex++;
        const out = [];
        for (let i = this.accentIndex; i < this.accents.length; i++) {
            const t = this.timeOfBeat(this.accents[i].beat);
            if (t === null) continue;
            if (t > toTime) break;
            if (t >= fromTime) out.push({ ...this.accents[i], time: t });
        }
        return out;
    }

    /** The strongest accent sounding between two AudioContext times, if any. */
    upcomingAccent(fromTime, toTime) {
        if (!this.playing || this.cursorTime === null) return null;
        while (this.accentIndex < this.accents.length &&
            this.accents[this.accentIndex].beat < this.cursorBeat) this.accentIndex++;
        let best = null;
        for (let i = this.accentIndex; i < this.accents.length; i++) {
            const acc = this.accents[i];
            const t = this.timeOfBeat(acc.beat);
            if (t === null) continue;
            if (t > toTime) break;
            if (t >= fromTime && (!best || acc.strength > best.strength)) best = { ...acc, time: t };
        }
        return best;
    }

    _schedule() {
        if (!this.playing) return;
        // Song clock: keeps running even before the browser allows sound, so the
        // song plays visually on its own and the sound joins in on the first gesture.
        const now = this.audio.now();
        const audible = this.audio.running;
        if (this.cursorTime === null) this.cursorTime = now + 0.05;

        const horizon = now + this.LOOKAHEAD;
        const actions = this.actions;
        while (this.index < actions.length) {
            const a = actions[this.index];
            const t = this.cursorTime + this.secondsBetween(this.cursorBeat, a.beat);
            if (t > horizon) break;
            this.cursorBeat = a.beat;
            this.cursorTime = t;
            this.index++;

            // Audio: reference-count notes so overlapping voices on the same key
            // (e.g. two violins in unison) don't cut each other off.
            const count = this.sounding.get(a.midi) || 0;
            if (a.on) {
                if (audible) {
                    this.audio.noteOn(a.midi, a.velocity, t);
                    this.sounding.set(a.midi, count + 1);
                }
            } else if (count > 0) {
                if (count === 1) {
                    this.sounding.delete(a.midi);
                    this.audio.noteOff(a.midi, t);
                } else {
                    this.sounding.set(a.midi, count - 1);
                }
            }
            this.visual.push({ ...a, time: t });
        }
        if (this.index >= actions.length && this.visual.length === 0 &&
            now > this.cursorTime) {
            this.stop();
        }
    }

    /** Called every animation frame: light keys / emit smoke in sync with the sound. */
    update() {
        if (!this.playing) return;
        const now = this.audio.now();
        while (this.visual.length && this.visual[0].time <= now) {
            const a = this.visual.shift();
            if (a.on) {
                this.piano.press(a.midi, a.src, a.velocity, { silent: true });
                this.shown.set(a.src, a.midi);
            } else {
                this.piano.release(a.midi, a.src, { silent: true });
                this.shown.delete(a.src);
            }
        }
    }

    /** Beat reached `sec` seconds after beat 0 (inverse of secondsBetween). */
    beatAtSeconds(sec) {
        let lo = 0;
        let hi = this.actions.length ? this.actions[this.actions.length - 1].beat : 0;
        if (this.secondsBetween(0, hi) <= sec) return hi;
        for (let k = 0; k < 40; k++) {
            const mid = (lo + hi) / 2;
            if (this.secondsBetween(0, mid) < sec) lo = mid; else hi = mid;
        }
        return hi;
    }

    /** Jump forwards (+) or backwards (-) by a number of seconds. */
    seek(delta) {
        if (!this.playing || this.cursorTime === null) return;
        const now = this.audio.now();
        // Position in the song right now, in seconds from beat 0
        const head = this.cursorBeat >= 0 ? this.secondsBetween(0, this.cursorBeat) : this.cursorBeat * 60 / this.bpmAt(0);
        const pos = head - (this.cursorTime - now);
        const target = Math.max(0, pos + delta);
        const beat = this.beatAtSeconds(target);
        const last = this.actions[this.actions.length - 1];
        if (!last || beat >= last.beat) { this.stop(); return; }

        // Silence what is sounding or already scheduled, clear the keys
        for (const midi of this.sounding.keys()) this.audio.noteOff(midi);
        this.sounding.clear();
        for (const [src, midi] of this.shown) this.piano.release(midi, src, { silent: true });
        this.shown.clear();
        this.visual = [];

        // Resume from the first note at or after the target beat
        let i = 0;
        while (i < this.actions.length && (this.actions[i].beat < beat - 1e-9 || !this.actions[i].on && this.actions[i].beat <= beat + 1e-9)) i++;
        this.index = i;
        this.cursorBeat = beat;
        this.cursorTime = now + 0.05;
        this.accentIndex = 0;
        this.uid++;   // fireworks planned on the old timeline are re-planned
        this._schedule();
    }

    stop() {
        if (!this.playing) return;
        this.playing = false;
        clearInterval(this.timer);
        // Silence everything already scheduled, including notes not started yet.
        for (const midi of this.sounding.keys()) this.audio.noteOff(midi);
        this.sounding.clear();
        for (const [src, midi] of this.shown) this.piano.release(midi, src, { silent: true });
        this.shown.clear();
        this.visual = [];
        this.onchange?.(false);
    }
}

if (typeof module !== 'undefined') module.exports = { parseVoice, noteToMidi, MelodyPlayer };
