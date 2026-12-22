// Selfie verification for helpers, with no person in the loop.
//
// The app opens the front camera (no gallery), the server hands out a random order of moves,
// and the app sends one frame per move. Here we check every frame with a face model:
//   - exactly one clear face, close to the camera
//   - each move was really made (head to one side, then the other side, mouth open)
//   - the anti-spoof and liveness models say it is a real face, not a printed photo or a screen
//   - it is the same person in every frame
//   - that face is not already verified on another account
// A printed photo or a phone held up to the camera cannot turn its head or open its mouth on
// request, and the order changes every time, so a recorded video does not match either.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import jpeg from 'jpeg-js';

const require = createRequire(import.meta.url);

export const LIVENESS = {
  challengeSecs: 120,       // the whole check must be finished this soon after it starts
  attemptsPerHour: 6,
  minFaceScore: 0.6,
  minFaceWidth: 0.15,       // face box at least this share of the frame width
  centerMaxYaw: 0.22,       // radians: looking roughly straight
  sideMinYaw: 0.3,          // radians: about 17 degrees
  mouthMinOpen: 0.06,       // lip gap / face height
  minReal: 0.5,             // anti-spoof model, 0..1
  minLive: 0.5,             // liveness model, 0..1 (straight-on frame)
  samePerson: 0.5,          // face signature similarity between frames
  duplicate: 0.65,          // similarity with another account's face that counts as the same person
};

export const STEP_TEXT = {
  center: 'Look straight at the camera',
  side: 'Turn your head to one side',
  other_side: 'Now turn to the other side',
  mouth: 'Open your mouth',
};

// ---------- the model ----------
let humanReady = null;
let queue = Promise.resolve();

// The package does not export package.json, so find its folder from its main file (dist/human.node.js).
function nodeModules(p) {
  return require.resolve('@vladmandic/human').replace(/dist[\\/][^\\/]+$/, '') + p;
}

async function human() {
  if (humanReady) return humanReady;
  humanReady = (async () => {
    // The WebAssembly build fetches its model files; Node's fetch cannot read file:// URLs, so serve them from disk.
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      const u = typeof url === 'string' ? url : url?.url || String(url);
      if (u.startsWith('file://')) {
        const buf = await fs.promises.readFile(new URL(u));
        return new Response(buf, { status: 200, headers: { 'content-type': u.endsWith('.json') ? 'application/json' : 'application/octet-stream' } });
      }
      return realFetch(url, opts);
    };
    const H = require(nodeModules('dist/human.node-wasm.js'));
    const Human = H.Human || H.default;
    const wasmPath = require.resolve('@tensorflow/tfjs-backend-wasm/package.json').replace(/package\.json$/, 'dist/');
    const h = new Human({
      backend: 'wasm', wasmPath, modelBasePath: 'file://' + nodeModules('models/'),
      debug: false, async: true, cacheSensitivity: 0, filter: { enabled: false },
      face: {
        enabled: true, detector: { rotation: false, maxDetected: 3, minConfidence: 0.3, return: false },
        mesh: { enabled: true }, iris: { enabled: false }, emotion: { enabled: false },
        description: { enabled: true }, antispoof: { enabled: true }, liveness: { enabled: true },
      },
      body: { enabled: false }, hand: { enabled: false }, object: { enabled: false },
      gesture: { enabled: false }, segmentation: { enabled: false },
    });
    await h.load();
    return h;
  })().catch(e => { humanReady = null; throw e; });
  return humanReady;
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// What the model sees in one JPEG frame.
export async function analyzeFrame(buf) {
  const h = await human();
  const run = async () => {
    const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: false, maxResolutionInMP: 4, maxMemoryUsageInMB: 64 });
    const t = h.tf.tensor3d(img.data, [img.height, img.width, 3], 'int32');
    try {
      const r = await h.detect(t);
      const faces = r.face.filter(f => (f.score ?? 0) >= 0.3);
      const f = faces[0];
      if (!f) return { faces: 0, width: img.width };
      const m = f.mesh || [];
      // Lip gap (points 13, 14) against face height (forehead 10 to chin 152).
      const mouth = m.length > 152 ? dist(m[13], m[14]) / Math.max(1, dist(m[10], m[152])) : 0;
      return {
        faces: faces.length, width: img.width,
        score: f.score ?? 0, faceWidth: (f.box?.[2] ?? 0) / img.width,
        yaw: f.rotation?.angle?.yaw ?? 0, pitch: f.rotation?.angle?.pitch ?? 0,
        mouth, real: f.real ?? 0, live: f.live ?? 0, embedding: f.embedding ? Array.from(f.embedding) : null,
      };
    } finally { t.dispose(); }
  };
  // One frame at a time: the model is shared.
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

