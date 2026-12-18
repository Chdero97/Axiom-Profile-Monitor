const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");
require("dotenv").config();
const express = require("express");
const nodemailer = require("nodemailer");
const Database = require("better-sqlite3");
const { createClient } = require("@supabase/supabase-js");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const SESSION_COOKIE = "ppms_session";
const SESSION_DURATION_MS = 8 * 60 * 60 * 1000;
const PDF_MAX_BYTES = 15 * 1024 * 1024;
if (process.env.NODE_ENV === "production" && !process.env.DATA_DIR && !process.env.DB_PATH) {
  throw new Error("En producción define DATA_DIR o DB_PATH apuntando a almacenamiento persistente.");
}
const DATA_PATH = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
const DB_PATH = path.resolve(process.env.DB_PATH || path.join(DATA_PATH, "ppms.sqlite"));
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SUPABASE_PDF_BUCKET = process.env.SUPABASE_PDF_BUCKET || "ppms-pdfs";
const scrypt = promisify(crypto.scrypt);
const roles = new Set(["admin", "nivel1", "nivel2", "nivel3", "nivel4"]);
const loginAttempts = new Map();
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("Configura SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY en el entorno del servidor.");
}
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false }
});
const rolePermissions = {
  nivel1: { canAddHorno: true, canAddPerfil: true, canDelete: false, canManagePerfiladoras: false },
  nivel2: { canAddHorno: true, canAddPerfil: true, canDelete: true, canManagePerfiladoras: true },
  nivel3: { canAddHorno: true, canAddPerfil: true, canDelete: true, canManagePerfiladoras: true },
  nivel4: { canAddHorno: true, canAddPerfil: true, canDelete: true, canManagePerfiladoras: true }
};

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
`);

function publicUser(user) {
  return { id: user.id, user: user.username, role: user.role, email: user.email };
}

function normalizeState(state) {
  if (
    !state ||
    typeof state !== "object" ||
    Array.isArray(state) ||
    !Array.isArray(state.hornos) ||
    !Array.isArray(state.eliminados) ||
    !Array.isArray(state.perfiladoras) ||
    state.hornos.length > 10000 ||
    state.eliminados.length > 50000 ||
    state.perfiladoras.length > 10000 ||
    !state.hornos.every((item) =>
      item && typeof item === "object" && !Array.isArray(item) &&
      typeof item.equipo === "string" && Array.isArray(item.perfiles) &&
      item.perfiles.every((profile) => profile && typeof profile === "object" && !Array.isArray(profile))
    ) ||
    !state.eliminados.every((item) => item && typeof item === "object" && !Array.isArray(item)) ||
    !state.perfiladoras.every((item) => item && typeof item === "object" && !Array.isArray(item))
  ) {
    return null;
  }
  const hornoIds = state.hornos.map((item) => item.id || `legacy:${item.equipo}`);
  const machineIds = state.perfiladoras.map((item) => item.id);
  if (new Set(hornoIds).size !== hornoIds.length || new Set(machineIds).size !== machineIds.length) return null;

  return {
    hornos: state.hornos,
    eliminados: state.eliminados,
    perfiladoras: state.perfiladoras
  };
}

function stable(value) {
  return JSON.stringify(value);
}

function statePermissionError(previous, next, user) {
  if (user.role === "admin") return null;

  const permissions = rolePermissions[user.role];
  if (!permissions) return "Rol sin permisos válidos.";

  const oldHornos = new Map(previous.hornos.map((item) => [item.id || `legacy:${item.equipo}`, item]));
  const newHornos = new Map(next.hornos.map((item) => [item.id || `legacy:${item.equipo}`, item]));
  let addedHornos = 0;
  let removedHornos = 0;
  let addedProfiles = 0;
  let removedProfiles = 0;
  const addedProfilesByMachine = new Map();

  for (const [id, horno] of newHornos) {
    const oldHorno = oldHornos.get(id);
    if (!oldHorno) {
      addedHornos += 1;
      continue;
    }

    const { perfiles: oldProfiles = [], ...oldFields } = oldHorno;
    const { perfiles: newProfiles = [], ...newFields } = horno;
    if (stable(oldFields) !== stable(newFields) || !Array.isArray(oldProfiles) || !Array.isArray(newProfiles)) {
      return "No está permitido modificar los datos de un horno existente.";
    }

    const oldSet = new Set(oldProfiles.map(stable));
    const newSet = new Set(newProfiles.map(stable));
    for (const profile of newProfiles) {
      if (oldSet.has(stable(profile))) continue;
      addedProfiles += 1;
      const machineId = profile.perfiladoraId;
      addedProfilesByMachine.set(machineId, (addedProfilesByMachine.get(machineId) || 0) + 1);
    }
    removedProfiles += oldProfiles.filter((profile) => !newSet.has(stable(profile))).length;
    if (oldProfiles.some((profile) => !newSet.has(stable(profile))) &&
        newProfiles.some((profile) => !oldSet.has(stable(profile)))) {
      return "No está permitido editar perfiles existentes.";
    }
    const retainedOld = oldProfiles.filter((profile) => newSet.has(stable(profile)));
    const retainedNew = newProfiles.filter((profile) => oldSet.has(stable(profile)));
    if (stable(retainedOld) !== stable(retainedNew)) {
      return "No está permitido reordenar perfiles existentes.";
    }
  }

  for (const id of oldHornos.keys()) {
    if (!newHornos.has(id)) removedHornos += 1;
  }
  if (addedHornos && !permissions.canAddHorno) return "No tienes permiso para dar de alta hornos.";
  if (removedHornos && !permissions.canDelete) return "No tienes permiso para eliminar hornos.";
  if (addedProfiles && !permissions.canAddPerfil) return "No tienes permiso para agregar perfiles.";
  if (removedProfiles && !permissions.canDelete) return "No tienes permiso para eliminar perfiles.";

  const oldArchive = previous.eliminados;
  const newArchive = next.eliminados;
  if (
    newArchive.length < oldArchive.length ||
    stable(newArchive.slice(0, oldArchive.length)) !== stable(oldArchive) ||
    newArchive.slice(oldArchive.length).some((item) => item.usuario !== user.username)
  ) {
    return "El historial de eliminaciones no es válido.";
  }
  if (newArchive.length - oldArchive.length !== removedHornos + removedProfiles) {
    return "Cada eliminación debe registrar su motivo en el historial.";
  }

  const oldMachines = new Map(previous.perfiladoras.map((item) => [item.id, item]));
  const newMachines = new Map(next.perfiladoras.map((item) => [item.id, item]));
  let changedMachineCount = 0;
  for (const [id, machine] of newMachines) {
    const oldMachine = oldMachines.get(id);
    if (!oldMachine) {
      if (!permissions.canManagePerfiladoras) return "No tienes permiso para administrar perfiladoras.";
      changedMachineCount += 1;
      continue;
    }
    const oldWithoutCycles = { ...oldMachine, ciclosUsados: undefined };
    const newWithoutCycles = { ...machine, ciclosUsados: undefined };
    const increase = Number(machine.ciclosUsados || 0) - Number(oldMachine.ciclosUsados || 0);
    if (stable(oldWithoutCycles) !== stable(newWithoutCycles)) {
      return "No está permitido modificar los datos de una perfiladora.";
    }
    const expectedIncrease = addedProfilesByMachine.get(id) || 0;
    if (increase < 0 || increase !== expectedIncrease) {
      return "El conteo de ciclos de la perfiladora no es válido.";
    }
    if (increase) changedMachineCount += 1;
  }
  for (const id of oldMachines.keys()) {
    if (!newMachines.has(id)) {
      if (!permissions.canManagePerfiladoras) return "No tienes permiso para administrar perfiladoras.";
      changedMachineCount += 1;
    }
  }
  if (addedProfiles && changedMachineCount !== addedProfiles) {
    return "El registro de ciclos de perfiladora no coincide con los perfiles agregados.";
  }
  for (const machineId of addedProfilesByMachine.keys()) {
    if (!newMachines.has(machineId)) return "El perfil debe referenciar una perfiladora registrada.";
  }

  return null;
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(password, salt, 64);
  return `${salt.toString("hex")}:${derived.toString("hex")}`;
}

async function verifyPassword(password, storedHash) {
  const [saltHex, hashHex] = String(storedHash).split(":");
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = await scrypt(password, Buffer.from(saltHex, "hex"), expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

async function initializeAdmin() {
  const adminExists = db.prepare("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1").get();
  if (adminExists) return;

  const username = (process.env.ADMIN_USER || "").trim();
  const password = process.env.ADMIN_PASSWORD || "";
  const email = (process.env.ADMIN_EMAIL || "").trim();
  if (!/^[^\s]{1,100}$/.test(username) || password.length < 12 || password.length > 200) {
    throw new Error("Configura ADMIN_USER y ADMIN_PASSWORD (mínimo 12 caracteres) para crear el administrador inicial.");
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("ADMIN_EMAIL no tiene un formato válido.");
  }

  const passwordHash = await hashPassword(password);
  db.prepare("INSERT INTO users (username, password_hash, role, email) VALUES (?, ?, 'admin', ?)")
    .run(username, passwordHash, email);
  console.log(`Administrador inicial creado: ${username}`);
}

function tokenHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function authenticate(req, res, next) {
  const token = req.cookies?.[SESSION_COOKIE];
  if (!token) return res.status(401).json({ error: "Inicia sesión para continuar." });

  const session = db.prepare(`
    SELECT users.id, users.username, users.role, users.email, sessions.token_hash
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `).get(tokenHash(token), Date.now());
  if (!session) {
    res.clearCookie(SESSION_COOKIE, cookieOptions());
    return res.status(401).json({ error: "La sesión expiró. Inicia sesión nuevamente." });
  }

  req.user = session;
  next();
}

function requireAdmin(req, res, next) {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Solo el administrador puede realizar esta acción." });
  next();
}

function cookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: SESSION_DURATION_MS
  };
}

function sameOrigin(req, res, next) {
  const origin = req.get("origin");
  if (origin) {
    try {
      if (new URL(origin).host !== req.get("host")) {
        return res.status(403).json({ error: "Origen de solicitud no permitido." });
      }
    } catch {
      return res.status(403).json({ error: "Origen de solicitud no permitido." });
    }
  }
  next();
}

app.disable("x-powered-by");
app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()"
  });
  if (req.path.startsWith("/api/") || req.path === "/send-email" || req.path === "/healthz") {
    res.set("Cache-Control", "no-store");
  }
  next();
});
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: false, limit: "2mb" }));
app.use(require("cookie-parser")());

app.get("/healthz", (req, res) => {
  db.prepare("SELECT 1").get();
  res.json({ ok: true });
});

app.post("/api/login", sameOrigin, async (req, res, next) => {
  try {
    const now = Date.now();
    const address = req.ip;
    const attempts = loginAttempts.get(address);
    if (attempts && attempts.resetAt > now && attempts.count >= 10) {
      return res.status(429).json({ error: "Demasiados intentos. Espera 15 minutos antes de volver a intentar." });
    }
    const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!username || !password || username.length > 100 || password.length > 200) {
      return res.status(400).json({ error: "Usuario o contraseña no válidos." });
    }

    const user = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
    const passwordValid = await verifyPassword(password, user?.password_hash || "00000000000000000000000000000000:00");
    if (!user || !passwordValid) {
      const current = loginAttempts.get(address);
      const count = current && current.resetAt > now ? current.count + 1 : 1;
      loginAttempts.set(address, { count, resetAt: now + 15 * 60 * 1000 });
      return res.status(401).json({ error: "Usuario o contraseña incorrectos." });
    }

    loginAttempts.delete(address);
    const token = crypto.randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + SESSION_DURATION_MS;
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
      .run(tokenHash(token), user.id, expiresAt);
    res.cookie(SESSION_COOKIE, token, cookieOptions());
    res.json({ user: publicUser(user) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/logout", sameOrigin, authenticate, (req, res) => {
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(req.user.token_hash);
  res.clearCookie(SESSION_COOKIE, cookieOptions());
  res.json({ ok: true });
});

app.get("/api/session", authenticate, (req, res) => res.json({ user: publicUser(req.user) }));

app.get("/api/state", authenticate, async (req, res, next) => {
  try {
    const { data, error } = await supabase
      .from("app_state")
      .select("state_json, revision")
      .eq("id", 1)
      .single();
    if (error) throw error;
    res.json({ state: data.state_json, revision: data.revision });
  } catch (error) {
    next(error);
  }
});

app.put("/api/state", sameOrigin, authenticate, async (req, res, next) => {
  try {
    const revision = Number(req.body?.revision);
    const nextState = normalizeState(req.body?.state);
    if (!nextState) return res.status(400).json({ error: "Los datos enviados no tienen un formato válido." });
    if (!Number.isSafeInteger(revision) || revision < 1) {
      return res.status(400).json({ error: "Falta la versión de los datos que se están guardando." });
    }

    const { data: saved, error: readError } = await supabase
      .from("app_state")
      .select("state_json, revision")
      .eq("id", 1)
      .single();
    if (readError) throw readError;
    if (saved.revision !== revision) {
      return res.status(409).json({ error: "Otro usuario actualizó los datos. Se recargará la app para evitar sobrescribir cambios." });
    }
    const previous = normalizeState(saved.state_json);
    if (!previous) throw new Error("El estado guardado en Supabase tiene un formato no válido.");
    const permissionError = statePermissionError(previous, nextState, req.user);
    if (permissionError) return res.status(403).json({ error: permissionError });

    const { data, error } = await supabase
      .from("app_state")
      .update({ state_json: nextState, revision: revision + 1 })
      .eq("id", 1)
      .eq("revision", revision)
      .select("revision")
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      return res.status(409).json({ error: "Otro usuario actualizó los datos. Se recargará la app para evitar sobrescribir cambios." });
    }
    res.json({ ok: true, revision: data.revision });
  } catch (error) {
    next(error);
  }
});

app.get("/api/users", authenticate, requireAdmin, (req, res) => {
  const users = db.prepare("SELECT id, username, role, email FROM users ORDER BY username COLLATE NOCASE").all();
  res.json(users.map(publicUser));
});

app.post("/api/users", sameOrigin, authenticate, requireAdmin, async (req, res, next) => {
  try {
    const { username, password, email, role } = req.body || {};
    if (typeof username !== "string" || !/^[^\s]{1,100}$/.test(username.trim())) {
      return res.status(400).json({ error: "El usuario no puede estar vacío ni contener espacios." });
    }
    if (typeof password !== "string" || password.length < 12 || password.length > 200) {
      return res.status(400).json({ error: "La contraseña debe tener entre 12 y 200 caracteres." });
    }
    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return res.status(400).json({ error: "El correo no tiene un formato válido." });
    }
    if (typeof role !== "string" || !roles.has(role)) return res.status(400).json({ error: "El rol no es válido." });
    const passwordHash = await hashPassword(password);
    const result = db.prepare("INSERT INTO users (username, password_hash, role, email) VALUES (?, ?, ?, ?)")
      .run(username.trim(), passwordHash, role, email.trim());
    const user = db.prepare("SELECT id, username, role, email FROM users WHERE id = ?").get(result.lastInsertRowid);
    res.status(201).json(publicUser(user));
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") return res.status(409).json({ error: "Ese usuario ya existe." });
    next(error);
  }
});

app.put("/api/users/:id", sameOrigin, authenticate, requireAdmin, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    if (!user) return res.status(404).json({ error: "No se encontró el usuario." });
    const { password, email, role } = req.body || {};
    if (typeof role !== "string" || !roles.has(role)) return res.status(400).json({ error: "El rol no es válido." });
    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return res.status(400).json({ error: "El correo no tiene un formato válido." });
    }
    if (password !== "" && (typeof password !== "string" || password.length < 12 || password.length > 200)) {
      return res.status(400).json({ error: "La contraseña nueva debe tener al menos 12 caracteres." });
    }
    if (user.role === "admin" && role !== "admin" &&
        db.prepare("SELECT count(*) AS count FROM users WHERE role = 'admin'").get().count <= 1) {
      return res.status(409).json({ error: "No puedes quitar el último administrador." });
    }
    const passwordHash = password ? await hashPassword(password) : user.password_hash;
    db.prepare("UPDATE users SET password_hash = ?, role = ?, email = ? WHERE id = ?")
      .run(passwordHash, role, email.trim(), id);
    if (password) db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
    const updated = db.prepare("SELECT id, username, role, email FROM users WHERE id = ?").get(id);
    res.json(publicUser(updated));
  } catch (error) {
    next(error);
  }
});

app.delete("/api/users/:id", sameOrigin, authenticate, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: "No puedes eliminar tu propio usuario." });
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
  if (!user) return res.status(404).json({ error: "No se encontró el usuario." });
  if (user.role === "admin" &&
      db.prepare("SELECT count(*) AS count FROM users WHERE role = 'admin'").get().count <= 1) {
    return res.status(409).json({ error: "No puedes eliminar el último administrador." });
  }
  db.prepare("DELETE FROM users WHERE id = ?").run(id);
  res.json({ ok: true });
});

app.post(
  "/api/pdfs",
  sameOrigin,
  authenticate,
  express.raw({ type: "application/pdf", limit: PDF_MAX_BYTES }),
  async (req, res, next) => {
    try {
      const content = req.body;
      if (!Buffer.isBuffer(content) || content.length < 5 || content.subarray(0, 5).toString() !== "%PDF-") {
        return res.status(400).json({ error: "El archivo no es un PDF válido." });
      }
      let suppliedFilename = req.get("X-PDF-Filename") || "perfil.pdf";
      try {
        suppliedFilename = decodeURIComponent(suppliedFilename);
      } catch {
        return res.status(400).json({ error: "El nombre del archivo PDF no es válido." });
      }
      const filename = String(suppliedFilename).replace(/[^\w.\- ()]/g, "_").slice(0, 150) || "perfil.pdf";
      const id = crypto.randomUUID();
      const { error: uploadError } = await supabase.storage
        .from(SUPABASE_PDF_BUCKET)
        .upload(id, content, { contentType: "application/pdf", upsert: false });
      if (uploadError) throw uploadError;

      const { error: insertError } = await supabase
        .from("pdfs")
        .insert({ id, filename, storage_path: id });
      if (insertError) {
        const { error: cleanupError } = await supabase.storage.from(SUPABASE_PDF_BUCKET).remove([id]);
        if (cleanupError) console.error("No se pudo retirar el PDF tras fallar su registro:", cleanupError);
        throw insertError;
      }
      res.status(201).json({ id, filename });
    } catch (error) {
      next(error);
    }
  }
);

app.get("/api/pdfs/:id", authenticate, async (req, res, next) => {
  try {
    const { data: pdf, error: lookupError } = await supabase
      .from("pdfs")
      .select("filename, storage_path")
      .eq("id", req.params.id)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (!pdf) return res.status(404).json({ error: "No se encontró el PDF." });

    const { data: file, error: downloadError } = await supabase.storage
      .from(SUPABASE_PDF_BUCKET)
      .download(pdf.storage_path);
    if (downloadError) throw downloadError;
    const filename = pdf.filename.replace(/["\\]/g, "_");
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${filename}"`,
      "Cache-Control": "private, no-store"
    });
    res.send(Buffer.from(await file.arrayBuffer()));
  } catch (error) {
    next(error);
  }
});

