// In-app QR scanning via getUserMedia + BarcodeDetector (DESIGN.md §5.3).
// Chromium-only by design; missing APIs produce explicit messages.

export function missingApis() {
  const missing = [];
  if (!navigator.mediaDevices?.getUserMedia) missing.push("navigator.mediaDevices.getUserMedia");
  if (!("BarcodeDetector" in globalThis)) missing.push("BarcodeDetector");
  return missing;
}

// Starts the camera on `video`, resolves with the decoded QR text.
// Returns {promise, stop}. Caller must call stop() to release the camera.
export function scanQr(video) {
  let stream = null;
  let raf = null;
  let stopped = false;

  const stop = () => {
    stopped = true;
    if (raf) cancelAnimationFrame(raf);
    if (stream) for (const track of stream.getTracks()) track.stop();
    video.srcObject = null;
  };

  const promise = (async () => {
    const detector = new BarcodeDetector({ formats: ["qr_code"] });
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment" },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();

    return new Promise((resolve, reject) => {
      const tick = async () => {
        if (stopped) {
          reject(new Error("scan cancelled"));
          return;
        }
        try {
          if (video.readyState >= 2) {
            const codes = await detector.detect(video);
            if (codes.length && codes[0].rawValue) {
              resolve(codes[0].rawValue);
              return;
            }
          }
        } catch (err) {
          reject(err);
          return;
        }
        raf = requestAnimationFrame(tick);
      };
      tick();
    });
  })();

  return { promise, stop };
}
