const crypto = require('crypto');
const express = require('express');
const cron = require('node-cron');

const config = require('./config');
// Google Sheets storage when GOOGLE_SHEET_ID is set, otherwise Supabase.
const realDb = process.env.GOOGLE_SHEET_ID ? require('./sheets') : require('./db');
const channels = require('./channels');
const { handleMessage } = require('./bot');

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function validSignature(rawBody, header) {
  if (!header || !rawBody) return false;
  const secrets = [process.env.META_APP_SECRET, process.env.IG_APP_SECRET].filter(Boolean);
  return secrets.some((s) => {
    const expected = 'sha256=' + crypto.createHmac('sha256', s).update(rawBody).digest('hex');
    return safeEqual(expected, header);
  });
}

// YYYY-MM-DD in India time, offset by a number of days.
function istDate(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Taps on the menu list / PT buttons arrive as ids; hand them to the bot as the same digits a customer would type.
const TAP_DIGITS = { pt_silver: '1', pt_gold: '2', pt_3p9: '3' };
function listOrButtonReply(i) {
  if (!i) return '';
  const r = i.list_reply || i.button_reply;
  if (!r) return '';
  const menu = /^menu_(\d)$/.exec(r.id || '');
  if (menu) return menu[1];
  return TAP_DIGITS[r.id] || r.title || '';
}

function extractMessages(body) {
  const out = [];
  if (body.object === 'whatsapp_business_account') {
    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        const v = change.value || {};
        const names = {};
        for (const c of v.contacts || []) names[c.wa_id] = c.profile && c.profile.name;
        for (const m of v.messages || []) {
          out.push({
            channel: 'whatsapp',
            externalId: m.from,
            name: names[m.from] || null,
            messageId: m.id,
            text:
              (m.text && m.text.body) ||
              (m.button && m.button.text) ||
              listOrButtonReply(m.interactive) ||
              '',
          });
        }
      }
    }
  } else if (body.object === 'instagram') {
    for (const entry of body.entry || []) {
      for (const ev of entry.messaging || []) {
        if (!ev.message || ev.message.is_echo) continue;
        if (ev.sender && String(ev.sender.id) === String(entry.id)) continue; // our own account
        out.push({
          channel: 'instagram',
          externalId: ev.sender.id,
          name: null,
          messageId: ev.message.mid,
          text: ev.message.text || '',
        });
      }
    }
  }
  return out;
}

// Template parameters may not contain new lines, tabs or more than 4 spaces in a row.
function cleanParam(value, max) {
  const v = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  return (v || '-').slice(0, max);
}
function staffAlertParams(text, alert) {
  if (!alert) return ['A customer', '-', cleanParam(text, 200)];
  return [cleanParam(alert.who, 60), cleanParam(alert.phone, 20), cleanParam(alert.need, 200)];
}

