/**
 * fingerprint-noise.js
 *
 * Adds small deterministic per-document noise to Canvas and Audio API outputs.
 * This is intentionally local and lazy: no service-worker chatter, no timers.
 */

// Module-scope guard. A global flag was page-writable — one inline script
// setting it disabled the scriptlet — and enumerable via Object.keys(window).
// The bundle is one realm per frame, so a module variable suffices.
let applied = false;

export function fingerprintNoise() {
  if (applied) return;
  applied = true;

  const seedBuffer = new Uint32Array(1);
  crypto.getRandomValues(seedBuffer);
  const seed = seedBuffer[0] || 1;

  const clampByte = (value) => Math.max(0, Math.min(255, value));
  const clampAudio = (value) => Math.max(-1, Math.min(1, value));

  const bitNoise = (salt) => {
    let x = (seed ^ salt) >>> 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x & 1) === 0 ? -1 : 1;
  };

  const perturbPixels = (data, salt) => {
    for (let i = 0; i < data.length; i += 256) {
      data[i] = clampByte(data[i] + bitNoise(salt + i));
    }
  };

  const perturbAudio = (data, salt) => {
    for (let i = 0; i < data.length; i += 256) {
      data[i] = clampAudio(data[i] + (bitNoise(salt + i) * 1e-7));
    }
  };

  const getCanvasSalt = (canvas) => {
    const width = Number(canvas?.width) || 0;
    const height = Number(canvas?.height) || 0;
    return ((width << 16) ^ height) >>> 0;
  }

  // ---------------------------------------------------------------------------
  // Canvas Fingerprinting Protection
  //
  // Intentionally do NOT force willReadFrequently — that flag pushes the
  // backing store to CPU memory and destroys framerate on legitimate
  // canvas-heavy sites (games, photo editors, maps). Perturbing the output
  // of getImageData and toDataURL is enough to defeat fingerprinting.
  // ---------------------------------------------------------------------------
  const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
  CanvasRenderingContext2D.prototype.getImageData = function (x, y, w, h) {
    const imageData = origGetImageData.apply(this, arguments);
    perturbPixels(imageData.data, ((x << 24) ^ (y << 16) ^ (w << 8) ^ h) >>> 0);
    return imageData;
  };

  const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
  HTMLCanvasElement.prototype.toDataURL = function () {
    try {
      const offscreen = document.createElement('canvas');
      offscreen.width = this.width;
      offscreen.height = this.height;
      const octx = offscreen.getContext('2d');
      if (octx) {
        octx.drawImage(this, 0, 0);
        // The NATIVE methods, on the scratch canvas (REVIEW-2026-12 S8).
        // `offscreen.toDataURL` is this very wrapper: calling it recursed —
        // one page call allocated thousands of full-size canvases before the
        // stack overflowed into the catch below — and `octx.getImageData` is
        // the wrapper above, which perturbed the pixels a second time.
        const imageData = origGetImageData.call(octx, 0, 0, offscreen.width, offscreen.height);
        perturbPixels(imageData.data, getCanvasSalt(this));
        octx.putImageData(imageData, 0, 0);
        return origToDataURL.apply(offscreen, arguments);
      }
    } catch { }
    return origToDataURL.apply(this, arguments);
  };

  // ---------------------------------------------------------------------------
  // Audio Fingerprinting Protection
  //
  // Hook OfflineAudioContext.startRendering — that's the API fingerprinters
  // use to capture audio output deterministically. Perturb a clone of the
  // rendered buffer rather than the live channel data (mutating live
  // channel data corrupts playback on every audio-capable site).
  // ---------------------------------------------------------------------------
  const OfflineAudioContextCtor = window.OfflineAudioContext;
  if (OfflineAudioContextCtor?.prototype?.startRendering) {
    const origRender = OfflineAudioContextCtor.prototype.startRendering;
    OfflineAudioContextCtor.prototype.startRendering = function () {
      const promise = origRender.apply(this, arguments);
      return promise.then((buffer) => {
        try {
          for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
            const live = buffer.getChannelData(ch);
            const clone = new Float32Array(live);
            perturbAudio(clone, (ch + 1) >>> 0);
            live.set(clone); // Replace values in-place; rendered output buffer is not played back anywhere else.
          }
        } catch { /* ignore */ }
        return buffer;
      });
    };
  }
}
