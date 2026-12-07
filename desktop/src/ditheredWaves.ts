const vertexSource = `
attribute vec2 a_position;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

const fragmentSource = `
precision mediump float;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_entrance;
uniform vec2 u_lightPos;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy) * 2.0 - 1.0;
}

float snoise(vec2 p) {
  const float K1 = 0.366025404;
  const float K2 = 0.211324865;
  vec2 i = floor(p + (p.x + p.y) * K1);
  vec2 a = p - i + (i.x + i.y) * K2;
  vec2 o = (a.x > a.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  vec2 b = a - o + K2;
  vec2 c = a - 1.0 + 2.0 * K2;
  vec3 h = max(0.5 - vec3(dot(a, a), dot(b, b), dot(c, c)), 0.0);
  vec3 n = h * h * h * h * vec3(
    dot(a, hash22(i)),
    dot(b, hash22(i + o)),
    dot(c, hash22(i + 1.0))
  );
  return dot(n, vec3(70.0));
}

float fbm(vec2 p) {
  float total = 0.0;
  float amp = 0.52;
  mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
  for (int i = 0; i < 4; i++) {
    total += amp * snoise(p);
    p = rot * p * 1.88 + vec2(1.7, 9.2);
    amp *= 0.48;
  }
  return total;
}

vec3 hologramSpectrum(float phase) {
  return vec3(0.72, 0.78, 0.90) + vec3(0.20, 0.14, 0.10) * cos(6.28318 * (phase + vec3(0.06, 0.24, 0.48)));
}

void main() {
  vec2 uv = gl_FragCoord.xy / max(u_resolution, vec2(1.0));
  float aspect = u_resolution.x / max(u_resolution.y, 1.0);
  vec2 p = vec2((uv.x - 0.5) * aspect, uv.y - 0.5);
  float t = u_time * 0.045;

  vec2 q = vec2(
    fbm(p * 1.05 + vec2(t * 0.42, -t * 0.24)),
    fbm(p * 1.05 + vec2(-t * 0.30 + 4.2, t * 0.26 + 1.8))
  );

  vec2 diagonal = vec2(p.x * 0.78 + p.y * 0.54, p.y * 0.64 - p.x * 0.44);
  float fluid = fbm(diagonal * 1.04 + q * 0.74 + vec2(t * 0.22, -t * 0.14));
  float shaft = 0.5 + 0.5 * sin((p.x * 1.25 + p.y * 0.98) + fluid * 2.15 - t * 0.38);
  float density = clamp(0.48 + fluid * 0.50, 0.0, 1.0);
  float beam = smoothstep(0.18, 0.94, density * 0.66 + shaft * 0.38);

  vec3 baseObsidian = vec3(12.0, 12.0, 13.0) / 255.0;
  vec3 shadowSlate = vec3(22.0, 27.0, 40.0) / 255.0;
  float phase = fluid * 0.48 + q.x * 0.28 + uv.x * 0.42 - uv.y * 0.22 + t * 0.06;
  vec3 holo = hologramSpectrum(phase);

  vec3 color = mix(baseObsidian, shadowSlate, smoothstep(0.08, 0.62, density));
  color += holo * beam * 0.27;

  float bloom = smoothstep(0.58, 0.95, beam);
  color += mix(holo, vec3(0.95, 0.96, 1.0), 0.50) * bloom * 0.12;

  vec2 lightVec = (uv - u_lightPos) * vec2(aspect * 0.78, 1.0);
  float ld = length(lightVec);
  color += hologramSpectrum(phase + 0.22) * exp(-ld * 2.0) * 0.11;
  color += vec3(0.96, 0.97, 1.0) * exp(-ld * ld * 4.5) * 0.07;

  float vignette = 1.0 - smoothstep(0.32, 0.98, length(uv - vec2(0.5, 0.54))) * 0.46;
  color = mix(baseObsidian, color, vignette);

  float grain = (hash12(gl_FragCoord.xy + fract(u_time) * 60.0) - 0.5) * 0.010;
  color = clamp(mix(baseObsidian, color, u_entrance) + grain, 0.0, 1.0);
  gl_FragColor = vec4(color, 1.0);
}
`;

export function createDitheredWaves(canvas: HTMLCanvasElement): { dispose: () => void } | null {
  const gl = canvas.getContext("webgl", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: true,
    powerPreference: "low-power",
  });
  if (!gl) return null;

  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  };
  const vertex = compile(gl.VERTEX_SHADER, vertexSource);
  const fragment = compile(gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  const buffer = gl.createBuffer();
  if (!vertex || !fragment || !program || !buffer) return null;

  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;

  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, "a_position");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  const resolution = gl.getUniformLocation(program, "u_resolution");
  const time = gl.getUniformLocation(program, "u_time");
  const entranceUniform = gl.getUniformLocation(program, "u_entrance");
  const lightPosUniform = gl.getUniformLocation(program, "u_lightPos");
  const reducedMedia = window.matchMedia("(prefers-reduced-motion: reduce)");

  let disposed = false;
  let frame = 0;
  let elapsed = 0;
  let entranceTime = reducedMedia.matches ? 1.5 : 0;
  let last = 0;

  const currentEntrance = () => {
    if (reducedMedia.matches) return 1;
    const progress = Math.min(Math.max((entranceTime - 0.04) / 1.4, 0), 1);
    return 1 - Math.pow(1 - progress, 3);
  };

  const draw = () => {
    if (disposed) return;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(resolution, canvas.width, canvas.height);
    gl.uniform1f(time, elapsed);
    gl.uniform1f(entranceUniform, currentEntrance());
    gl.uniform2f(lightPosUniform, 0.78, 0.68);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  const tick = (now: number) => {
    if (disposed || document.hidden) return;
    if (now - last >= 1000 / 30) {
      const delta = last ? Math.min((now - last) / 1000, 0.1) : 0;
      if (!reducedMedia.matches) elapsed += delta;
      if (entranceTime < 1.5) entranceTime += delta;
      last = now;
      draw();
    }
    if (!disposed) frame = requestAnimationFrame(tick);
  };

  const resize = () => {
    const bounds = canvas.getBoundingClientRect();
    const scale = Math.min(window.devicePixelRatio || 1, 1.25);
    canvas.width = Math.max(1, Math.round(bounds.width * scale));
    canvas.height = Math.max(1, Math.round(bounds.height * scale));
    draw();
  };

  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas);
  resize();
  if (!reducedMedia.matches) frame = requestAnimationFrame(tick);

  return {
    dispose() {
      disposed = true;
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
    },
  };
}
