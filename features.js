// features.js — add-on for the attendance app. Mounted from server.js with:
//   const features = require('./features')(app, { q, one, pool }, auth, TZ);
// Gives: principal toggles, face matching, automatic parent alerts (WhatsApp / SMS).
// `auth` is your existing factory: auth() = any logged-in user, auth('principal') = principal only.

const SCHEMA = [
  { key: 'radius_m', group: 'Attendance', label: 'Allowed distance (metres)', type: 'number', def: +process.env.RADIUS_M || 100 },
  { key: 'max_accuracy', group: 'Attendance', label: 'Reject GPS worse than (metres)', type: 'number', def: +process.env.MAX_ACCURACY || 100 },
  { key: 'selfie_required', group: 'Attendance', label: 'Student selfie required', type: 'bool', def: process.env.REQUIRE_SELFIE !== 'false' },
  { key: 'class_photo_required', group: 'Attendance', label: 'Teacher class photo required', type: 'bool', def: true },
  { key: 'leave_enabled', group: 'Attendance', label: 'Leave requests', type: 'bool', def: true },
  { key: 'face_mode', group: 'Face matching', label: 'Face matching', type: 'select', options: ['off', 'warn', 'strict'], def: 'warn',
    help: 'off = ignore, warn = allow but flag mismatches, strict = block mismatches' },
  { key: 'face_threshold', group: 'Face matching', label: 'Match strictness (lower = stricter)', type: 'number', def: 0.5, help: '0.4 strict, 0.5 normal, 0.6 lenient' },
  { key: 'face_auto_enroll', group: 'Face matching', label: 'Save face from first attendance selfie', type: 'bool', def: true },
  { key: 'class_photo_match', group: 'Face matching', label: 'Auto-tick students found in class photo', type: 'bool', def: false },
  { key: 'alerts_enabled', group: 'Parent alerts', label: 'Automatic parent alerts', type: 'bool', def: false },
  { key: 'alert_channel', group: 'Parent alerts', label: 'Send via', type: 'select', options: ['manual', 'whatsapp', 'sms'], def: 'manual' },
  { key: 'alert_threshold', group: 'Parent alerts', label: 'Alert when attendance % below', type: 'number', def: 75 },
  { key: 'alert_cooldown_days', group: 'Parent alerts', label: 'Do not repeat low-attendance alert for (days)', type: 'number', def: 7 },
  { key: 'alert_absent_today', group: 'Parent alerts', label: 'Also alert for lectures missed today', type: 'bool', def: false },
];
const DEFAULTS = Object.fromEntries(SCHEMA.map(s => [s.key, s.def]));

