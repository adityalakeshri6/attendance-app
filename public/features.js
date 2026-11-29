// public/features.js — browser side. Add to index.html before your main script:
//   <script src="/features.js"></script>
// Everything lives on window.Features.
window.Features = (() => {
  const LIB = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.12/dist/face-api.js';
  const MODELS = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.12/model/';
  let ready = null;

  // If your app keeps the login token under another name, call Features.setTokenGetter(() => yourToken)
  let getToken = () => localStorage.getItem('token');
  async function api(path, opts = {}) {
    const r = await fetch(path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken(), ...(opts.headers || {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Request failed');
    return data;
  }

  function load() {
    if (ready) return ready;
    ready = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = LIB;
      s.onload = async () => {
        try {
          await faceapi.nets.tinyFaceDetector.loadFromUri(MODELS);
          await faceapi.nets.faceLandmark68Net.loadFromUri(MODELS);
          await faceapi.nets.faceRecognitionNet.loadFromUri(MODELS);
          resolve();
        } catch (e) { reject(e); }
      };
      s.onerror = () => reject(new Error('Could not load face library'));
      document.head.appendChild(s);
    });
    return ready;
  }

  // el = <img>, <video> or <canvas>. Returns 128 numbers, or null if no face.
  async function descriptor(el) {
    await load();
    const d = await faceapi.detectSingleFace(el, new faceapi.TinyFaceDetectorOptions({ inputSize: 320 })).withFaceLandmarks().withFaceDescriptor();
    return d ? Array.from(d.descriptor) : null;
  }

  // Teacher class photo: returns ids of enrolled students found in the photo.
  async function matchClassPhoto(imgEl, classId, threshold = 0.5) {
    await load();
    const roster = await api('/api/face/class/' + classId);
    const faces = await faceapi.detectAllFaces(imgEl, new faceapi.TinyFaceDetectorOptions({ inputSize: 608 })).withFaceLandmarks().withFaceDescriptors();
    const found = new Set();
    faces.forEach(f => {
      let best = null, bd = 9;
      roster.forEach(s => {
        const d = faceapi.euclideanDistance(f.descriptor, s.descriptor);
        if (d < bd) { bd = d; best = s; }
      });
      if (best && bd <= threshold) found.add(best.id);
    });
    return { presentIds: [...found], facesSeen: faces.length, enrolledInClass: roster.length };
  }

  // turns a photo data-URL (like your selfie string) into a face reading; returns null on any problem
  async function fromDataUrl(url) {
    try { const img = new Image(); img.src = url; await img.decode(); return await descriptor(img); } catch (e) { return null; }
  }

  const enroll = async el => {
    const d = await descriptor(el);
    if (!d) throw new Error('No face found, retake the selfie in good light');
    return api('/api/face/enroll', { method: 'POST', body: { descriptor: d } });
  };

  // Principal settings panel: Features.renderSettings(document.getElementById('settingsBox'))
  async function renderSettings(box) {
    const { schema, values } = await api('/api/settings');
    box.innerHTML = '';
    let group = '';
    schema.forEach(s => {
      if (s.group !== group) { group = s.group; const h = document.createElement('h3'); h.textContent = group; box.appendChild(h); }
      const row = document.createElement('label');
      row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:12px;padding:8px 0';
      row.innerHTML = `<span>${s.label}${s.help ? `<br><small style="opacity:.6">${s.help}</small>` : ''}</span>`;
      let input;
      if (s.type === 'bool') { input = document.createElement('input'); input.type = 'checkbox'; input.checked = !!values[s.key]; }
      else if (s.type === 'select') {
        input = document.createElement('select');
        s.options.forEach(o => { const op = new Option(o, o); op.selected = values[s.key] === o; input.add(op); });
      } else { input = document.createElement('input'); input.type = 'number'; input.step = 'any'; input.value = values[s.key]; input.style.width = '80px'; }
      input.onchange = async () => {
        try { await api('/api/settings', { method: 'PUT', body: { [s.key]: s.type === 'bool' ? input.checked : input.value } }); }
        catch (e) { alert(e.message); }
      };
      row.appendChild(input);
      box.appendChild(row);
    });
    const btn = document.createElement('button');
    btn.textContent = 'Send parent alerts now';
    btn.onclick = async () => { try { alert(JSON.stringify(await api('/api/alerts/run', { method: 'POST' }))); } catch (e) { alert(e.message); } };
    box.appendChild(btn);
  }

  return { api, load, descriptor, fromDataUrl, enroll, matchClassPhoto, renderSettings, setTokenGetter: f => (getToken = f) };
})();
