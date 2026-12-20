// Función para Cloudflare Pages: valida el código de acceso y entrega los promedios de la hoja "Datos".
// Ruta pública: /api/mercados

const SPREADSHEET_ID = "1uaVAAOp3TjqqjYgmm6Jn06_-yi2lu6ZQG_U6UpKRi8o";
const RANGO = "Registro!A3:BS102";
const RANGO_CFG = "Registro!AD11:AD17";
// Los códigos están en la misma hoja (pestaña "Codigos")
// Hoja donde están los códigos de acceso (pestaña "Codigos": A código, B cliente, C activo SI/NO, D dispositivo, E último uso)
const CODIGOS_ID = SPREADSHEET_ID;
const MINUTOS_REGISTRO = 10; // cada cuántos minutos se actualiza "Último uso"
const SEGUNDOS_CACHE = 60; // guarda los datos 60 s para no consultar a Google en cada visita

const WHATSAPP = "+57 320 340 7207"; // contacto para renovar o cambiar de dispositivo
const HORAS_PRUEBA = 12; // duración de la prueba gratis sin código

let cacheDatos = null;
let cacheHasta = 0;
let tokenGuardado = null;
let tokenHasta = 0;

export async function onRequestGet(context) {
  try {
    const cred = leerCredenciales(context.env.GOOGLE_SERVICE_ACCOUNT_JSON);
    const token = await obtenerToken(cred);

    // ---- Control de acceso por código (un dispositivo a la vez) ----
    const h = context.request.headers;
    const codigo = String(h.get("x-codigo") || "").trim().toUpperCase();
    const dispositivo = String(h.get("x-dispositivo") || "").trim().slice(0, 64);
    const ahora = Date.now();
    let extra = {}; // datos de la prueba gratis (si aplica)

    if (codigo) {
      if (!dispositivo) return respuesta(401, { error: "Escribe tu código de acceso.", motivo: "falta" });
      const rc = await leerRango(token, CODIGOS_ID, "Codigos!A2:J1000");
      const filasC = rc.values || [];
      let fila = -1;
      for (let i = 0; i < filasC.length; i++) {
        if (String(filasC[i][0] || "").trim().toUpperCase() === codigo) { fila = i; break; }
      }
      if (fila < 0) return respuesta(401, { error: "Ese código no existe.", motivo: "invalido" });
      const activo = String(filasC[fila][2] || "").trim().toUpperCase();
      if (activo !== "SI" && activo !== "SÍ") return respuesta(401, { error: "Ese código está desactivado.", motivo: "inactivo" });
      // Vencimiento (columna F, "Vence"): válido hasta el final de ese día (hora de Colombia). Vacía = sin vencimiento.
      const vence = fechaVence(filasC[fila][5]);
      if (vence !== null && ahora_ms() >= vence) return respuesta(401, { error: "Tu código venció. Para renovarlo, escríbeme por WhatsApp al " + WHATSAPP + ".", motivo: "vencido" });

      const dispActual = String(filasC[fila][3] || "").trim();
      const ultimo = Date.parse(String(filasC[fila][4] || "")) || 0;
      // El código queda fijo en el primer dispositivo. Para cambiarlo, se borra la columna D de esa fila en la hoja.
      if (dispActual && dispActual !== dispositivo) {
        return respuesta(401, { error: "Este código ya está en uso en otro dispositivo. Si quieres activarlo en un dispositivo nuevo, comunícate por WhatsApp al " + WHATSAPP + ".", motivo: "otro_dispositivo" });
      }
      // Solo se registra un dispositivo nuevo cuando la persona escribe el código y toca Entrar (x-tomar = 1)
      if (!dispActual && h.get("x-tomar") !== "1") {
        return respuesta(401, { error: "Escribe tu código para entrar.", motivo: "sesion" });
      }
      if (dispActual !== dispositivo || ahora - ultimo > MINUTOS_REGISTRO * 60 * 1000) {
        const urlW = "https://sheets.googleapis.com/v4/spreadsheets/" + CODIGOS_ID + "/values/" +
          encodeURIComponent("Codigos!D" + (fila + 2) + ":E" + (fila + 2)) + "?valueInputOption=RAW";
        const w = await fetch(urlW, {
          method: "PUT",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ values: [[dispositivo, new Date(ahora).toISOString()]] })
        });
        if (!w.ok) throw new Error("No pude registrar el uso del código (" + w.status + "). La cuenta de servicio debe ser Editor de la hoja de códigos.");
      }
    } else {
      // ---- Prueba gratis sin código: HORAS_PRUEBA horas desde el primer uso (el inicio va firmado, no se puede alterar) ----
      const ptok = String(h.get("x-prueba") || "").trim();
      const nueva = h.get("x-prueba-nueva") === "1";
      const dur = HORAS_PRUEBA * 3600 * 1000;
      if (ptok) {
        const inicio = await verificarPrueba(ptok, cred);
        if (inicio === null) return respuesta(401, { error: "Prueba no válida.", motivo: "prueba_invalida" });
        if (ahora >= inicio + dur) return respuesta(401, { error: "Tu prueba gratis terminó.", motivo: "prueba_vencida" });
        extra = { prueba_hasta: inicio + dur };
      } else if (nueva) {
        extra = { prueba_hasta: ahora + dur, prueba_token: await firmarPrueba(ahora, cred) };
        // Anota la prueba en la pestaña "Pruebas" (si falla, la prueba igual funciona)
        try {
          const cf = context.request.cf || {};
          const pais = String(cf.country || h.get("cf-ipcountry") || "?");
          await registrarPrueba(token, pais, dispositivo, ahora);
        } catch (e) { /* no se bloquea la prueba por un fallo al anotar */ }
      } else {
        return respuesta(401, { error: "Escribe tu código de acceso.", motivo: "falta" });
      }
    }

    // ---- Datos (con copia de 60 s) ----
    if (cacheDatos && ahora < cacheHasta) return respuesta(200, Object.assign({}, cacheDatos, extra));
    const j = await leerRango(token, SPREADSHEET_ID, RANGO);
    const c = await leerRango(token, SPREADSHEET_ID, RANGO_CFG);
    const cfg = (c.values || []).map((r) => numero(r[0]));
    const filas = j.values || [];
    // Registro: B local, C visitante, D..R porcentajes (D=Local 1º forma ... R=gol ambas mitades), AN.. cuotas de la casa
    const COL_CUOTA = [39, 42, 45, 48, 51, 54, 57, 60, 63, 66, 69]; // AN, AQ, AT, AW, AZ, BC, BF, BI, BL, BO, BR
    const partidos = [];
    for (const f of filas) {
      const loc = String(f[1] || "").trim();
      const vis = String(f[2] || "").trim();
      if (!loc || !vis || (loc === "Local" && vis === "Visitante")) continue;
      const p = [];
      for (let k = 3; k <= 17; k++) p.push(numero(f[k]));
      if (p[0] === null && p[1] === null && p[9] === null) continue; // sin datos
      partidos.push({ n: loc + " vs " + vis, p: p, q: COL_CUOTA.map((k) => numero(f[k])) });
    }
    cacheDatos = {
      partidos: partidos,
      cfg: { margen: cfg[0], favorito: cfg[1], m15: cfg[2], dif1: cfg[3], doProb: cfg[4], doDif: cfg[5], r1x2: cfg[6] }
    };
    cacheHasta = ahora + SEGUNDOS_CACHE * 1000;
    return respuesta(200, Object.assign({}, cacheDatos, extra));
  } catch (error) {
    return respuesta(500, { error: error.message || "Ocurrió un error desconocido." });
  }
}

