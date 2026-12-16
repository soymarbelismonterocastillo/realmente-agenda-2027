const crypto = require("crypto");

const GITHUB_OWNER = process.env.DB_GITHUB_OWNER || "soymarbelismonterocastillo";
const GITHUB_REPO = process.env.DB_GITHUB_REPO || "realmente-agenda-db";
const GITHUB_TOKEN = process.env.DB_GITHUB_TOKEN;
const ADMIN_PIN = process.env.ADMIN_PIN || "RM2027";

const ARG_OFFSET_MS = -3 * 60 * 60 * 1000;

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function normalizePhone(phone) {
  return String(phone || "").replace(/\D/g, "");
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function parseTimeToMinutes(str) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(str || "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function minutesToTime(mins) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${pad2(h)}:${pad2(m)}`;
}

function getArgDateList(daysAhead) {
  const nowArgMs = Date.now() + ARG_OFFSET_MS;
  const base = new Date(nowArgMs);
  const y = base.getUTCFullYear();
  const m = base.getUTCMonth();
  const d = base.getUTCDate();
  const out = [];
  for (let i = 0; i < daysAhead; i++) {
    const dt = new Date(Date.UTC(y, m, d + i, 12, 0, 0));
    const dateStr = `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
    const weekday = dt.getUTCDay(); // 0=Dom..6=Sab
    out.push({ date: dateStr, weekday });
  }
  return out;
}

function slotToUtcDate(dateStr, timeStr) {
  return new Date(`${dateStr}T${timeStr}:00-03:00`);
}

function generateDailyTimes(settings) {
  const startMin = parseTimeToMinutes(settings.startTime || "08:00");
  const endMin = parseTimeToMinutes(settings.endTime || "19:00");
  const interval = Number(settings.slotIntervalMinutes) === 30 ? 30 : 60;
  if (startMin === null || endMin === null || startMin > endMin) return [];
  const times = [];
  for (let m = startMin; m <= endMin; m += interval) {
    times.push(minutesToTime(m));
  }
  return times;
}

function ensureDbShape(db) {
  if (!db.settings) db.settings = {};
  db.settings = {
    title: db.settings.title || "Sesión de Diagnóstico 1 a 1 · Diseña tu Año 2027",
    durationMinutes: Number(db.settings.durationMinutes) || 30,
    slotIntervalMinutes: Number(db.settings.slotIntervalMinutes) === 30 ? 30 : 60,
    startTime: db.settings.startTime || "08:00",
    endTime: db.settings.endTime || "19:00",
    activeWeekdays: Array.isArray(db.settings.activeWeekdays)
      ? db.settings.activeWeekdays
      : [1, 2, 3, 4, 5, 6],
    daysAhead: Math.min(45, Math.max(7, Number(db.settings.daysAhead) || 21)),
    minLeadMinutes: Math.max(0, Number(db.settings.minLeadMinutes ?? 120)),
    whatsappMarbelis: db.settings.whatsappMarbelis || "5491134035203",
    meetingUrl: db.settings.meetingUrl || "",
    meetingPlatform: db.settings.meetingPlatform || "Zoom"
  };
  if (!Array.isArray(db.blockedDays)) db.blockedDays = [];
  if (!db.blockedSlots || typeof db.blockedSlots !== "object") db.blockedSlots = {};
  if (!Array.isArray(db.bookings)) db.bookings = [];
  return db;
}

async function readDb() {
  if (!GITHUB_TOKEN) {
    throw new Error("DB_GITHUB_TOKEN no configurado en el servidor.");
  }
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/db.json?ref=main`;
  const resp = await fetch(url, {
    headers: {
      Authorization: `token ${GITHUB_TOKEN}`,
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "RealMente-Agenda-2027"
    },
    cache: "no-store"
  });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Error leyendo DB (${resp.status}): ${txt}`);
  }
  const file = await resp.json();
  const decoded = Buffer.from(file.content, "base64").toString("utf-8");
  return { db: ensureDbShape(JSON.parse(decoded)), sha: file.sha };
}

async function writeDb(db, sha, message) {
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/db.json`;
  const content = Buffer.from(JSON.stringify(db, null, 2), "utf-8").toString("base64");
  const resp = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `token ${GITHUB_TOKEN}`,
      Accept: "application/vnd.github.v3+json",
      "Content-Type": "application/json",
      "User-Agent": "RealMente-Agenda-2027"
    },
    body: JSON.stringify({
      message: message || "chore: update agenda db.json",
      content,
      sha,
      branch: "main"
    })
  });
  if (resp.status === 409) return { conflict: true };
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Error guardando DB (${resp.status}): ${txt}`);
  }
  return { conflict: false };
}

async function mutateDb(mutator, message, maxRetries = 3) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const { db, sha } = await readDb();
    const result = await mutator(db);
    if (result && result.abort) return result.response;
    const writeRes = await writeDb(db, sha, message);
    if (!writeRes.conflict) return result ? result.response : { ok: true };
  }
  throw new Error("Hubo mucha concurrencia en este segundo. Por favor intenta nuevamente.");
}

async function parseBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function checkPin(pin) {
  return String(pin || "").trim() === String(ADMIN_PIN).trim();
}

function buildPublicSlots(db) {
  const s = db.settings;
  const times = generateDailyTimes(s);
  const days = getArgDateList(s.daysAhead);
  const minCutoffMs = Date.now() + s.minLeadMinutes * 60 * 1000;

  const activeBookingsMap = new Map();
  for (const b of db.bookings) {
    if (b.status === "CONFIRMADA") {
      activeBookingsMap.set(`${b.date}|${b.time}`, true);
    }
  }

  const availableSlots = [];
  for (const day of days) {
    if (!s.activeWeekdays.includes(day.weekday)) continue;
    if (db.blockedDays.includes(day.date)) continue;
    const dayBlocked = new Set(db.blockedSlots[day.date] || []);

    for (const time of times) {
      if (dayBlocked.has(time)) continue;
      if (activeBookingsMap.has(`${day.date}|${time}`)) continue;
      const utcDt = slotToUtcDate(day.date, time);
      if (Number.isNaN(utcDt.getTime()) || utcDt.getTime() < minCutoffMs) continue;
      availableSlots.push({
        argDate: day.date,
        argTime: time,
        iso: utcDt.toISOString()
      });
    }
  }
  return availableSlots;
}

function buildAdminGrid(db) {
  const s = db.settings;
  const times = generateDailyTimes(s);
  const days = getArgDateList(s.daysAhead);
  const nowMs = Date.now();

  const bookingMap = new Map();
  for (const b of db.bookings) {
    if (b.status === "CONFIRMADA") {
      bookingMap.set(`${b.date}|${b.time}`, b);
    }
  }

  return days.map((day) => {
    const weekdayActive = s.activeWeekdays.includes(day.weekday);
    const dayBlocked = db.blockedDays.includes(day.date);
    const blockedSet = new Set(db.blockedSlots[day.date] || []);

    const slots = times.map((time) => {
      const utcDt = slotToUtcDate(day.date, time);
      const isPast = utcDt.getTime() < nowMs;
      const booking = bookingMap.get(`${day.date}|${time}`) || null;
      let status = "AVAILABLE";
      if (booking) status = "BOOKED";
      else if (dayBlocked) status = "DAY_BLOCKED";
      else if (blockedSet.has(time)) status = "BLOCKED";
      else if (!weekdayActive) status = "WEEKDAY_OFF";
      else if (isPast) status = "PAST";

      return {
        time,
        iso: utcDt.toISOString(),
        status,
        bookingId: booking ? booking.id : null,
        guestName: booking ? booking.name : null
      };
    });

    return {
      date: day.date,
      weekday: day.weekday,
      weekdayActive,
      dayBlocked,
      slots
    };
  });
}

module.exports = async function handler(req, res) {
  try {
    const urlObj = new URL(req.url, `https://${req.headers.host || "localhost"}`);
    const method = req.method || "GET";

    if (method === "GET") {
      const action = urlObj.searchParams.get("action") || "slots";
      if (action === "slots") {
        const { db } = await readDb();
        const slots = buildPublicSlots(db);
        return sendJson(res, 200, {
          ok: true,
          settings: {
            title: db.settings.title,
            durationMinutes: db.settings.durationMinutes,
            meetingPlatform: db.settings.meetingPlatform,
            whatsappMarbelis: db.settings.whatsappMarbelis
          },
          slots
        });
      }
      return sendJson(res, 400, { ok: false, error: "Acción no válida." });
    }

    if (method === "POST") {
      const body = await parseBody(req);
      const action = body.action;

      if (action === "book") {
        const date = String(body.argDate || "").trim();
        const time = String(body.argTime || "").trim();
        const name = String(body.name || "").trim();
        const email = normalizeEmail(body.email);
        const whatsapp = String(body.whatsapp || "").trim();
        const goal = String(body.goal || "").trim();
        const clientTz = String(body.timezone || "America/Argentina/Buenos_Aires").trim();

        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
          return sendJson(res, 400, { ok: false, error: "Selecciona un día y horario válido." });
        }
        if (!name || !email || !goal) {
          return sendJson(res, 400, { ok: false, error: "Por favor completa tu nombre, correo y objetivo." });
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return sendJson(res, 400, { ok: false, error: "Ingresa un correo electrónico válido." });
        }
        if (whatsapp && normalizePhone(whatsapp).length < 7) {
          return sendJson(res, 400, { ok: false, error: "Si ingresas WhatsApp, incluye el código de país." });
        }

        const result = await mutateDb((db) => {
          const s = db.settings;
          const times = generateDailyTimes(s);
          if (!times.includes(time)) {
            return {
              abort: true,
              response: { status: 400, body: { ok: false, error: "Ese horario no está habilitado." } }
            };
          }

          const days = getArgDateList(s.daysAhead);
          const dayInfo = days.find((d) => d.date === date);
          if (!dayInfo || !s.activeWeekdays.includes(dayInfo.weekday)) {
            return {
              abort: true,
              response: { status: 409, body: { ok: false, error: "Ese día no está disponible para reservas." } }
            };
          }

          if (db.blockedDays.includes(date) || (db.blockedSlots[date] || []).includes(time)) {
            return {
              abort: true,
              response: { status: 409, body: { ok: false, error: "Ese horario ya fue bloqueado. Por favor elige otro." } }
            };
          }

          const utcDt = slotToUtcDate(date, time);
          const minCutoffMs = Date.now() + s.minLeadMinutes * 60 * 1000;
          if (Number.isNaN(utcDt.getTime()) || utcDt.getTime() < minCutoffMs) {
            return {
              abort: true,
              response: { status: 409, body: { ok: false, error: "Ese horario ya pasó o está muy próximo. Elige uno posterior." } }
            };
          }

          const conflict = db.bookings.find(
            (b) => b.status === "CONFIRMADA" && b.date === date && b.time === time
          );
          if (conflict) {
            return {
              abort: true,
              response: { status: 409, body: { ok: false, error: "Alguien acaba de reservar ese horario. Elige otro disponible." } }
            };
          }

          const booking = {
            id: "AG-" + crypto.randomBytes(4).toString("hex").toUpperCase(),
            date,
            time,
            iso: utcDt.toISOString(),
            durationMinutes: s.durationMinutes,
            name,
            email,
            whatsapp,
            goal,
            clientTimezone: clientTz,
            status: "CONFIRMADA",
            createdAt: new Date().toISOString()
          };
          db.bookings.push(booking);

          return {
            abort: false,
            response: {
              status: 200,
              body: {
                ok: true,
                booking: {
                  id: booking.id,
                  argDate: booking.date,
                  argTime: booking.time,
                  iso: booking.iso,
                  durationMinutes: booking.durationMinutes,
                  name: booking.name,
                  email: booking.email,
                  whatsapp: booking.whatsapp,
                  goal: booking.goal
                },
                meeting: {
                  platform: s.meetingPlatform,
                  url: s.meetingUrl || "",
                  whatsappMarbelis: s.whatsappMarbelis
                }
              }
            }
          };
        }, `feat: booking ${date} ${time} - ${name}`);

        return sendJson(res, result.status, result.body);
      }

      // Admin endpoints
      if (!checkPin(body.pin)) {
        return sendJson(res, 401, { ok: false, error: "Clave incorrecta." });
      }

      if (action === "admin_dashboard") {
        const { db } = await readDb();
        const confirmed = db.bookings.filter((b) => b.status === "CONFIRMADA");
        return sendJson(res, 200, {
          ok: true,
          settings: db.settings,
          blockedDays: db.blockedDays,
          blockedSlots: db.blockedSlots,
          bookings: db.bookings.slice().reverse(),
          grid: buildAdminGrid(db),
          stats: {
            confirmedCount: confirmed.length,
            totalBookings: db.bookings.length,
            blockedDaysCount: db.blockedDays.length
          }
        });
      }

      if (action === "toggle_slot_block") {
        const date = String(body.date || "").trim();
        const time = String(body.time || "").trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
          return sendJson(res, 400, { ok: false, error: "Fecha u hora inválida." });
        }

        const result = await mutateDb((db) => {
          const list = Array.isArray(db.blockedSlots[date]) ? db.blockedSlots[date] : [];
          const idx = list.indexOf(time);
          let blockedNow = false;
          if (idx >= 0) {
            list.splice(idx, 1);
            if (list.length === 0) delete db.blockedSlots[date];
            else db.blockedSlots[date] = list.sort();
            blockedNow = false;
          } else {
            list.push(time);
            db.blockedSlots[date] = Array.from(new Set(list)).sort();
            blockedNow = true;
          }
          return {
            abort: false,
            response: { status: 200, body: { ok: true, blocked: blockedNow, grid: buildAdminGrid(db) } }
          };
        }, `chore: toggle slot ${date} ${time}`);

        return sendJson(res, result.status, result.body);
      }

      if (action === "toggle_day_block") {
        const date = String(body.date || "").trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
          return sendJson(res, 400, { ok: false, error: "Fecha inválida." });
        }
        const result = await mutateDb((db) => {
          const idx = db.blockedDays.indexOf(date);
          let blockedNow = false;
          if (idx >= 0) {
            db.blockedDays.splice(idx, 1);
            blockedNow = false;
          } else {
            db.blockedDays.push(date);
            db.blockedDays.sort();
            blockedNow = true;
          }
          return {
            abort: false,
            response: { status: 200, body: { ok: true, blocked: blockedNow, grid: buildAdminGrid(db) } }
          };
        }, `chore: toggle day ${date}`);

        return sendJson(res, result.status, result.body);
      }

      if (action === "bulk_block_time") {
        const time = String(body.time || "").trim();
        const block = Boolean(body.block);
        if (!/^\d{2}:\d{2}$/.test(time)) {
          return sendJson(res, 400, { ok: false, error: "Hora inválida." });
        }
        const result = await mutateDb((db) => {
          const days = getArgDateList(db.settings.daysAhead);
          for (const d of days) {
            const list = Array.isArray(db.blockedSlots[d.date]) ? db.blockedSlots[d.date] : [];
            if (block) {
              if (!list.includes(time)) list.push(time);
              db.blockedSlots[d.date] = list.sort();
            } else {
              const filtered = list.filter((t) => t !== time);
              if (filtered.length === 0) delete db.blockedSlots[d.date];
              else db.blockedSlots[d.date] = filtered;
            }
          }
          return {
            abort: false,
            response: { status: 200, body: { ok: true, grid: buildAdminGrid(db) } }
          };
        }, `chore: bulk ${block ? "block" : "unblock"} ${time}`);

        return sendJson(res, result.status, result.body);
      }

      if (action === "cancel_booking") {
        const bookingId = String(body.bookingId || "").trim();
        const alsoBlock = Boolean(body.alsoBlock);
        const result = await mutateDb((db) => {
          const item = db.bookings.find((b) => b.id === bookingId);
          if (!item) {
            return { abort: true, response: { status: 404, body: { ok: false, error: "Reserva no encontrada." } } };
          }
          item.status = "CANCELADA";
          item.cancelledAt = new Date().toISOString();
          if (alsoBlock) {
            const list = Array.isArray(db.blockedSlots[item.date]) ? db.blockedSlots[item.date] : [];
            if (!list.includes(item.time)) list.push(item.time);
            db.blockedSlots[item.date] = list.sort();
          }
          return {
            abort: false,
            response: {
              status: 200,
              body: { ok: true, bookings: db.bookings.slice().reverse(), grid: buildAdminGrid(db) }
            }
          };
        }, `chore: cancel booking ${bookingId}`);

        return sendJson(res, result.status, result.body);
      }

      if (action === "update_settings") {
        const result = await mutateDb((db) => {
          const s = db.settings;
          if (body.startTime && parseTimeToMinutes(body.startTime) !== null) s.startTime = body.startTime;
          if (body.endTime && parseTimeToMinutes(body.endTime) !== null) s.endTime = body.endTime;
          if (body.slotIntervalMinutes) s.slotIntervalMinutes = Number(body.slotIntervalMinutes) === 30 ? 30 : 60;
          if (body.durationMinutes) s.durationMinutes = Math.min(90, Math.max(15, Number(body.durationMinutes) || 30));
          if (Array.isArray(body.activeWeekdays)) {
            s.activeWeekdays = body.activeWeekdays.map(Number).filter((n) => n >= 0 && n <= 6);
          }
          if (body.daysAhead !== undefined) s.daysAhead = Math.min(45, Math.max(7, Number(body.daysAhead) || 21));
          if (body.minLeadMinutes !== undefined) s.minLeadMinutes = Math.max(0, Number(body.minLeadMinutes) || 0);
          if (typeof body.meetingUrl === "string") s.meetingUrl = body.meetingUrl.trim();
          if (typeof body.meetingPlatform === "string" && body.meetingPlatform.trim()) {
            s.meetingPlatform = body.meetingPlatform.trim();
          }
          if (typeof body.whatsappMarbelis === "string" && normalizePhone(body.whatsappMarbelis)) {
            s.whatsappMarbelis = normalizePhone(body.whatsappMarbelis);
          }
          if (typeof body.title === "string" && body.title.trim()) {
            s.title = body.title.trim();
          }
          return {
            abort: false,
            response: { status: 200, body: { ok: true, settings: db.settings, grid: buildAdminGrid(db) } }
          };
        }, "chore: update agenda settings");

        return sendJson(res, result.status, result.body);
      }

      return sendJson(res, 400, { ok: false, error: "Acción no válida." });
    }

    return sendJson(res, 405, { ok: false, error: "Método no permitido." });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message || "Error interno." });
  }
};
