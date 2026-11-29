// Run once from the project folder:  node apply-html-patch.js
// Edits public/index.html (adds Settings tab, face check on selfie, auto-tick, reset face). Backup: public/index.html.bak
const fs = require('fs'), vm = require('vm');
const FILE = 'public/index.html';
const raw = fs.readFileSync(FILE, 'utf8');
const crlf = raw.includes('\r\n');
let s = raw.replace(/\r\n/g, '\n');
if (s.includes('/features.js')) { console.log('Already patched.'); process.exit(0); }

function rep(find, to) {
  const n = s.split(find).length - 1;
  if (n !== 1) { console.error(`STOP: expected 1 match but found ${n} for:\n  ${find}\nNothing was changed.`); process.exit(1); }
  s = s.split(find).join(to);
}

// 1. styles for the settings panel
rep('.tabs { margin-bottom:12px; }', `.tabs { margin-bottom:12px; }
  #settingsBox label { color:var(--ink); margin:0; }
  #settingsBox input[type=checkbox] { width:22px; height:22px; flex:none; }
  #settingsBox select, #settingsBox input[type=number] { width:130px; flex:none; }
  #settingsBox h3 { font-size:1rem; margin:16px 0 4px; }`);

// 2. load features.js before the main script
rep('<script>\nconst $ = id => document.getElementById(id);', '<script src="/features.js"></script>\n<script>\nconst $ = id => document.getElementById(id);');

// 3. teacher: read settings, photo toggle, auto-tick from class photo
rep(`const classes = await api('/classes'); let photo = null;`,
`const classes = await api('/classes'); let photo = null;
  let cfg = {}; try { cfg = (await Features.api('/api/settings')).values; } catch (e) {}`);
rep(`if (!photo) throw new Error('Take a photo of the students first');`,
    `if (!photo && cfg.class_photo_required !== false) throw new Error('Take a photo of the students first');`);
rep(`const refresh = await sessionPanel($('panel'), r.session_id, true);`,
`const refresh = await sessionPanel($('panel'), r.session_id, true);
      if (cfg.class_photo_match && photo) (async () => { // auto-tick students found in the class photo
        try {
          const img = new Image(); img.src = photo; await img.decode();
          const m = await Features.matchClassPhoto(img, +$('cls').value, cfg.face_threshold);
          for (const id of m.presentIds) await api('/sessions/' + r.session_id + '/override', { student_id: id, present: true });
          refresh();
        } catch (e) {}
      })();`);

// 4. student: read settings, face check with the selfie, show the result
rep('let sid = null;',
`let sid = null;
  let cfg = {};
  try { Features.api('/api/settings').then(d => { cfg = d.values; if (cfg.selfie_required === false) $('sf').previousElementSibling.textContent = 'Selfie (optional)'; }).catch(() => {}); } catch (e) {}`);
rep(`const f = $('sf').files[0]; if (!f) throw new Error('Take a selfie first');`,
    `const f = $('sf').files[0]; if (!f && cfg.selfie_required !== false) throw new Error('Take a selfie first');`);
rep(`const r = await api('/attendance/mark', { ...(await getPos()), selfie: await resize(f, 480), session_id: sid });`,
`const selfie = f ? await resize(f, 480) : null;
      let descriptor = null;
      if (selfie && cfg.face_mode !== 'off') {
        msg($('mkMsg'), 'Checking your face (the first time can take a few seconds)...', true);
        try { descriptor = await Features.fromDataUrl(selfie); } catch (e) {}
        msg($('mkMsg'), 'Getting your location...', true);
      }
      const r = await api('/attendance/mark', { ...(await getPos()), selfie, descriptor, session_id: sid });`);
rep('Marked present (${r.distance_m} m from teacher)', "Marked present (${r.distance_m} m from teacher)${r.face ? '. ' + r.face : ''}");

// 5. principal: Settings tab + alert log
rep('<button class="tab" data-t="users">Users</button>', '<button class="tab" data-t="users">Users</button><button class="tab" data-t="settings">Settings</button>');
rep('const tabs = { overview, sessions, defaulters, leaves, users };', 'const tabs = { overview, sessions, defaulters, leaves, users, settings };');
rep('function leaves() {', `async function settings() {
  $('tab').innerHTML = '<div class="card" id="settingsBox">Loading...</div><div class="card"><strong>Parent alert log</strong><div id="alog" class="muted">Loading...</div></div>';
  try { await Features.renderSettings($('settingsBox')); } catch (e) { $('settingsBox').textContent = e.message; }
  try {
    const log = await api('/alerts/log');
    $('alog').innerHTML = log.length ? '<table>' + log.slice(0, 30).map(l => '<tr><td>' + esc(l.name || l.student_id) + '<br><span class="muted">' + new Date(l.sent_at).toLocaleString() + '</span></td><td>' + esc(l.kind) + ' via ' + esc(l.channel) + '</td><td class="' + (l.status === 'sent' ? 'ok' : 'err') + '">' + esc(l.status) + '</td></tr>').join('') + '</table>' : 'No alerts sent yet.';
  } catch (e) { $('alog').textContent = e.message; }
}
function leaves() {`);

// 6. principal: "Reset face" button next to each student
rep('Reset password</button></td></tr>', "Reset password</button>${u.role === 'student' ? ' <button class=\"ghost\" data-f=\"' + u.id + '\">Reset face</button>' : ''}</td></tr>");
rep(`$('ulist').onclick = async e => { const b = e.target.closest('button[data-r]'); if (!b) return;`,
    `$('ulist').onclick = async e => { const fb = e.target.closest('button[data-f]'); if (fb) { if (!confirm("Reset this student's saved face? Their next selfie becomes the new saved face.")) return; try { await Features.api('/api/face/' + fb.dataset.f, { method: 'DELETE' }); alert('Face reset'); } catch (err) { alert(err.message); } return; } const b = e.target.closest('button[data-r]'); if (!b) return;`);

// safety check: the page script must still be valid JavaScript
const scripts = [...s.matchAll(/<script>\n([\s\S]*?)<\/script>/g)];
try { new vm.Script(scripts[scripts.length - 1][1]); }
catch (e) { console.error('STOP: the edited page has a syntax error (' + e.message + '). Nothing was changed.'); process.exit(1); }

fs.writeFileSync(FILE + '.bak', raw);
fs.writeFileSync(FILE, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('Done. public/index.html updated (backup: public/index.html.bak).');
