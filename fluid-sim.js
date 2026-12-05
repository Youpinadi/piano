/**
 * FluidSim — GPU Navier–Stokes smoke (stable fluids) on WebGL 2.
 *
 * Velocity/pressure run on a coarse grid (SIM_RESOLUTION), the dye that
 * you actually see runs on a finer grid (DYE_RESOLUTION). Velocities are
 * expressed in simulation texels per second.
 */
class FluidSim {
    /**
     * Visual modes: physics settings + a display style (see the display shader).
     * DYE_SCALE / FORCE_SCALE adapt how much colour and push every splat gives.
     */
    static MODES = {
        smoke: {
            label: 'Fumée', display: 0,
            DENSITY_DISSIPATION: 0.55, VELOCITY_DISSIPATION: 0.35, CURL: 28, BUOYANCY: 30,
            DYE_SCALE: 1, FORCE_SCALE: 1,
        },
        ink: {
            label: 'Encre', display: 1, light: true,   // coloured ink on paper
            DENSITY_DISSIPATION: 0.09, VELOCITY_DISSIPATION: 0.9, CURL: 8, BUOYANCY: 4,
            DYE_SCALE: 0.45, FORCE_SCALE: 0.55,
        },
        neon: {
            label: 'Néon', display: 2,                 // only the edges light up
            DENSITY_DISSIPATION: 1.0, VELOCITY_DISSIPATION: 0.25, CURL: 55, BUOYANCY: 22,
            DYE_SCALE: 1.2, FORCE_SCALE: 1.1,
        },
        fire: {
            label: 'Feu', display: 3,                  // flame colour map
            DENSITY_DISSIPATION: 1.3, VELOCITY_DISSIPATION: 0.5, CURL: 40, BUOYANCY: 110,
            DYE_SCALE: 1.3, FORCE_SCALE: 1,
        },
    };

    setMode(name) {
        const m = FluidSim.MODES[name] || FluidSim.MODES.smoke;
        this.mode = FluidSim.MODES[name] ? name : 'smoke';
        for (const k of ['DENSITY_DISSIPATION', 'VELOCITY_DISSIPATION', 'CURL', 'BUOYANCY', 'DYE_SCALE', 'FORCE_SCALE']) {
            this.config[k] = m[k];
        }
        this.displayMode = m.display;
    }

    constructor(canvas) {
        this.canvas = canvas;
        const small = Math.min(window.innerWidth, window.innerHeight) < 700;
        this.config = {
            SIM_RESOLUTION: 128,
            DYE_RESOLUTION: small ? 512 : 1024,
            DENSITY_DISSIPATION: 0.55,
            VELOCITY_DISSIPATION: 0.35,
            PRESSURE: 0.8,
            PRESSURE_ITERATIONS: 20,
            CURL: 28,
            BUOYANCY: 30,
            DYE_SCALE: 1,
            FORCE_SCALE: 1,
        };
        this.mode = 'smoke';
        this.displayMode = 0;

        const gl = canvas.getContext('webgl2', {
            alpha: false, depth: false, stencil: false,
            antialias: false, preserveDrawingBuffer: false,
            powerPreference: 'high-performance',
        });
        if (!gl) throw new Error('WebGL 2 is not available');
        if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) {
            throw new Error('Float render targets are not supported');
        }
        this.gl = gl;
        this.fmt = {
            rgba: { internal: gl.RGBA16F, format: gl.RGBA },
            rg: { internal: gl.RG16F, format: gl.RG },
            r: { internal: gl.R16F, format: gl.RED },
        };

        this._compilePrograms();
        this._createQuad();
        this.resize();

