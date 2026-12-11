// Generates the small synthetic WAV fixtures used by the engine test.
// They are plain 120 BPM sine pulses — no real music is shipped in the repo
// (binary audio is gitignored), so the tests build what they need.
const fs = require("fs");
const path = require("path");

const OUT_DIR = path.join(__dirname, "audio");
const SR = 44100;

function writeWav(file, freq, durSeconds) {
  const n = Math.floor(durSeconds * SR);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    const t = i / SR;
    const beatPhase = (t * 2) % 1; // 120 BPM
    const env = Math.exp(-beatPhase * 6) * 0.55 + 0.03;
    const v = Math.sin(2 * Math.PI * freq * t) * env * 0.6;
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + n * 2, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SR, 24);
  header.writeUInt32LE(SR * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(n * 2, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
}

function ensureFixtures() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const fixtures = [
    ["long-a.wav", 220],
    ["long-b.wav", 262],
    ["long-c.wav", 330]
  ];
  for (const [name, freq] of fixtures) {
    const file = path.join(OUT_DIR, name);
    if (!fs.existsSync(file)) writeWav(file, freq, 22);
  }
}

module.exports = { ensureFixtures };

if (require.main === module) {
  ensureFixtures();
  console.log("fixtures ready in", OUT_DIR);
}