export async function similarity(a, b) {
  if (!a || !b) return 0;
  return (await human()).match.similarity(a, b);
}

// ---------- the moves ----------
export function newSteps() {
  // Straight first (for the face signature), then 'side' before 'other_side', with 'mouth' anywhere after.
  const tail = ['side', 'other_side'];
  tail.splice(crypto.randomInt(0, 3), 0, 'mouth');
  return ['center', ...tail];
}

// Decide from what the model saw. Pure: easy to test without a camera.
// frames: analyzeFrame() results in step order; sims: similarity of each frame to the first.
export function judge(steps, frames, sims) {
  const L = LIVENESS;
  const fail = (code, step, message) => ({ ok: false, code, step, message });
  if (frames.length !== steps.length) return fail('wrong_frames', null, 'Something went wrong with the camera. Try again.');
  let sideSign = 0;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i], f = frames[i];
    if (!f.faces) return fail('no_face', s, `We could not see your face for "${STEP_TEXT[s]}". Face the light and keep your whole face in the frame.`);
    if (f.faces > 1) return fail('many_faces', s, 'Only you should be in the picture.');
    if (f.score < L.minFaceScore) return fail('unclear', s, `Your face was not clear for "${STEP_TEXT[s]}". Find better light and try again.`);
    if (f.faceWidth < L.minFaceWidth) return fail('too_far', s, 'Hold the phone a little closer to your face.');
    if (f.real < L.minReal) return fail('not_real', s, 'This looks like a photo or a screen, not a live face. Use your own face in front of the camera.');
    if (i > 0 && (sims[i] ?? 0) < L.samePerson) return fail('different_person', s, 'The face changed between steps. Only you should be in the picture.');
    if (s === 'center') {
      if (Math.abs(f.yaw) > L.centerMaxYaw) return fail('not_center', s, 'Look straight at the camera at the start.');
      if (f.live < L.minLive) return fail('not_live', s, 'This looks like a photo or a screen, not a live face. Use your own face in front of the camera.');
    }
    if (s === 'side') {
      if (Math.abs(f.yaw) < L.sideMinYaw) return fail('no_turn', s, 'Turn your head further to the side when asked.');
      sideSign = Math.sign(f.yaw);
    }
    if (s === 'other_side') {
      if (Math.abs(f.yaw) < L.sideMinYaw || Math.sign(f.yaw) === sideSign) return fail('no_turn_back', s, 'Turn your head to the other side when asked.');
    }
    if (s === 'mouth' && f.mouth < L.mouthMinOpen) return fail('mouth_closed', s, 'Open your mouth wide when asked.');
  }
  return { ok: true };
}

// ---------- challenges ----------
const challenges = new Map();   // id -> { userId, steps, at }
const attempts = new Map();     // userId -> [timestamps]

export function startChallenge(userId) {
  const now = Date.now();
  const recent = (attempts.get(userId) || []).filter(t => now - t < 3600e3);
  if (recent.length >= LIVENESS.attemptsPerHour) return null;
  recent.push(now); attempts.set(userId, recent);
  for (const [id, c] of challenges) if (now - c.at > LIVENESS.challengeSecs * 1000) challenges.delete(id);
  const id = crypto.randomUUID();
  const steps = newSteps();
  challenges.set(id, { userId, steps, at: now });
  return { challengeId: id, steps: steps.map(s => ({ step: s, text: STEP_TEXT[s] })), expiresInSecs: LIVENESS.challengeSecs };
}

// Each challenge can be used once, by the person it was given to, before it runs out.
export function takeChallenge(id, userId) {
  const c = challenges.get(id);
  challenges.delete(id);
  if (!c || c.userId !== userId || Date.now() - c.at > LIVENESS.challengeSecs * 1000) return null;
  return c;
}

// Load the model in the background so the first helper does not wait.
export function warmUp() { human().catch(e => console.error('[liveness] model failed to load:', e.message)); }
