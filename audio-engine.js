/**
 * AudioEngine — realistic sampled grand piano.
 *
 * Samples: Salamander Grand Piano V3 (Yamaha C5) by Alexander Holm, CC-BY 3.0.
 *   - 30 recorded notes (every 3 semitones, A0 → C8), each re-pitched ±1 semitone max
 *   - 4 velocity layers (pp, mp, f, ff): soft notes really are darker, not just quieter
 *   - key-release noises and sustain-pedal noises
 *
 * Samples are packed as base64 AAC inside JS files (samples/piano-*.js) so they
 * load even when index.html is opened straight from disk (file://).
 * Until the first pack is decoded, a synthesized piano is used.
 */

// Called by the sample pack scripts.
window.registerPianoSamples = (name, data) => {
    window.__pianoPacks = window.__pianoPacks || {};
    window.__pianoPacks[name] = data;
    window.dispatchEvent(new CustomEvent('pianopack', { detail: name }));
};

class AudioEngine {
    constructor() {
        this.ctx = null;
        this.voices = new Map();       // midi -> voice
        this.sustain = false;
        this.sustained = new Set();    // notes released while the pedal was down
        this.maxVoices = 64;
        this.layers = new Map();       // layer number -> Map(root midi -> { buffer, offset })
        this.releaseNoises = new Map();// midi -> { buffer, offset }
        this.pedalNoises = {};         // name -> { buffer, offset }
        this.onstatus = null;
        // iPhone: declare the page as music playback before any audio is created,
        // so the ring/silent switch doesn't mute it.
        try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) { }
        // Resolves once the first velocity layer is decoded (enough to play a song)
        this.ready = new Promise((resolve) => { this._markReady = resolve; });
        this._loadPacks();
    }

    /* ---------------- Loading ---------------- */

    async _loadPacks() {
        // Most useful layers first so the piano is playable quickly.
        const small = Math.min(window.innerWidth, window.innerHeight) < 700 ||
            (navigator.deviceMemory && navigator.deviceMemory < 4);
        const packs = small ? ['v11', 'v7', 'extras'] : ['v11', 'v7', 'v15', 'v3', 'extras'];
        const total = packs.length;
        const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        // AAC at 128 kb/s holds nothing above ~16 kHz: 32 kHz keeps full quality and saves memory.
        this.decoder = new OAC(2, 1, 32000);

        this._status(`Chargement du piano… 0/${total}`);
        for (let i = 0; i < packs.length; i++) {
            try {
                const data = await this._loadScript(packs[i]);
                if (packs[i] === 'extras') await this._registerExtras(data);
                else await this._registerLayer(Number(packs[i].slice(1)), data);
            } catch (err) {
                console.warn('Piano samples', packs[i], 'failed:', err);
            }
            this._status(`Chargement du piano… ${i + 1}/${total}`);
            this._markReady();
        }
        this._markReady();

        const n = this.layers.size;
        this._status(n
            ? `Piano à queue Yamaha C5 · ${n} nuances de frappe`
            : 'Piano synthétisé (échantillons indisponibles)');
    }

    _loadScript(name) {
        return new Promise((resolve, reject) => {
            const packs = window.__pianoPacks || {};
            if (packs[name]) return resolve(packs[name]);
            const onPack = (e) => {
                if (e.detail !== name) return;
                window.removeEventListener('pianopack', onPack);
                const data = window.__pianoPacks[name];
                delete window.__pianoPacks[name];   // free the base64 text
                resolve(data);
            };
            window.addEventListener('pianopack', onPack);
            const s = document.createElement('script');
            s.src = `samples/piano-${name}.js`;
            s.async = true;
            s.onerror = () => {
                window.removeEventListener('pianopack', onPack);
                reject(new Error('cannot load ' + s.src));
            };
            s.onload = () => s.remove();
            document.head.appendChild(s);
        });
    }

    async _decode(b64) {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const buffer = await new Promise((ok, ko) => this.decoder.decodeAudioData(bytes.buffer, ok, ko));
        // Skip encoder padding / silence so the attack is instantaneous.
        const d = buffer.getChannelData(0);
        const max = Math.min(d.length, Math.floor(buffer.sampleRate * 0.25));
        let i = 0;
        while (i < max && Math.abs(d[i]) < 0.0015) i++;
        if (i === max) i = 0;
        return { buffer, offset: Math.max(0, i - 16) / buffer.sampleRate };
    }

    async _registerLayer(layer, data) {
        const map = new Map();
        await Promise.all(Object.entries(data).map(async ([midi, b64]) => {
            map.set(Number(midi), await this._decode(b64));
        }));
        this.layers.set(layer, map);
    }

    async _registerExtras(data) {
        await Promise.all([
            ...Object.entries(data.rel).map(async ([midi, b64]) => {
                this.releaseNoises.set(Number(midi), await this._decode(b64));
            }),
            ...Object.entries(data.pedal).map(async ([name, b64]) => {
                this.pedalNoises[name] = await this._decode(b64);
            }),
        ]);
    }

    _status(text) {
        this.statusText = text;
        this.onstatus?.(text);
    }

    /* ---------------- Audio graph ---------------- */

    /** True once the browser lets us make sound (after a user gesture). */
    get running() {
        return !!this.ctx && this.ctx.state === 'running';
    }

    /**
     * Continuous song clock (seconds). Before sound is allowed it follows the page
     * clock, so a song can start visually on its own; once the audio clock runs,
     * it follows the audio clock (sample-accurate), joined without a jump.
     */
    now() {
        const perf = performance.now() / 1000;
        const running = this.running;
        if (running && !this._clockRunning) this._offset = perf - this.ctx.currentTime;
        this._clockRunning = running;
        return running ? this.ctx.currentTime + this._offset : perf;
    }

    /** Song-clock time -> audio-context time. */
    _ctxTime(when) {
        return Math.max(when == null ? 0 : when - (this._offset || 0), this.ctx.currentTime);
    }

    /** Must be called from a user gesture handler. */
    unlock() {
        if (!this.ctx) this._build();
        // iPhone: play as music, so the ring/silent switch doesn't mute the piano
        try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) { }
        if (!this._mediaKeepAlive) {
            // Older iOS: a looping silent <audio> element puts the page in "media" mode too
            const el = new Audio('data:audio/wav;base64,UklGRvQHAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YdAHAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==');
            el.loop = true;
            el.setAttribute('playsinline', '');
            el.play().then(() => { this._mediaKeepAlive = el; }).catch(() => { });
        }
        if (this.ctx.state !== 'running') {
            this.ctx.resume().catch(() => { });
            // iOS / Safari: starting a (silent) sound inside the gesture unlocks output
            try {
                const src = this.ctx.createBufferSource();
                src.buffer = this.ctx.createBuffer(1, 1, 22050);
                src.connect(this.ctx.destination);
                src.start(0);
            } catch (_) { }
        }
    }

    _build() {
        const AC = window.AudioContext || window.webkitAudioContext;
        const ctx = new AC({ latencyHint: 'interactive' });
        this.ctx = ctx;

        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -12;
        comp.knee.value = 10;
        comp.ratio.value = 3;
        comp.attack.value = 0.005;
        comp.release.value = 0.3;

        const master = ctx.createGain();
        master.gain.value = 0.75;
        comp.connect(master).connect(ctx.destination);

        // Live spectrum of what is heard, for the visuals
        this.analyser = ctx.createAnalyser();
        this.analyser.fftSize = 2048;
        this.analyser.smoothingTimeConstant = 0.6;
        master.connect(this.analyser);

        // Gentle concert-hall reverb
        this.bus = ctx.createGain();
        const dry = ctx.createGain();
        dry.gain.value = 1;
        const wet = ctx.createGain();
        wet.gain.value = 0.14;
        const reverb = ctx.createConvolver();
        reverb.buffer = this._impulse(2.4);
        const preDelay = ctx.createDelay(0.1);
        preDelay.delayTime.value = 0.02;

        this.bus.connect(dry).connect(comp);
        this.bus.connect(preDelay).connect(reverb).connect(wet).connect(comp);
    }

    _impulse(seconds) {
        const rate = this.ctx.sampleRate;
        const len = Math.floor(rate * seconds);
        const buf = this.ctx.createBuffer(2, len, rate);
        for (let ch = 0; ch < 2; ch++) {
            const data = buf.getChannelData(ch);
            let lp = 0;
            for (let i = 0; i < len; i++) {
                lp += 0.35 * ((Math.random() * 2 - 1) - lp);
                data[i] = lp * Math.exp(-4.5 * i / len);
            }
        }
        return buf;
    }

    static freq(midi) {
        return 440 * Math.pow(2, (midi - 69) / 12);
    }

    /* ---------------- Sample selection ---------------- */

    // Centre of each Salamander layer's MIDI velocity range
    static LAYER_CENTER = { 3: 35.5, 7: 53.5, 11: 84.5, 15: 116.5 };

    _pickLayer(midiVel) {
        let best = null;
        let dist = Infinity;
        for (const layer of this.layers.keys()) {
            const d = Math.abs(AudioEngine.LAYER_CENTER[layer] - midiVel);
            if (d < dist) { dist = d; best = layer; }
        }
        return best;
    }

    static nearest(map, midi, maxDist = 2) {
        let best = null;
        let dist = Infinity;
        for (const root of map.keys()) {
            const d = Math.abs(root - midi);
            if (d < dist) { dist = d; best = root; }
        }
        return dist <= maxDist ? best : null;
    }

    /* ---------------- Notes ---------------- */

    /** `when`: AudioContext time to start (defaults to now). */
    noteOn(midi, velocity = 0.7, when) {
        this.unlock();
        const ctx = this.ctx;
        this.now();   // keep the clock offset up to date
        const t = this._ctxTime(when);

        // Re-striking a ringing string: quickly damp the previous sound.
        const old = this.voices.get(midi);
        if (old) {
            this.voices.delete(midi);
            this._fadeOut(old, 0.04, t);
        }
        this.sustained.delete(midi);

        if (this.voices.size >= this.maxVoices) {
            const [oldestMidi, oldest] = this.voices.entries().next().value;
            this.voices.delete(oldestMidi);
            this._fadeOut(oldest, 0.03, t);
        }

        const midiVel = 1 + Math.max(0, Math.min(1, velocity)) * 126;
        const layer = this._pickLayer(midiVel);
        const samples = layer !== null ? this.layers.get(layer) : null;
        const root = samples ? AudioEngine.nearest(samples, midi) : null;

        const voice = root !== null
            ? this._sampleVoice(midi, samples.get(root), root, midiVel, t)
            : this._synthVoice(midi, velocity, t);
        voice.midiVel = midiVel;

        voice.sources[0].onended = () => {
            voice.amp.disconnect();
            if (this.voices.get(midi) === voice) this.voices.delete(midi);
        };
        this.voices.set(midi, voice);
    }

    _playBuffer(sample, rate, gain, t) {
        const ctx = this.ctx;
        const src = ctx.createBufferSource();
        src.buffer = sample.buffer;
        src.playbackRate.value = rate;
        const amp = ctx.createGain();
        amp.gain.value = gain;
        src.connect(amp).connect(this.bus);
        src.start(t, sample.offset);
        return { src, amp };
    }

    _sampleVoice(midi, sample, root, midiVel, t) {
        // Velocity → loudness, as in the original SFZ (amp_veltrack = 73 %).
        const db = 0.73 * 40 * Math.log10(midiVel / 127);
        const gain = Math.pow(10, db / 20);
        const { src, amp } = this._playBuffer(sample, Math.pow(2, (midi - root) / 12), gain, t);
        return { amp, sources: [src], midi };
    }

    _synthVoice(midi, velocity, t) {
        // Fallback used until samples are decoded.
        const ctx = this.ctx;
        const f = AudioEngine.freq(midi);
        const amp = ctx.createGain();
        amp.gain.value = 0;

        const filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.Q.value = 0.5;
        filter.frequency.setValueAtTime(Math.min(f * (5 + velocity * 12), 18000), t);
        filter.frequency.setTargetAtTime(Math.min(f * 2.5, 18000), t + 0.01, 0.5);
        filter.connect(amp).connect(this.bus);

        const sources = [];
        const addOsc = (type, freq, gain, detune = 0, decay = 0) => {
            const o = ctx.createOscillator();
            o.type = type;
            o.frequency.value = freq;
            o.detune.value = detune;
            const g = ctx.createGain();
            g.gain.value = gain;
            if (decay) g.gain.setTargetAtTime(0, t + 0.01, decay);
            o.connect(g).connect(filter);
            o.start(t);
            sources.push(o);
        };
        addOsc('triangle', f, 1.0, -3);
        addOsc('sawtooth', f, 0.18, 4);
        addOsc('sine', f * 2, 0.35, 0, 0.35);
        addOsc('sine', f * 3, 0.12, 0, 0.18);

        const peak = 0.3 * (0.35 + 0.65 * velocity);
        const tail = Math.min(3.2, Math.max(0.6, 1.8 * Math.sqrt(261.6 / f)));
        const g = amp.gain;
        g.setValueAtTime(0, t);
        g.linearRampToValueAtTime(peak, t + 0.005);
        g.setTargetAtTime(peak * 0.45, t + 0.005, 0.1);
        g.setTargetAtTime(0, t + 0.3, tail);
        sources.forEach(o => o.stop(t + 0.3 + tail * 7));
        return { amp, sources, midi };
    }

    noteOff(midi, when) {
        if (!this.ctx) return;
        this.now();
        const t = this._ctxTime(when);
        if (this.sustain) {
            if (this.voices.has(midi)) this.sustained.add(midi);
            return;
        }
        const v = this.voices.get(midi);
        if (!v) return;
        this.voices.delete(midi);

        // Dampers: bass strings take longer to stop; the top ~1.5 octaves
        // of a grand have no dampers at all and keep ringing.
        const tau = midi >= 89
            ? 1.2
            : 0.07 + 0.2 * Math.min(1, Math.max(0, (72 - midi) / 48));
        this._fadeOut(v, tau, t);

        // Mechanical noise of the key/damper returning (very soft, as in the SFZ).
        const rel = this.releaseNoises.get(midi);
        if (rel) {
            const db = -34 + 0.82 * 40 * Math.log10(v.midiVel / 127);
            this._playBuffer(rel, 1, Math.pow(10, db / 20), t);
        }
    }

    setSustain(on) {
        if (on === this.sustain) return;
        this.sustain = on;
        if (this.ctx) {
            const name = (on ? 'pedalD' : 'pedalU') + (Math.random() < 0.5 ? 1 : 2);
            const noise = this.pedalNoises[name];
            if (noise) this._playBuffer(noise, 1, Math.pow(10, -20 / 20), this.ctx.currentTime);
        }
        if (!on) {
            const notes = [...this.sustained];
            this.sustained.clear();
            notes.forEach(m => this.noteOff(m));
        }
    }

    _fadeOut(voice, tau, when) {
        const t = Math.max(when ?? 0, this.ctx.currentTime);
        const g = voice.amp.gain;
        if (g.cancelAndHoldAtTime) {
            g.cancelAndHoldAtTime(t);
        } else {
            const v = g.value;
            g.cancelScheduledValues(t);
            g.setValueAtTime(v, t);
        }
        g.setTargetAtTime(0, t, tau);
        voice.sources.forEach(s => {
            try { s.stop(t + tau * 8); } catch (_) { /* already stopped */ }
        });
    }
}