module.exports = (app, { q, one, pool }, auth, TZ = 'Asia/Kolkata') => {
  const h = fn => (req, res, next) => fn(req, res).catch(next);
  let cache = null, cacheAt = 0;

  pool.query(`
    CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL);
    CREATE TABLE IF NOT EXISTS face_enrollments (user_id INTEGER PRIMARY KEY, descriptor JSONB NOT NULL, created_at TIMESTAMPTZ DEFAULT now());
    CREATE TABLE IF NOT EXISTS alert_log (id SERIAL PRIMARY KEY, student_id INTEGER, kind TEXT, channel TEXT, status TEXT, sent_at TIMESTAMPTZ DEFAULT now());
  `).catch(e => console.error('features: table setup failed', e.message));

  async function getSettings() {
    if (cache && Date.now() - cacheAt < 15000) return cache;
    const rows = await q('SELECT key, value FROM app_settings');
    cache = { ...DEFAULTS };
    rows.forEach(r => (cache[r.key] = r.value));
    cacheAt = Date.now();
    return cache;
  }

  // ── Settings ──
  app.get('/api/settings', auth(), h(async (req, res) => res.json({ schema: SCHEMA, values: await getSettings() })));
  app.put('/api/settings', auth('principal'), h(async (req, res) => {
    for (const s of SCHEMA) {
      if (!(s.key in req.body)) continue;
      let v = req.body[s.key];
      if (s.type === 'bool') v = v === true || v === 'true';
      else if (s.type === 'number') { v = Number(v); if (!isFinite(v) || v < 0) continue; }
      else if (!s.options.includes(v)) continue;
      await q('INSERT INTO app_settings(key,value) VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2', [s.key, JSON.stringify(v)]);
    }
    cache = null;
    res.json({ ok: true, values: await getSettings() });
  }));

  // ── Face matching ──
  const dist = (a, b) => Math.sqrt(a.reduce((t, x, i) => t + (x - b[i]) ** 2, 0));
  const validDesc = d => Array.isArray(d) && d.length === 128 && d.every(Number.isFinite);

  // Called from the mark-attendance route. Returns { ok, flagged, distance, message }.
  async function checkFace(userId, descriptor) {
    const S = await getSettings();
    if (S.face_mode === 'off') return { ok: true };
    const strict = S.face_mode === 'strict';
    const row = await one('SELECT descriptor FROM face_enrollments WHERE user_id=$1', [userId]);
    if (!row) {
      if (validDesc(descriptor) && S.face_auto_enroll) {
        await q('INSERT INTO face_enrollments(user_id, descriptor) VALUES($1,$2) ON CONFLICT DO NOTHING', [userId, JSON.stringify(descriptor)]);
        return { ok: true, message: 'Face saved for future checks' };
      }
      return { ok: !strict, flagged: true, message: 'Face not enrolled yet. Ask the principal.' };
    }
    if (!validDesc(descriptor)) return { ok: !strict, flagged: true, message: 'No clear face found in the selfie. Retake it in good light.' };
    const d = dist(descriptor, row.descriptor);
    const match = d <= S.face_threshold;
    return { ok: match || !strict, flagged: !match, distance: +d.toFixed(3), message: match ? 'Face matched' : 'Face does not match the enrolled student' };
  }

  app.delete('/api/face/:userId', auth('principal'), h(async (req, res) => { // principal resets a student's saved face
    await q('DELETE FROM face_enrollments WHERE user_id=$1', [+req.params.userId]);
    res.json({ ok: true });
  }));
  app.get('/api/face/enrolled', auth('principal'), h(async (_, res) =>
    res.json((await q('SELECT user_id FROM face_enrollments')).map(r => r.user_id))));
  app.get('/api/face/class/:classId', auth('teacher', 'principal'), h(async (req, res) => { // for matching the class photo
    const cid = +req.params.classId;
    if (req.user.role === 'teacher' && !(await one('SELECT 1 AS x FROM teacher_classes WHERE teacher_id=$1 AND class_id=$2', [req.user.id, cid])))
      return res.status(403).json({ error: 'Not allowed' });
    res.json(await q(`SELECT u.id, u.name, f.descriptor FROM users u JOIN face_enrollments f ON f.user_id=u.id
                      WHERE u.role='student' AND u.class_id=$1`, [cid]));
  }));

  // ── Parent alerts ──
  const phone = p => { const d = String(p || '').replace(/\D/g, ''); return d.length === 10 ? '91' + d : d; }; // 10 digits = India

  async function send(channel, st, short, full) {
    const to = phone(st.parent_phone);
    if (!to) throw new Error('no parent phone');
    if (channel === 'whatsapp') {
      const r = await fetch(`https://graph.facebook.com/v20.0/${process.env.WA_PHONE_ID}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.WA_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'template',
          template: { name: process.env.WA_TEMPLATE, language: { code: process.env.WA_LANG || 'en' },
            components: [{ type: 'body', parameters: [{ type: 'text', text: st.name }, { type: 'text', text: short }] }] } }),
      });
      if (!r.ok) throw new Error('WhatsApp ' + r.status + ' ' + (await r.text()).slice(0, 150));
    } else if (channel === 'sms') {
      const r = await fetch('https://www.fast2sms.com/dev/bulkV2', {
        method: 'POST', headers: { authorization: process.env.FAST2SMS_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ route: 'q', message: full, numbers: to.slice(-10) }),
      });
      if (!r.ok) throw new Error('SMS ' + r.status);
    } else throw new Error('channel is manual');
  }

  async function runAlerts() {
    const S = await getSettings();
    if (!S.alerts_enabled || S.alert_channel === 'manual') return { skipped: 'alerts are off or set to manual' };
    const jobs = [];
    const students = await q(`SELECT u.id, u.name, u.parent_phone,
      (SELECT COUNT(*) FROM sessions s WHERE s.class_id=u.class_id) AS total,
      (SELECT COUNT(*) FROM attendance a WHERE a.student_id=u.id) AS present
      FROM users u WHERE u.role='student' AND u.parent_phone IS NOT NULL`);
    students.filter(s => s.total > 0 && 100 * s.present / s.total < S.alert_threshold).forEach(s => {
      const pct = Math.round(100 * s.present / s.total);
      jobs.push({ st: s, kind: 'low', days: S.alert_cooldown_days, short: `${pct}% attendance`,
        full: `Dear Parent, ${s.name}'s attendance is ${pct}%, below the required ${S.alert_threshold}%. Please contact the college.` });
    });
    if (S.alert_absent_today) {
      const day = new Date().toLocaleDateString('en-CA', { timeZone: TZ });
      (await q(`SELECT u.id, u.name, u.parent_phone, COUNT(*) AS missed
        FROM users u JOIN sessions s ON s.class_id=u.class_id
        LEFT JOIN attendance a ON a.session_id=s.id AND a.student_id=u.id
        WHERE u.role='student' AND u.parent_phone IS NOT NULL AND a.id IS NULL
          AND to_char(to_timestamp(s.start_time/1000.0) AT TIME ZONE $2, 'YYYY-MM-DD') = $1
          AND NOT EXISTS (SELECT 1 FROM leaves l WHERE l.student_id=u.id AND l.status='approved' AND l.from_date<=$1 AND l.to_date>=$1)
        GROUP BY u.id`, [day, TZ])).forEach(s =>
        jobs.push({ st: s, kind: 'absent', days: 1, short: `absent for ${s.missed} lecture(s) today`,
          full: `Dear Parent, ${s.name} was absent for ${s.missed} lecture(s) today.` }));
    }
    const out = { sent: 0, failed: 0, skipped: 0 };
    for (const j of jobs) {
      const recent = await one(`SELECT 1 AS x FROM alert_log WHERE student_id=$1 AND kind=$2 AND status='sent'
        AND sent_at > now() - make_interval(days => $3::int)`, [j.st.id, j.kind, Math.max(1, Math.round(j.days))]);
      if (recent) { out.skipped++; continue; }
      let status = 'sent';
      try { await send(S.alert_channel, j.st, j.short, j.full); out.sent++; }
      catch (e) { status = 'failed: ' + e.message.slice(0, 120); out.failed++; }
      await q('INSERT INTO alert_log(student_id,kind,channel,status) VALUES($1,$2,$3,$4)', [j.st.id, j.kind, S.alert_channel, status]);
    }
    return out;
  }

  // An outside timer (cron-job.org) calls this once a day, because Render free sleeps.
  app.get('/api/cron/alerts', h(async (req, res) => {
    if (!process.env.CRON_KEY || req.query.key !== process.env.CRON_KEY) return res.status(403).json({ error: 'bad key' });
    res.json(await runAlerts());
  }));
  app.post('/api/alerts/run', auth('principal'), h(async (_, res) => res.json(await runAlerts())));
  app.get('/api/alerts/log', auth('principal'), h(async (_, res) =>
    res.json(await q('SELECT l.*, u.name FROM alert_log l LEFT JOIN users u ON u.id=l.student_id ORDER BY l.id DESC LIMIT 100'))));

  return { getSettings, checkFace, runAlerts };
};