        // Sanity check: some drivers expose the extension but can't render to it.
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.dye.read.fbo);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
            throw new Error('Float framebuffer incomplete');
        }
    }

    /* ------------------------------------------------------------------ */
    /* Shaders                                                            */
    /* ------------------------------------------------------------------ */

    _compilePrograms() {
        const vert = `#version 300 es
            precision highp float;
            layout(location = 0) in vec2 aPosition;
            uniform vec2 texelSize;
            out vec2 vUv, vL, vR, vT, vB;
            void main () {
                vUv = aPosition * 0.5 + 0.5;
                vL = vUv - vec2(texelSize.x, 0.0);
                vR = vUv + vec2(texelSize.x, 0.0);
                vT = vUv + vec2(0.0, texelSize.y);
                vB = vUv - vec2(0.0, texelSize.y);
                gl_Position = vec4(aPosition, 0.0, 1.0);
            }`;

        const frag = (body) => `#version 300 es
            precision highp float;
            precision highp sampler2D;
            in vec2 vUv, vL, vR, vT, vB;
            out vec4 outColor;
            ${body}`;

        const sources = {
            copy: `
                uniform sampler2D uTexture;
                void main () { outColor = texture(uTexture, vUv); }`,

            scale: `
                uniform sampler2D uTexture;
                uniform float value;
                void main () { outColor = value * texture(uTexture, vUv); }`,

            splat: `
                uniform sampler2D uTarget;
                uniform float aspectRatio;
                uniform vec3 color;
                uniform vec2 point;
                uniform float radius;
                void main () {
                    vec2 p = vUv - point;
                    p.x *= aspectRatio;
                    vec3 splat = exp(-dot(p, p) / radius) * color;
                    outColor = vec4(texture(uTarget, vUv).xyz + splat, 1.0);
                }`,

            advection: `
                uniform sampler2D uVelocity;
                uniform sampler2D uSource;
                uniform vec2 velTexelSize;
                uniform float dt;
                uniform float dissipation;
                void main () {
                    vec2 coord = vUv - dt * texture(uVelocity, vUv).xy * velTexelSize;
                    outColor = texture(uSource, coord) / (1.0 + dissipation * dt);
                }`,

            buoyancy: `
                uniform sampler2D uVelocity;
                uniform sampler2D uDye;
                uniform float strength;
                uniform float dt;
                void main () {
                    vec2 v = texture(uVelocity, vUv).xy;
                    vec3 d = texture(uDye, vUv).rgb;
                    float density = min(dot(d, vec3(0.333)), 1.5);
                    v.y += strength * density * dt;
                    outColor = vec4(v, 0.0, 1.0);
                }`,

            curl: `
                uniform sampler2D uVelocity;
                void main () {
                    float L = texture(uVelocity, vL).y;
                    float R = texture(uVelocity, vR).y;
                    float T = texture(uVelocity, vT).x;
                    float B = texture(uVelocity, vB).x;
                    outColor = vec4(0.5 * (R - L - T + B), 0.0, 0.0, 1.0);
                }`,

            vorticity: `
                uniform sampler2D uVelocity;
                uniform sampler2D uCurl;
                uniform float curl;
                uniform float dt;
                void main () {
                    float L = texture(uCurl, vL).x;
                    float R = texture(uCurl, vR).x;
                    float T = texture(uCurl, vT).x;
                    float B = texture(uCurl, vB).x;
                    float C = texture(uCurl, vUv).x;
                    vec2 force = 0.5 * vec2(abs(T) - abs(B), abs(R) - abs(L));
                    force /= length(force) + 0.0001;
                    force *= curl * C;
                    force.y *= -1.0;
                    vec2 v = texture(uVelocity, vUv).xy + force * dt;
                    outColor = vec4(clamp(v, -1000.0, 1000.0), 0.0, 1.0);
                }`,

            divergence: `
                uniform sampler2D uVelocity;
                void main () {
                    float L = texture(uVelocity, vL).x;
                    float R = texture(uVelocity, vR).x;
                    float T = texture(uVelocity, vT).y;
                    float B = texture(uVelocity, vB).y;
                    vec2 C = texture(uVelocity, vUv).xy;
                    // Solid walls: reflect velocity at the borders
                    if (vL.x < 0.0) L = -C.x;
                    if (vR.x > 1.0) R = -C.x;
                    if (vT.y > 1.0) T = -C.y;
                    if (vB.y < 0.0) B = -C.y;
                    outColor = vec4(0.5 * (R - L + T - B), 0.0, 0.0, 1.0);
                }`,

            pressure: `
                uniform sampler2D uPressure;
                uniform sampler2D uDivergence;
                void main () {
                    float L = texture(uPressure, vL).x;
                    float R = texture(uPressure, vR).x;
                    float T = texture(uPressure, vT).x;
                    float B = texture(uPressure, vB).x;
                    float div = texture(uDivergence, vUv).x;
                    outColor = vec4((L + R + B + T - div) * 0.25, 0.0, 0.0, 1.0);
                }`,

            gradientSubtract: `
                uniform sampler2D uPressure;
                uniform sampler2D uVelocity;
                void main () {
                    float L = texture(uPressure, vL).x;
                    float R = texture(uPressure, vR).x;
                    float T = texture(uPressure, vT).x;
                    float B = texture(uPressure, vB).x;
                    vec2 v = texture(uVelocity, vUv).xy - 0.5 * vec2(R - L, T - B);
                    outColor = vec4(v, 0.0, 1.0);
                }`,

            display: `
                uniform sampler2D uTexture;
                uniform vec2 texelSize;
                uniform int uMode;
                void main () {
                    vec3 c = texture(uTexture, vUv).rgb;
                    vec3 t = vec3(1.0) - exp(-c * 1.4);            // soft tone-mapping
                    vec3 col;
                    if (uMode == 1) {
                        // Ink on paper: pigment colour, opacity from density
                        vec3 paper = vec3(0.95, 0.93, 0.88) - 0.06 * length(vUv - 0.5);
                        float s = max(t.r, max(t.g, t.b));
                        vec3 pigment = pow(t / max(s, 1e-3), vec3(1.6)) * 0.78;
                        col = mix(paper, pigment, clamp(s * 1.15, 0.0, 0.93));
                    } else if (uMode == 2) {
                        // Neon: glow where the colour changes (edges of the plumes)
                        vec2 o = texelSize * 2.0;
                        vec3 l = texture(uTexture, vUv - vec2(o.x, 0.0)).rgb;
                        vec3 r = texture(uTexture, vUv + vec2(o.x, 0.0)).rgb;
                        vec3 u = texture(uTexture, vUv + vec2(0.0, o.y)).rgb;
                        vec3 d = texture(uTexture, vUv - vec2(0.0, o.y)).rgb;
                        vec3 edge = vec3(1.0) - exp(-(abs(r - l) + abs(u - d)) * 7.0);
                        col = vec3(0.008, 0.0, 0.025) + t * 0.22 + edge * 1.25;
                    } else if (uMode == 3) {
                        // Fire: intensity mapped to black -> red -> orange -> yellow -> white
                        float k = 1.0 - exp(-dot(c, vec3(0.45)) * 1.9);
                        col = clamp(vec3(k * 2.6, k * 2.6 - 0.95, k * 2.6 - 1.9), 0.0, 1.0) + vec3(0.02, 0.008, 0.006);
                    } else {
                        vec3 bg = mix(vec3(0.015, 0.015, 0.03), vec3(0.04, 0.03, 0.07), vUv.y);
                        col = bg + t;
                    }
                    outColor = vec4(col, 1.0);
                }`,
        };

        this.programs = {};
        for (const [name, src] of Object.entries(sources)) {
            this.programs[name] = this._program(vert, frag(src));
        }
    }

    _program(vsSrc, fsSrc) {
        const gl = this.gl;
        const compile = (type, src) => {
            const s = gl.createShader(type);
            gl.shaderSource(s, src);
            gl.compileShader(s);
            if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
                throw new Error('Shader compile error: ' + gl.getShaderInfoLog(s));
            }
            return s;
        };
        const program = gl.createProgram();
        gl.attachShader(program, compile(gl.VERTEX_SHADER, vsSrc));
        gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fsSrc));
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            throw new Error('Program link error: ' + gl.getProgramInfoLog(program));
        }
        const uniforms = {};
        const n = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
        for (let i = 0; i < n; i++) {
            const name = gl.getActiveUniform(program, i).name;
            uniforms[name] = gl.getUniformLocation(program, name);
        }
        return { program, uniforms };
    }

    _use(p) {
        this.gl.useProgram(p.program);
        return p.uniforms;
    }

    _createQuad() {
        const gl = this.gl;
        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
        // One oversized triangle covering the whole viewport
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 3, 3, -1]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        // The VAO stays bound for the lifetime of the context.
    }

    _blit(target) {
        const gl = this.gl;
        if (target) {
            gl.viewport(0, 0, target.w, target.h);
            gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
        } else {
            gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    /* ------------------------------------------------------------------ */
    /* Framebuffers                                                       */
    /* ------------------------------------------------------------------ */

    _fbo(w, h, fmt) {
        const gl = this.gl;
        gl.activeTexture(gl.TEXTURE0);
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, fmt.internal, w, h, 0, fmt.format, gl.HALF_FLOAT, null);

        const fbo = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        gl.viewport(0, 0, w, h);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);

        return {
            tex, fbo, w, h,
            texel: [1 / w, 1 / h],
            attach(unit) {
                gl.activeTexture(gl.TEXTURE0 + unit);
                gl.bindTexture(gl.TEXTURE_2D, tex);
                return unit;
            },
            dispose() {
                gl.deleteTexture(tex);
                gl.deleteFramebuffer(fbo);
            },
        };
    }

    _doubleFbo(w, h, fmt) {
        let a = this._fbo(w, h, fmt);
        let b = this._fbo(w, h, fmt);
        return {
            w, h, texel: [1 / w, 1 / h],
            get read() { return a; },
            get write() { return b; },
            swap() { [a, b] = [b, a]; },
            dispose() { a.dispose(); b.dispose(); },
        };
    }

    /** Resize a double FBO while keeping its content. */
    _resizeDouble(old, w, h, fmt) {
        if (old && old.w === w && old.h === h) return old;
        const next = this._doubleFbo(w, h, fmt);
        if (old) {
            const u = this._use(this.programs.copy);
            this.gl.uniform1i(u.uTexture, old.read.attach(0));
            this._blit(next.read);
            old.dispose();
        }
        return next;
    }

    _resolution(res) {
        const w = this.gl.drawingBufferWidth;
        const h = this.gl.drawingBufferHeight;
        const aspect = w / h;
        const min = Math.round(res);
        const max = Math.round(res * (aspect < 1 ? 1 / aspect : aspect));
        return aspect >= 1 ? { w: max, h: min } : { w: min, h: max };
    }

    resize() {
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        const w = Math.max(1, Math.floor(this.canvas.clientWidth * dpr));
        const h = Math.max(1, Math.floor(this.canvas.clientHeight * dpr));
        if (this.canvas.width !== w || this.canvas.height !== h) {
            this.canvas.width = w;
            this.canvas.height = h;
        }

        const sim = this._resolution(this.config.SIM_RESOLUTION);
        const dye = this._resolution(this.config.DYE_RESOLUTION);

        this.velocity = this._resizeDouble(this.velocity, sim.w, sim.h, this.fmt.rg);
        this.dye = this._resizeDouble(this.dye, dye.w, dye.h, this.fmt.rgba);

        if (!this.pressure || this.pressure.w !== sim.w || this.pressure.h !== sim.h) {
            this.pressure?.dispose();
            this.divergence?.dispose();
            this.curl?.dispose();
            this.pressure = this._doubleFbo(sim.w, sim.h, this.fmt.r);
            this.divergence = this._fbo(sim.w, sim.h, this.fmt.r);
            this.curl = this._fbo(sim.w, sim.h, this.fmt.r);
        }
    }

    /* ------------------------------------------------------------------ */
    /* Simulation                                                         */
    /* ------------------------------------------------------------------ */

    step(dt) {
        const gl = this.gl;
        const c = this.config;
        const vel = this.velocity;
        let u;

        gl.disable(gl.BLEND);

        // Curl
        u = this._use(this.programs.curl);
        gl.uniform2fv(u.texelSize, vel.texel);
        gl.uniform1i(u.uVelocity, vel.read.attach(0));
        this._blit(this.curl);

        // Vorticity confinement (keeps the swirls alive)
        u = this._use(this.programs.vorticity);
        gl.uniform2fv(u.texelSize, vel.texel);
        gl.uniform1i(u.uVelocity, vel.read.attach(0));
        gl.uniform1i(u.uCurl, this.curl.attach(1));
        gl.uniform1f(u.curl, c.CURL);
        gl.uniform1f(u.dt, dt);
        this._blit(vel.write);
        vel.swap();

        // Buoyancy: coloured smoke rises
        u = this._use(this.programs.buoyancy);
        gl.uniform2fv(u.texelSize, vel.texel);
        gl.uniform1i(u.uVelocity, vel.read.attach(0));
        gl.uniform1i(u.uDye, this.dye.read.attach(1));
        gl.uniform1f(u.strength, c.BUOYANCY);
        gl.uniform1f(u.dt, dt);
        this._blit(vel.write);
        vel.swap();

        // Divergence
        u = this._use(this.programs.divergence);
        gl.uniform2fv(u.texelSize, vel.texel);
        gl.uniform1i(u.uVelocity, vel.read.attach(0));
        this._blit(this.divergence);

        // Damp previous pressure (warm start for the solver)
        u = this._use(this.programs.scale);
        gl.uniform2fv(u.texelSize, vel.texel);
        gl.uniform1i(u.uTexture, this.pressure.read.attach(0));
        gl.uniform1f(u.value, c.PRESSURE);
        this._blit(this.pressure.write);
        this.pressure.swap();

        // Pressure solve (Jacobi)
        u = this._use(this.programs.pressure);
        gl.uniform2fv(u.texelSize, vel.texel);
        gl.uniform1i(u.uDivergence, this.divergence.attach(0));
        for (let i = 0; i < c.PRESSURE_ITERATIONS; i++) {
            gl.uniform1i(u.uPressure, this.pressure.read.attach(1));
            this._blit(this.pressure.write);
            this.pressure.swap();
        }

        // Make the velocity field divergence-free
        u = this._use(this.programs.gradientSubtract);
        gl.uniform2fv(u.texelSize, vel.texel);
        gl.uniform1i(u.uPressure, this.pressure.read.attach(0));
        gl.uniform1i(u.uVelocity, vel.read.attach(1));
        this._blit(vel.write);
        vel.swap();

        // Advect velocity
        u = this._use(this.programs.advection);
        gl.uniform2fv(u.texelSize, vel.texel);
        gl.uniform2fv(u.velTexelSize, vel.texel);
        gl.uniform1f(u.dt, dt);
        const unit = vel.read.attach(0);
        gl.uniform1i(u.uVelocity, unit);
        gl.uniform1i(u.uSource, unit);
        gl.uniform1f(u.dissipation, c.VELOCITY_DISSIPATION);
        this._blit(vel.write);
        vel.swap();

        // Advect dye
        gl.uniform2fv(u.texelSize, this.dye.texel);
        gl.uniform1i(u.uVelocity, vel.read.attach(0));
        gl.uniform1i(u.uSource, this.dye.read.attach(1));
        gl.uniform1f(u.dissipation, c.DENSITY_DISSIPATION);
        this._blit(this.dye.write);
        this.dye.swap();
    }

    render() {
        const u = this._use(this.programs.display);
        this.gl.uniform2fv(u.texelSize, this.dye.texel);
        this.gl.uniform1i(u.uTexture, this.dye.read.attach(0));
        this.gl.uniform1i(u.uMode, this.displayMode);
        this._blit(null);
    }

    /**
     * Inject dye + momentum.
     * @param {number} clientX   position in CSS pixels
     * @param {number} clientY
     * @param {number} vx        velocity (sim texels / s), +x right
     * @param {number} vy        velocity (sim texels / s), +y up
     * @param {number[]} color   linear RGB, can exceed 1
     * @param {number} radiusPx  gaussian radius in CSS pixels
     */
    splat(clientX, clientY, vx, vy, color, radiusPx) {
        const gl = this.gl;
        const rect = this.canvas.getBoundingClientRect();
        const x = (clientX - rect.left) / rect.width;
        const y = 1 - (clientY - rect.top) / rect.height;
        const r = radiusPx / rect.height;   // radius in units of canvas height

        const u = this._use(this.programs.splat);
        gl.uniform1f(u.aspectRatio, rect.width / rect.height);
        gl.uniform2f(u.point, x, y);
        gl.uniform1f(u.radius, r * r);

        gl.uniform2fv(u.texelSize, this.velocity.texel);
        gl.uniform1i(u.uTarget, this.velocity.read.attach(0));
        const f = this.config.FORCE_SCALE;
        gl.uniform3f(u.color, vx * f, vy * f, 0);
        this._blit(this.velocity.write);
        this.velocity.swap();

        gl.uniform2fv(u.texelSize, this.dye.texel);
        gl.uniform1i(u.uTarget, this.dye.read.attach(0));
        const d = this.config.DYE_SCALE;
        gl.uniform3f(u.color, color[0] * d, color[1] * d, color[2] * d);
        this._blit(this.dye.write);
        this.dye.swap();
    }

    static hsv(h, s, v) {
        const i = Math.floor(h * 6);
        const f = h * 6 - i;
        const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
        switch (((i % 6) + 6) % 6) {
            case 0: return [v, t, p];
            case 1: return [q, v, p];
            case 2: return [p, v, t];
            case 3: return [p, q, v];
            case 4: return [t, p, v];
            default: return [v, p, q];
        }
    }
}