app.post("/send-email", sameOrigin, authenticate, async (req, res) => {
  const { to, subject, text } = req.body || {};
  if (
    typeof to !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) ||
    typeof subject !== "string" || !subject.trim() || subject.length > 200 || /[\r\n]/.test(subject) ||
    typeof text !== "string" || !text.trim() || text.length > 10000
  ) {
    return res.status(400).send("Faltan campos: to, subject o text");
  }

  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.FROM_EMAIL || user;

  if (!host || !port || !user || !pass) {
    return res.status(500).send("Faltan variables de configuración SMTP en el servidor.");
  }

  try {
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass }
    });
    const info = await transporter.sendMail({ from, to, subject, text });
    console.log("Correo enviado:", info.messageId);
    res.json({ ok: true, messageId: info.messageId });
  } catch (error) {
    console.error("Error enviando correo:", error);
    res.status(500).send(error.message || "Error al enviar correo");
  }
});

app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.use("/css", express.static(path.join(__dirname, "css")));
app.use("/js", express.static(path.join(__dirname, "js")));
app.use("/img", express.static(path.join(__dirname, "img")));
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.type === "entity.too.large") return res.status(413).json({ error: "El archivo o la solicitud excede el tamaño permitido." });
  console.error("Error en el servidor:", error);
  res.status(500).json({ error: "Ocurrió un error interno en el servidor." });
});

async function verifySupabaseSetup() {
  const { error: stateError } = await supabase.from("app_state").select("id").eq("id", 1).single();
  if (stateError) {
    throw new Error(`No se pudo leer app_state en Supabase. Ejecuta sql/setup_supabase.sql y verifica las credenciales: ${stateError.message}`);
  }
  const { data: buckets, error: bucketError } = await supabase.storage.listBuckets();
  if (bucketError) throw new Error(`No se pudieron consultar los buckets de Supabase: ${bucketError.message}`);
  if (!buckets.some((bucket) => bucket.name === SUPABASE_PDF_BUCKET && !bucket.public)) {
    throw new Error(`No existe el bucket privado "${SUPABASE_PDF_BUCKET}". Ejecuta sql/setup_supabase.sql.`);
  }
}

verifySupabaseSetup()
  .then(initializeAdmin)
  .then(() => {
    app.listen(PORT, HOST, () => console.log(`PPMS escuchando en ${HOST}:${PORT}`));
  })
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
