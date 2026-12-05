/**
 * Entry point — wires the fluid simulation, the audio engine and the piano.
 * Plain (non-module) scripts so the page also works when opened via file://.
 */
(() => {
    const canvas = document.getElementById('fluid-canvas');
    const audio = new AudioEngine();
    const soundStatus = document.getElementById('sound-status');
    audio.onstatus = (text) => { soundStatus.textContent = text; };
    soundStatus.textContent = audio.statusText || '';

    let fluid = null;
    try {
        fluid = new FluidSim(canvas);
    } catch (err) {
        console.warn('Fluid simulation disabled:', err);
        document.body.classList.add('no-fluid');
    }

    const piano = new Piano({
        container: document.getElementById('piano'),
        audio,
        fluid,
        statusEl: document.getElementById('instructions'),
    });

    // Fluid modes (smoke, ink, neon, fire, galaxy), remembered between visits
    const fluidSelect = document.getElementById('fluid-select');
    if (fluid) {
        for (const [key, m] of Object.entries(FluidSim.MODES)) {
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = '◐ ' + m.label;
            fluidSelect.appendChild(opt);
        }
        const applyMode = (key) => {
            fluid.setMode(key);
            fluidSelect.value = fluid.mode;
            document.body.classList.toggle('fluid-light', !!FluidSim.MODES[fluid.mode].light);
            try { localStorage.setItem('fluidPiano.mode', fluid.mode); } catch (_) { }
        };
        let saved = 'smoke';
        try { saved = localStorage.getItem('fluidPiano.mode') || 'smoke'; } catch (_) { }
        applyMode(saved);
        fluidSelect.addEventListener('change', () => { applyMode(fluidSelect.value); fluidSelect.blur(); });
    } else {
        fluidSelect.hidden = true;
    }

    // Music-driven swirls in the sky (independent from the keys)
    const visualizer = fluid ? new MusicVisualizer(fluid, audio, piano) : null;
    if (visualizer) piano.onnote = (midi, velocity) => visualizer.onNote(midi, velocity);

    // Hide / show the top interface (button or Escape), remembered between visits
    const uiToggle = document.getElementById('ui-toggle');
    const setUiHidden = (hidden) => {
        document.body.classList.toggle('ui-hidden', hidden);
        const label = hidden ? "Afficher l'interface (Échap)" : "Masquer l'interface (Échap)";
        uiToggle.title = label;
        uiToggle.setAttribute('aria-label', label);
    };
    setUiHidden(true);   // every visit starts in full-screen "show" mode
    uiToggle.addEventListener('click', () => {
        setUiHidden(!document.body.classList.contains('ui-hidden'));
        uiToggle.blur();   // keep Space for the sustain pedal
    });
    // Hide / show the keyboard (button or Enter). The smoke keeps rising from the
    // bottom of the screen and you can still play with the computer keyboard.
    const kbToggle = document.getElementById('kb-toggle');
    const setKeyboardHidden = (hidden) => {
        document.body.classList.toggle('keyboard-hidden', hidden);
        const label = hidden ? 'Afficher le clavier (Entrée)' : 'Masquer le clavier (Entrée)';
        kbToggle.title = label;
        kbToggle.setAttribute('aria-label', label);
    };
    setKeyboardHidden(true);
    kbToggle.addEventListener('click', () => {
        setKeyboardHidden(!document.body.classList.contains('keyboard-hidden'));
        kbToggle.blur();
    });

    window.addEventListener('keydown', (e) => {
        const tag = document.activeElement?.tagName;
        if ((e.code === 'Enter' || e.code === 'NumpadEnter') && !e.repeat && !['SELECT', 'BUTTON', 'INPUT'].includes(tag)) {
            e.preventDefault();
            setKeyboardHidden(!document.body.classList.contains('keyboard-hidden'));
        }
        if (e.code === 'Escape' && !e.repeat) {
            document.activeElement?.blur?.();
            setUiHidden(!document.body.classList.contains('ui-hidden'));
        }
    });

    // Melody player
    const player = new MelodyPlayer(piano, audio);
    if (visualizer) visualizer.player = player;   // fireworks burst on strong beats

    // Left / right arrows: skip 10 seconds back / forward in the song
    window.addEventListener('keydown', (e) => {
        if (e.code !== 'ArrowLeft' && e.code !== 'ArrowRight') return;
        if (['SELECT', 'INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
        if (!player.playing) return;
        e.preventDefault();
        player.seek(e.code === 'ArrowRight' ? 10 : -10);
    });
    const select = document.getElementById('song-select');
    const playBtn = document.getElementById('play-btn');

    for (const m of MELODIES) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = `${m.composer} — ${m.title}`;
        select.appendChild(opt);
    }
    const selected = () => MELODIES.find(m => m.id === select.value);

    // Import a MIDI file from the user's computer (button or drag & drop).
    // It is added to the list for this session only; nothing is uploaded.
    const fileInput = document.getElementById('midi-file');
    const importBtn = document.getElementById('import-btn');
    let importCount = 0;
    const importFile = async (file) => {
        if (!file) return;
        try {
            const data = MidiImport.toSong(await file.arrayBuffer(), file.name);
            const song = makeSong(`import-${++importCount}`, data);
            MELODIES.push(song);
            const opt = document.createElement('option');
            opt.value = song.id;
            opt.textContent = `★ ${song.title}`;
            select.appendChild(opt);
            select.value = song.id;
            const n = data.events.length / data.stride;
            soundStatus.textContent = `« ${song.title} » importé : ${n.toLocaleString('fr-FR')} notes`;
            audio.unlock();
            player.play(song);
        } catch (err) {
            console.error(err);
            soundStatus.textContent = `Import impossible : ${err.message || 'fichier illisible'}`;
        }
    };
    importBtn.addEventListener('click', () => { audio.unlock(); fileInput.click(); importBtn.blur(); });
    fileInput.addEventListener('change', () => { importFile(fileInput.files[0]); fileInput.value = ''; });
    window.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dropping'); });
    window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
    window.addEventListener('drop', (e) => {
        e.preventDefault();
        document.body.classList.remove('dropping');
        audio.unlock();
        importFile(e.dataTransfer?.files?.[0]);
    });

    player.onchange = (playing) => {
        playBtn.textContent = playing ? '■ Stop' : '▶ Jouer';
        playBtn.classList.toggle('playing', playing);
    };
    playBtn.addEventListener('click', () => {
        audio.unlock();
        if (player.playing) player.stop();
        else player.play(selected());
        playBtn.blur();   // keep Space for the sustain pedal
    });
    select.addEventListener('change', () => {
        if (player.playing) { audio.unlock(); player.play(selected()); }
        select.blur();
    });
    // Autoplay: the default song (first in the list) starts on its own as soon as
    // the piano is loaded. Browsers forbid sound before a user gesture, so it may
    // start silent (keys, smoke and fireworks only); the first click / tap / key
    // turns the sound on, right where the song is.
    const startHint = document.getElementById('start-hint');
    const coarse = matchMedia('(pointer: coarse)').matches;
    startHint.textContent = coarse ? '🔇 Touche l\'écran pour le son' : '🔇 Clique pour activer le son';
    // On phones the browser only grants sound when the finger is lifted (touchend /
    // pointerup / click), not on touch-down: listen to all of them until it works.
    const GESTURES = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'];
    const enableSound = () => {
        audio.unlock();
        setTimeout(() => {
            if (!audio.running) return;   // not accepted yet: wait for the next gesture
            startHint.classList.remove('show');
            for (const g of GESTURES) removeEventListener(g, enableSound, true);
        }, 150);
    };
    for (const g of GESTURES) addEventListener(g, enableSound, true);
    Promise.race([audio.ready, new Promise(r => setTimeout(r, 10000))]).then(async () => {
        if (player.playing) return;   // the user already started something
        try {
            audio.unlock();   // some browsers allow sound right away (e.g. sites you visit often)
            await Promise.race([audio.ctx.resume(), new Promise(r => setTimeout(r, 300))]);
        } catch (_) { }
        player.play(selected());
        if (!audio.running) startHint.classList.add('show');
    });

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) player.stop();
    });

    // Drag on the background to stir the smoke.
    if (fluid) {
        let last = null;
        let hue = Math.random();
        canvas.addEventListener('pointerdown', (e) => {
            last = { x: e.clientX, y: e.clientY };
            hue = Math.random();
            canvas.setPointerCapture(e.pointerId);
        });
        canvas.addEventListener('pointermove', (e) => {
            if (!last) return;
            const dx = e.clientX - last.x;
            const dy = e.clientY - last.y;
            last = { x: e.clientX, y: e.clientY };
            if (dx === 0 && dy === 0) return;
            hue = (hue + 0.002) % 1;
            const [r, g, b] = FluidSim.hsv(hue, 0.85, 1);
            const k = 12;  // px/event → texels/s
            fluid.splat(e.clientX, e.clientY, dx * k, -dy * k, [r * 0.25, g * 0.25, b * 0.25], 28);
        });
        const stop = () => { last = null; };
        canvas.addEventListener('pointerup', stop);
        canvas.addEventListener('pointercancel', stop);
    }

    let prev = performance.now();
    function frame(now) {
        const raw = (now - prev) / 1000;
        const dt = Math.min(raw, 1 / 30);
        prev = now;
        player.update();   // timing comes from the audio clock, not the frame rate
        piano.update(dt);
        visualizer?.update(dt);
        if (fluid) {
            fluid.step(dt);
            fluid.render();
        }
        requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);

    let resizeTimer = 0;
    let lastRange = piano.range().join();
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            fluid?.resize();
            const range = piano.range().join();
            if (range !== lastRange) {
                lastRange = range;
                player.stop();
                piano.releaseAll();
                piano.build();
            }
        }, 100);
    });
})();
