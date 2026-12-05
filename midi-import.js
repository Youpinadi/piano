/**
 * MIDI file import: turns a Standard MIDI File (.mid) chosen by the user into a
 * song for the MelodyPlayer. Everything happens locally in the browser.
 *
 * - every (track, channel) pair becomes a voice; drums (channel 10) are skipped
 * - tempo changes and the first time signature are kept
 * - notes outside the 88 keys are moved by octaves onto the keyboard
 * - the lowest voice is treated as the left hand (fireworks burst on it)
 */
const MidiImport = (() => {
    function readVar(d, i) {
        let v = 0;
        for (;;) {
            const b = d[i++];
            v = (v << 7) | (b & 0x7f);
            if (!(b & 0x80)) return [v, i];
        }
    }

    function str(d, i, n) {
        let s = '';
        for (let k = 0; k < n; k++) s += String.fromCharCode(d[i + k]);
        return s;
    }

    function u32(d, i) { return ((d[i] << 24) | (d[i + 1] << 16) | (d[i + 2] << 8) | d[i + 3]) >>> 0; }
    function u16(d, i) { return (d[i] << 8) | d[i + 1]; }

    /** Low-level parse: { division, tempos: [[tick, usPerQuarter]], sigs, notes: [{tick, len, midi, vel, voiceKey}] } */
    function parseSMF(buffer) {
        const d = new Uint8Array(buffer);
        if (str(d, 0, 4) !== 'MThd') throw new Error("Ce n'est pas un fichier MIDI.");
        const ntrk = u16(d, 10);
        const division = u16(d, 12);
        if (division & 0x8000) throw new Error('Format de temps SMPTE non pris en charge.');
        let i = 8 + u32(d, 4);
        const tempos = [];
        const sigs = [];
        const notes = [];
        const names = {};

        for (let t = 0; t < ntrk && i < d.length; t++) {
            while (i < d.length && str(d, i, 4) !== 'MTrk') i += 8 + u32(d, i + 4);   // skip unknown chunks
            if (i >= d.length) break;
            const end = Math.min(d.length, i + 8 + u32(d, i + 4));
            let j = i + 8;
            i = end;
            let tick = 0;
            let status = 0;
            const on = new Map();

            while (j < end) {
                let delta;
                [delta, j] = readVar(d, j);
                tick += delta;
                const b = d[j];
                if (b === 0xff) {
                    const type = d[j + 1];
                    let len, k;
                    [len, k] = readVar(d, j + 2);
                    if (type === 0x51 && len === 3) tempos.push([tick, (d[k] << 16) | (d[k + 1] << 8) | d[k + 2]]);
                    else if (type === 0x58 && len >= 2) sigs.push([tick, d[k], 2 ** d[k + 1]]);
                    else if (type === 0x03 && !names[t]) names[t] = str(d, k, len).trim();
                    j = k + len;
                    continue;
                }
                if (b === 0xf0 || b === 0xf7) {
                    let len, k;
                    [len, k] = readVar(d, j + 1);
                    j = k + len;
                    continue;
                }
                if (b & 0x80) { status = b; j++; }
                const type = status & 0xf0;
                const ch = status & 0x0f;
                if (type === 0xc0 || type === 0xd0) { j += 1; continue; }
                const a = d[j];
                const v = d[j + 1];
                j += 2;
                const key = ch * 128 + a;
                if (type === 0x90 && v > 0) {
                    if (!on.has(key)) on.set(key, []);
                    on.get(key).push([tick, v]);
                } else if (type === 0x80 || (type === 0x90 && v === 0)) {
                    const stack = on.get(key);
                    if (stack && stack.length) {
                        const [s, vel] = stack.shift();
                        if (tick > s && ch !== 9) notes.push({ tick: s, len: tick - s, midi: a, vel, voiceKey: `${t}:${ch}` });
                    }
                }
            }
        }
        return { division, tempos: tempos.sort((a, b) => a[0] - b[0]), sigs: sigs.sort((a, b) => a[0] - b[0]), notes, names };
    }

    /** Builds a song object (same shape as the scores in scores.js). */
    function toSong(buffer, fileName) {
        const { division, tempos, sigs, notes } = parseSMF(buffer);
        if (!notes.length) throw new Error('Aucune note trouvée dans ce fichier.');
        if (notes.length > 60000) throw new Error('Fichier trop long (plus de 60 000 notes).');

        // Voices, ordered from highest to lowest average pitch (voice 0 = melody)
        const groups = new Map();
        for (const n of notes) {
            if (!groups.has(n.voiceKey)) groups.set(n.voiceKey, []);
            groups.get(n.voiceKey).push(n);
        }
        const voices = [...groups.values()]
            .map(list => ({ list, mean: list.reduce((s, n) => s + n.midi, 0) / list.length }))
            .sort((a, b) => b.mean - a.mean);

        const velocities = new Set(notes.map(n => n.vel));
        const useMidiVelocity = velocities.size > 2;   // the file has real dynamics

        const q = (tick) => Math.round(tick / division * 10000) / 10000;
        const events = [];
        voices.forEach((v, vi) => {
            for (const n of v.list) {
                let m = n.midi;
                while (m < 21) m += 12;
                while (m > 108) m -= 12;
                events.push([q(n.tick), q(n.len), m, vi, useMidiVelocity ? n.vel : 0]);
            }
        });
        events.sort((a, b) => a[0] - b[0] || a[2] - b[2]);

        const tempo = tempos.length
            ? tempos.map(([tick, us]) => [q(tick), Math.round(60e6 / us * 1000) / 1000])
            : [[0, 120]];
        if (tempo[0][0] > 0) tempo.unshift([0, tempo[0][1]]);

        const [num, den] = sigs.length ? [sigs[0][1], sigs[0][2]] : [4, 4];
        const title = fileName.replace(/\.(mid|midi|kar)$/i, '').replace(/[_-]+/g, ' ').trim() || 'Morceau importé';

        return {
            composer: 'Importé',
            title,
            events: events.flat(),
            stride: 5,
            tempo,
            meter: num * 4 / den,
            pickup: 0,
            // Single voice (piano file on one track): undefined → low notes count as the left hand
            bassVoices: voices.length > 1 ? [voices.length - 1] : undefined,
            voiceVelocity: voices.map((_, vi) => (vi === 0 ? 0.75 : 0.6)),
        };
    }

    return { toSong };
})();
