/**
 * The melody list: complete scores only (no simplified excerpts).
 *  - Pachelbel's Canon comes from canon-data.js (Mutopia, CC-BY 4.0)
 *  - every other piece comes from scores.js (Mutopia: public domain, Gnossienne CC-BY-SA 4.0)
 * The first entry is selected by default.
 */

/** Builds a song entry from a converted score in scores.js. */
function scoreSong(id) {
    const s = typeof SCORES !== 'undefined' ? SCORES[id] : null;
    return s ? makeSong(id, s) : null;
}

/** Song entry from score data (scores.js, or a MIDI file imported by the user). */
function makeSong(id, s) {
    const tempo = s.tempo;
    return {
        id,
        composer: s.composer,
        title: s.title,
        events: s.events,
        stride: s.stride,
        tempo,                              // [[beat, bpm], ...] — tempo changes of the score
        bpm: (beat) => {                    // tempo at a given beat
            let bpm = tempo[0][1];
            for (const [b, v] of tempo) if (b <= beat) bpm = v;
            return bpm;
        },
        meter: s.meter,
        pickup: s.pickup,
        bassVoices: s.bassVoices,           // left hand: fireworks burst on these notes
        voiceVelocity: s.voiceVelocity,     // loudness of each voice (melody above accompaniment)
    };
}

const MELODIES = [
    {
        // Complete original: 3 violins in canon over the ground bass (canon-data.js)
        id: 'canon', composer: 'Pachelbel', title: 'Canon en ré (intégral, 4 voix)',
        bassVoices: [3, 4],
        // One firework on every note of the ground bass (basso continuo)
        fireworks: { voices: [3] },
        bpm: 56,
        events: typeof CANON_EVENTS !== 'undefined' ? CANON_EVENTS : [],
        velocity(n) {
            // Violins balanced, bass firm, slow swell towards the middle of the piece.
            const base = [0.62, 0.6, 0.58, 0.72, 0.5][n.voice];
            const arc = 0.82 + 0.25 * Math.sin(Math.PI * n.start / 225);
            return Math.min(1, base * arc);
        },
    },
    scoreSong('fur-elise'),
    scoreSong('ode-joie'),
    scoreSong('cinquieme'),
    scoreSong('mozart-nachtmusik'),
    scoreSong('bach-prelude'),
    scoreSong('berceuse'),
    scoreSong('grieg'),
    scoreSong('chanson-francaise'),
    scoreSong('gnossienne'),
    scoreSong('marche-turque'),
    scoreSong('entertainer'),
    scoreSong('maple-leaf'),
    scoreSong('valse-minute'),
    scoreSong('fantaisie-impromptu'),
    scoreSong('toccata'),
    typeof RUSH_E !== 'undefined' ? makeSong('rush-e', RUSH_E) : null,
    typeof FAIRY_TAIL !== 'undefined' ? makeSong('fairy-tail', FAIRY_TAIL) : null,
].filter(Boolean);

if (typeof module !== 'undefined') module.exports = { MELODIES };