async function leerRango(token, id, rango) {
  const url = "https://sheets.googleapis.com/v4/spreadsheets/" + id +
    "/values/" + encodeURIComponent(rango) + "?valueRenderOption=UNFORMATTED_VALUE";
  const r = await fetch(url, { headers: { Authorization: "Bearer " + token } });
  if (!r.ok) {
    const txt = await r.text();
    throw new Error("Google Sheets respondió " + r.status + ": " + txt.slice(0, 200));
  }
  return r.json();
}

function ahora_ms() { return Date.now(); }

// Agrega una fila a la pestaña "Pruebas": fecha y hora (Colombia), país, dispositivo (corto)
async function registrarPrueba(token, pais, dispositivo, ahoraMs) {
  const col = new Date(ahoraMs - 5 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
  const url = "https://sheets.googleapis.com/v4/spreadsheets/" + CODIGOS_ID + "/values/" +
    encodeURIComponent("Pruebas!A:C") + ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS";
  const r = await fetch(url, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ values: [[col, pais, String(dispositivo || "").slice(0, 8)]] })
  });
  if (!r.ok) throw new Error("append " + r.status);
}

// ---- Prueba gratis: el instante de inicio se firma con HMAC para que no se pueda cambiar desde el navegador ----
async function firmaHmac(cred, texto) {
  const clave = await crypto.subtle.importKey("raw", new TextEncoder().encode("prueba|" + String(cred.private_key)),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const f = await crypto.subtle.sign("HMAC", clave, new TextEncoder().encode(texto));
  return b64url(f);
}
async function firmarPrueba(inicioMs, cred) {
  return inicioMs + "." + (await firmaHmac(cred, "inicio:" + inicioMs));
}
async function verificarPrueba(tok, cred) {
  const m = /^(\d{10,15})\.([A-Za-z0-9_-]+)$/.exec(tok);
  if (!m) return null;
  const esperada = await firmaHmac(cred, "inicio:" + m[1]);
  if (esperada !== m[2]) return null;
  return Number(m[1]);
}

// Convierte la celda "Vence" (26/11/2026, 2026-11-26 o número de fecha de Sheets) en el instante en que vence (fin de ese día, UTC-5)
function fechaVence(x) {
  if (x === undefined || x === null || String(x).trim() === "") return null;
  let d, m, y;
  if (typeof x === "number" || /^\d+(\.\d+)?$/.test(String(x).trim())) {
    const t = Date.UTC(1899, 11, 30) + Math.floor(Number(x)) * 86400000;
    const f = new Date(t); y = f.getUTCFullYear(); m = f.getUTCMonth() + 1; d = f.getUTCDate();
  } else {
    const s = String(x).trim();
    let r = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/);
    if (r) { d = +r[1]; m = +r[2]; y = +r[3]; }
    else if ((r = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) { y = +r[1]; m = +r[2]; d = +r[3]; }
    else return null;
  }
  // medianoche del día siguiente en Colombia (UTC-5) = 05:00 UTC
  return Date.UTC(y, m - 1, d + 1, 5, 0, 0);
}

function numero(x) {
  if (typeof x === "number") return x;
  if (x === undefined || x === null || x === "") return null;
  const n = parseFloat(String(x).replace(",", "."));
  return isNaN(n) ? null : n;
}

function b64url(bytes) {
  let s = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function textoB64url(t) { return b64url(new TextEncoder().encode(t)); }

async function obtenerToken(cred) {
  const ahora = Date.now();
  if (tokenGuardado && ahora < tokenHasta) return tokenGuardado;

  const seg = Math.floor(ahora / 1000);
  const cab = textoB64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const cuerpo = textoB64url(JSON.stringify({
    iss: cred.client_email,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token",
    iat: seg,
    exp: seg + 3600
  }));
  const pem = String(cred.private_key)
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const clave = await crypto.subtle.importKey(
    "pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]
  );
  const firma = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", clave, new TextEncoder().encode(cab + "." + cuerpo));
  const jwt = cab + "." + cuerpo + "." + b64url(firma);

  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=" + encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") + "&assertion=" + jwt
  });
  if (!r.ok) throw new Error("No pude entrar a Google: " + r.status + " " + (await r.text()).slice(0, 200));
  const j = await r.json();
  tokenGuardado = j.access_token;
  tokenHasta = ahora + (j.expires_in - 120) * 1000;
  return tokenGuardado;
}

function leerCredenciales(rawEnv) {
  if (!rawEnv) throw new Error("Falta configurar la variable GOOGLE_SERVICE_ACCOUNT_JSON.");
  let texto = String(rawEnv).replace(/^﻿/, "").trim();
  texto = texto.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  const intentos = [texto];
  if ((texto.startsWith('"') && texto.endsWith('"')) || (texto.startsWith("'") && texto.endsWith("'"))) {
    intentos.push(texto.slice(1, -1));
  }
  intentos.push(texto.replace(/\\"/g, '"'));
  try {
    const dec = atob(texto);
    if (dec.trim().startsWith("{")) intentos.push(dec.trim());
  } catch (e) { /* no era base64 */ }
  for (const intento of intentos) {
    try {
      const obj = JSON.parse(intento);
      if (obj && obj.client_email && obj.private_key) {
        obj.private_key = String(obj.private_key).replace(/\\n/g, "\n");
        return obj;
      }
    } catch (e) { /* sigue con el siguiente */ }
  }
  throw new Error("No pude leer GOOGLE_SERVICE_ACCOUNT_JSON. Debe contener el archivo .json completo, empezando con { y terminando con }.");
}

function respuesta(status, body) {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}