function createApp(overrides = {}) {
  const db = overrides.db || realDb;
  const send = overrides.send || channels.sendText;
  const waTemplate = overrides.waTemplate || channels.waTemplate;

  // Staff alerts. Free-form text only reaches a staff phone that messaged the bot number in the last 24h
  // (Meta error 131047), so once STAFF_ALERT_TEMPLATE names an approved UTILITY template the alert goes out
  // as that template instead. Template body params: {{1}} who, {{2}} their number, {{3}} what they need.
  // Unset => plain text exactly as before.
  const notifyOwner =
    overrides.notifyOwner ||
    (async (text, alert = null) => {
      const template = process.env.STAFF_ALERT_TEMPLATE;
      const lang = process.env.STAFF_ALERT_TEMPLATE_LANG || 'en';
      const params = staffAlertParams(text, alert);
      for (const number of channels.ownerNumbers()) {
        try {
          if (template) await waTemplate(number, template, lang, params);
          else await channels.waText(number, text);
        } catch (e) {
          console.error(`Owner alert to ${number} failed:`, e.message);
          if (template) {
            // Template refused (for example paused or renamed): still try plain text, which works inside the 24h window.
            try { await channels.waText(number, text); } catch (e2) { console.error(`Owner alert text fallback to ${number} failed:`, e2.message); }
          }
        }
      }
    });

  const sendList = overrides.sendList || channels.waList;
  const sendButtons = overrides.sendButtons || channels.waButtons;
  const deps = { db, send, sendList, sendButtons, notifyOwner };
  // Menu bot (ESM) is loaded lazily. null = disabled, and the keyword bot below keeps answering WhatsApp.
  const enquiryReady =
    overrides.enquiryEngine !== undefined
      ? Promise.resolve(overrides.enquiryEngine)
      : import('./enquiry-bot/factory.js')
          .then((m) => m.createEnquiryEngine({ legacyDb: db, notifyOwner }))
          .catch((e) => {
            console.error('Enquiry bot failed to load; keyword bot stays active:', e.message);
            return null;
          });
  const app = express();
  app.enquiryReady = enquiryReady;

  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  app.get('/', (_req, res) => res.json({ ok: true, service: 'gold-fitness-automation' }));

  // Meta webhook verification handshake.
  app.get('/webhook', (req, res) => {
    const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;
    if (mode === 'subscribe' && process.env.VERIFY_TOKEN && safeEqual(token || '', process.env.VERIFY_TOKEN)) {
      return res.status(200).send(challenge);
    }
    return res.sendStatus(403);
  });

  app.post('/webhook', async (req, res) => {
    if (!overrides.skipSignature && !validSignature(req.rawBody, req.get('x-hub-signature-256'))) {
      return res.sendStatus(401);
    }

    // WhatsApp goes to the menu bot when it is enabled: it saves the event BEFORE acknowledging, drops duplicates by
    // message id, ignores delivery-status events, and is the only sender (the keyword bot is skipped for WhatsApp).
    if ((req.body || {}).object === 'whatsapp_business_account') {
      const engine = await enquiryReady;
      if (engine) {
        let pending;
        try {
          pending = await engine.ingest(req.body);
        } catch (e) {
          console.error('Inbound save failed; asking Meta to retry:', e.message);
          return res.sendStatus(500);
        }
        res.sendStatus(200);
        for (const wamid of pending) setImmediate(() => engine.process(wamid).catch((e) => console.error('Enquiry bot error:', e.message)));
        return;
      }
    }

    res.sendStatus(200); // answer fast; Meta retries slow responses

    const messages = extractMessages(req.body || {});
    for (const m of messages) {
      handleMessage(m, deps).catch((e) => console.error('Message handling failed:', e.message));
    }
  });

  function requireAdmin(req, res, next) {
    if (!process.env.ADMIN_KEY || !safeEqual(req.get('x-admin-key') || '', process.env.ADMIN_KEY)) {
      return res.sendStatus(401);
    }
    next();
  }

  async function runReminders() {
    const target = istDate(config.renewalReminderDays);
    const members = await db.membersExpiringOn(target);
    let sent = 0;
    let failed = 0;
    for (const mem of members) {
      try {
        const t = config.templates.renewal;
        await waTemplate(mem.phone, t.name, t.language, [mem.name || 'there', target]);
        await db.markReminded(mem.id, target);
        sent++;
      } catch (e) {
        failed++;
        console.error(`Reminder to member ${mem.id} failed:`, e.message);
      }
      await sleep(overrides.noDelay ? 0 : 150);
    }
    return { target, sent, failed };
  }

  app.post('/admin/run-reminders', requireAdmin, async (_req, res) => {
    try {
      res.json(await runReminders());
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // Body: { audience: "leads"|"members", template, language, params: ["Hi {{name}}", ...], dryRun: true }
  app.post('/admin/broadcast', requireAdmin, async (req, res) => {
    try {
      const { audience = 'leads', template, language = 'en', params = [], dryRun = true } = req.body || {};
      if (!template) return res.status(400).json({ error: 'template is required' });
      const people = await db.audience(audience);
      if (dryRun) return res.json({ dryRun: true, recipients: people.length });

      let sent = 0;
      let failed = 0;
      for (const p of people) {
        try {
          const filled = params.map((x) => String(x).replace(/\{\{name\}\}/g, p.name || 'there'));
          await waTemplate(p.phone, template, language, filled);
          sent++;
        } catch (e) {
          failed++;
          console.error(`Broadcast to ${p.id} failed:`, e.message);
        }
        await sleep(overrides.noDelay ? 0 : 150);
      }
      res.json({ dryRun: false, recipients: people.length, sent, failed });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  app.runReminders = runReminders;
  return app;
}

if (require.main === module) {
  const storage = process.env.GOOGLE_SHEET_ID ? ['GOOGLE_SERVICE_ACCOUNT_JSON'] : ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY'];
  const required = [...storage, 'WA_PHONE_NUMBER_ID', 'WA_ACCESS_TOKEN', 'VERIFY_TOKEN', 'META_APP_SECRET', 'ADMIN_KEY'];
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`Missing environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }

  const app = createApp();
  const port = process.env.PORT || 3000;

  // Check storage access first so a wrong sheet ID or missing share shows up at startup, not on the first message.
  Promise.resolve(realDb.init ? realDb.init() : null)
    .then(() => {
      app.listen(port, () => console.log(`Gold Fitness automation listening on ${port}`));
      app.enquiryReady.then((e) => e && e.startBackground()).catch(() => {});

      // Daily renewal reminders at 9:00 AM India time.
      cron.schedule('0 9 * * *', () => {
        app.runReminders().then((r) => console.log('Reminders:', r)).catch((e) => console.error('Reminder run failed:', e.message));
      }, { timezone: 'Asia/Kolkata' });
    })
    .catch((e) => {
      console.error('Storage check failed:', e.message);
      process.exit(1);
    });
}

module.exports = { createApp, extractMessages, istDate };
