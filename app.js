// Twin SMP – Bewerbungsseite (statisch, für GitHub Pages)
// Backend: Supabase (siehe supabase/schema.sql) oder Demo-Modus im Browser, wenn config.js leer ist.

const CFG = window.TWIN_CONFIG || {};
// Kodierter Webhook (siehe config.js): rückwärts + Base64
if (!CFG.discordWebhook && CFG.discordWebhookEnc) {
  try { CFG.discordWebhook = atob(CFG.discordWebhookEnc).split("").reverse().join(""); } catch { /* ungültig */ }
}
const DISCORD = Boolean(CFG.discordWebhook);
const LIVE = !DISCORD && Boolean(CFG.supabaseUrl && CFG.supabaseAnonKey);
const POLL_MS = 4000;
/** Skins taeglich neu laden: Tages-Stempel an allen mc-heads.net-Bildern (sonst zeigen Browser/CDN alte Skins). */
const SKIN_DAY = (() => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`; })();
document.querySelectorAll('img[src*="mc-heads.net/"]').forEach((img) => { if (!img.src.includes("?")) img.src = `${img.src}?d=${SKIN_DAY}`; });

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/** Sicherer Element-Baukasten: Texte landen immer als textContent (kein HTML aus Nutzereingaben). */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

const LABELS = {
  bewerbung_als: "Bewerbung als",
  team_grund: "Warum ins Team",
  video_link: "Bewerbungsvideo",
  alter: "Alter",
  spielzeit: "Spielzeit pro Woche",
  discord_aktiv: "Discord-Aktivität",
  spielstil: "Spielstil",
  edition: "Edition",
  version: "Version",
  verrat: "Umgang mit Verrat",
  pvp: "Einstellung zu PvP",
};
const STATUS = { neu: "Neu", in_pruefung: "In Prüfung", angenommen: "Angenommen", abgelehnt: "Abgelehnt" };
const fmtTime = (iso) => new Intl.DateTimeFormat("de-DE", { dateStyle: "short", timeStyle: "short" }).format(new Date(iso));

function toast(text) {
  const t = $("#toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 3200);
}

// ======================================================================= Backends

async function liveApi() {
  const { createClient } = await import("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm");
  const sb = createClient(CFG.supabaseUrl, CFG.supabaseAnonKey);
  const fail = (e) => { throw new Error(e?.message || String(e)); };
  return {
    async submit(d) {
      const { data, error } = await sb.rpc("submit_application", {
        p_mc_name: d.mc_name, p_discord: d.discord, p_email: d.email, p_answers: d.answers, p_first_message: d.first_message,
      });
      if (error) fail(error);
      const r = Array.isArray(data) ? data[0] : data;
      return { id: r.app_id, token: r.app_token };
    },
    async getChat(id, token) {
      const { data, error } = await sb.rpc("get_chat", { p_id: id, p_token: token });
      if (error) fail(error);
      return data;
    },
    async send(id, token, body) {
      const { error } = await sb.rpc("send_message", { p_id: id, p_token: token, p_body: body });
      if (error) fail(error);
    },
    async adminLogin(password) {
      if (!CFG.adminEmail) fail({ message: "adminEmail fehlt in config.js." });
      const { error } = await sb.auth.signInWithPassword({ email: CFG.adminEmail, password });
      if (error) fail({ message: "Falsches Passwort." });
      const { data } = await sb.from("admins").select("user_id").limit(1);
      if (!data || !data.length) {
        await sb.auth.signOut();
        fail({ message: "Dieses Konto ist nicht als Admin eingetragen." });
      }
    },
    async adminSession() {
      const { data } = await sb.auth.getSession();
      return Boolean(data.session);
    },
    async adminLogout() { await sb.auth.signOut(); },
    async listApps() {
      const { data, error } = await sb.from("applications")
        .select("id,created_at,mc_name,discord,email,answers,status,last_message_at,last_sender,admin_seen_at")
        .order("last_message_at", { ascending: false });
      if (error) fail(error);
      return data;
    },
    async adminMessages(id) {
      const { data, error } = await sb.from("messages").select("id,sender,body,created_at").eq("application_id", id).order("id");
      if (error) fail(error);
      return data;
    },
    async adminSend(id, body) {
      const { error } = await sb.from("messages").insert({ application_id: id, sender: "admin", body });
      if (error) fail(error);
    },
    async setStatus(id, status) {
      const { error } = await sb.from("applications").update({ status }).eq("id", id);
      if (error) fail(error);
    },
    async markSeen(id) {
      await sb.from("applications").update({ admin_seen_at: new Date().toISOString() }).eq("id", id);
    },
    async deleteApp(id) {
      const { error } = await sb.from("applications").delete().eq("id", id);
      if (error) fail(error);
    },
  };
}

/** Discord-Backend: schickt die Bewerbung als Embed an einen Webhook. Kein Chat, kein Admin-Bereich. */
function discordApi() {
  const COOLDOWN_KEY = "twin-last-application";
  const COOLDOWN_MS = 10 * 60 * 1000;
  const cut = (v, n = 1024) => { const s = String(v ?? "").trim() || "–"; return s.length > n ? s.slice(0, n - 1) + "…" : s; };
  return {
    async submit(d) {
      let last = 0;
      try { last = Number(localStorage.getItem(COOLDOWN_KEY)) || 0; } catch { /* egal */ }
      if (Date.now() - last < COOLDOWN_MS) throw new Error("Du hast dich gerade schon beworben. Bitte warte ein paar Minuten.");
      const a = d.answers;
      const fields = [
        [LABELS.bewerbung_als, a.bewerbung_als, false],
        ["Minecraft", d.mc_name, true],
        ["Discord", d.discord, true],
        ["E-Mail", d.email, true],
        ...(d.youtube ? [["YouTube", d.youtube, true]] : []),
        ...(d.twitch ? [["Twitch", d.twitch, true]] : []),
        [LABELS.alter, a.alter, true],
        [LABELS.spielzeit, a.spielzeit, true],
        [LABELS.discord_aktiv, a.discord_aktiv, true],
        [LABELS.spielstil, (a.spielstil || []).join(", "), true],
        ["Edition / Version", [a.edition, a.version].filter(Boolean).join(" "), true],
        ["\u200b", "\u200b", true],
        [LABELS.verrat, a.verrat, false],
        [LABELS.pvp, a.pvp, false],
      ];
      if (a.team_grund) fields.push([LABELS.team_grund, a.team_grund, false]);
      if (a.video_link) fields.push([LABELS.video_link, a.video_link, false]);
      else if (d.video_file) fields.push([LABELS.video_link, "📎 als Datei angehängt", false]);
      if (d.first_message) fields.push(["Nachricht", d.first_message, false]);
      const body = {
        username: "Twin SMP Bewerbungen",
        avatar_url: new URL("assets/favicon.png", location.href).href,
        allowed_mentions: { parse: [] }, // keine @everyone/@here-Pings aus Eingaben
        embeds: [{
          title: cut(`Neue Bewerbung (${a.bewerbung_als}): ${d.mc_name}`, 256),
          color: 0xf3c851,
          thumbnail: { url: `https://mc-heads.net/avatar/${encodeURIComponent(d.mc_name)}/64?d=${SKIN_DAY}` },
          fields: fields.map(([name, value, inline]) => ({ name, value: cut(value), inline })),
          footer: { text: "Twin SMP · Bewerbungsseite" },
          timestamp: new Date().toISOString(),
        }],
      };
      let res;
      if (d.video_file) {
        const fd = new FormData();
        fd.append("payload_json", JSON.stringify(body));
        fd.append("files[0]", d.video_file, d.video_file.name.replace(/[^\w.\-]+/g, "_") || "video.mp4");
        res = await fetch(CFG.discordWebhook + "?wait=true", { method: "POST", body: fd });
        if (res.status === 413) throw new Error("Das Video ist zu groß. Bitte lade es z. B. auf YouTube (nicht gelistet) hoch und schick den Link.");
      } else {
        res = await fetch(CFG.discordWebhook + "?wait=true", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
      }
      if (!res.ok) throw new Error("Senden fehlgeschlagen. Bitte versuch es später noch einmal.");
      try { localStorage.setItem(COOLDOWN_KEY, String(Date.now())); } catch { /* egal */ }
      return null;
    },
  };
}

/** Demo-Backend: alles in localStorage dieses Browsers. Admin-Passwort "demo". */
function demoApi() {
  const KEY = "twin-demo-db";
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || { apps: [], msgs: [], seq: 1 }; } catch { return { apps: [], msgs: [], seq: 1 }; } };
  const save = (db) => { try { localStorage.setItem(KEY, JSON.stringify(db)); } catch { /* privates Fenster */ } };
  const now = () => new Date().toISOString();
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
  const touch = (db, id, sender, at) => { const a = db.apps.find((x) => x.id === id); if (a) { a.last_message_at = at; a.last_sender = sender; } };
  const find = (db, id, token) => { const a = db.apps.find((x) => x.id === id && x.token === token); if (!a) throw new Error("Bewerbung nicht gefunden."); return a; };
  return {
    async submit(d) {
      if (!/^[A-Za-z0-9_]{3,16}$/.test(d.mc_name)) throw new Error("Ungültiger Minecraft-Name.");
      if (!d.discord && !d.email) throw new Error("Bitte gib deinen Discord-Namen oder deine E-Mail an.");
      const db = load();
      const a = { id: uuid(), token: uuid(), created_at: now(), mc_name: d.mc_name, discord: d.discord || null, email: d.email || null,
        answers: d.answers, status: "neu", last_message_at: now(), last_sender: null, admin_seen_at: null };
      db.apps.push(a);
      if (d.first_message) { const at = now(); db.msgs.push({ id: db.seq++, application_id: a.id, sender: "bewerber", body: d.first_message, created_at: at }); touch(db, a.id, "bewerber", at); }
      save(db);
      return { id: a.id, token: a.token };
    },
    async getChat(id, token) {
      const db = load(); const a = find(db, id, token);
      return { status: a.status, mc_name: a.mc_name, created_at: a.created_at, answers: a.answers,
        messages: db.msgs.filter((m) => m.application_id === id).sort((x, y) => x.id - y.id) };
    },
    async send(id, token, body) {
      const db = load(); find(db, id, token); const at = now();
      db.msgs.push({ id: db.seq++, application_id: id, sender: "bewerber", body, created_at: at }); touch(db, id, "bewerber", at); save(db);
    },
    async adminLogin(pw) { if (pw !== "demo") throw new Error("Falsches Passwort."); sessionStorage.setItem("twin-demo-admin", "1"); },
    async adminSession() { return sessionStorage.getItem("twin-demo-admin") === "1"; },
    async adminLogout() { sessionStorage.removeItem("twin-demo-admin"); },
    async listApps() { return load().apps.slice().sort((a, b) => b.last_message_at.localeCompare(a.last_message_at)); },
    async adminMessages(id) { return load().msgs.filter((m) => m.application_id === id).sort((x, y) => x.id - y.id); },
    async adminSend(id, body) { const db = load(); const at = now(); db.msgs.push({ id: db.seq++, application_id: id, sender: "admin", body, created_at: at }); touch(db, id, "admin", at); save(db); },
    async setStatus(id, status) { const db = load(); const a = db.apps.find((x) => x.id === id); if (a) a.status = status; save(db); },
    async markSeen(id) { const db = load(); const a = db.apps.find((x) => x.id === id); if (a) a.admin_seen_at = now(); save(db); },
    async deleteApp(id) { const db = load(); db.apps = db.apps.filter((a) => a.id !== id); db.msgs = db.msgs.filter((m) => m.application_id !== id); save(db); },
  };
}

// ======================================================================= Gemerkte Bewerbung

const CRED_KEY = "twin-application";
function getCreds() { try { return JSON.parse(localStorage.getItem(CRED_KEY)); } catch { return null; } }
function setCreds(c) { try { localStorage.setItem(CRED_KEY, JSON.stringify(c)); } catch { /* egal */ } }
function secretLink(c) { return `${location.origin}${location.pathname}#chat/${c.id}.${c.token}`; }

// ======================================================================= Chat-Darstellung

function renderMessages(box, messages, mineSender, labels) {
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const sig = messages.map((m) => m.id).join(",");
  if (box.dataset.sig === sig) return;
  const first = !box.dataset.sig;
  box.dataset.sig = sig;
  box.replaceChildren();
  if (!messages.length) {
    box.append(h("p", { class: "msg-empty" }, labels.empty));
    return;
  }
  for (const m of messages) {
    const mine = m.sender === mineSender;
    box.append(h("div", { class: `msg ${mine ? "mine" : "theirs"}` },
      h("span", { class: "meta" }, h("b", {}, mine ? labels.me : labels.them), " · ", fmtTime(m.created_at)),
      h("div", { class: "bubble" }, m.body)));
  }
  if (first || atBottom) box.scrollTop = box.scrollHeight;
}

function renderAnswers(dl, answers, cls) {
  dl.replaceChildren();
  for (const [k, label] of Object.entries(LABELS)) {
    const v = answers?.[k];
    if (v == null || v === "" || (Array.isArray(v) && !v.length)) continue;
    const pair = [h("dt", {}, label), h("dd", {}, Array.isArray(v) ? v.join(", ") : String(v))];
    dl.append(cls ? h("div", { class: cls }, ...pair) : pair[0], ...(cls ? [] : [pair[1]]));
  }
}

function autoGrow(t) { t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, 160) + "px"; }
function enterToSend(textarea, form) {
  textarea.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  textarea.addEventListener("input", () => autoGrow(textarea));
}

// ======================================================================= App

let api;
let pollTimer = null;

const LOCAL = ["localhost", "127.0.0.1", ""].includes(location.hostname);
/** Oeffentlich ohne Supabase: nichts annehmen, was verloren ginge. */
const CLOSED = !LIVE && !DISCORD && !LOCAL;

async function main() {
  for (const a of $$(".discord-invite")) {
    if (CFG.discordInvite) a.href = CFG.discordInvite;
    else a.hidden = true;
  }
  document.body.dataset.mode = DISCORD ? "discord" : LIVE ? "chat" : "demo";
  $("#demo-banner").hidden = LIVE || DISCORD;
  if (CLOSED) {
    $("#demo-banner").textContent = "Die Bewerbung wird gerade eingerichtet – schau bald wieder vorbei!";
    $("#apply-form").replaceChildren(h("p", {}, "Bewerbungen sind in Kürze möglich. Die Seite wird gerade eingerichtet."));
    $(".stepper").hidden = true;
    $("#login-form").replaceChildren(h("p", { class: "muted" }, "Noch nicht eingerichtet."));
  }
  try {
    api = DISCORD ? discordApi() : LIVE ? await liveApi() : demoApi();
  } catch (e) {
    console.error(e);
    api = demoApi();
    $("#demo-banner").hidden = false;
    $("#demo-banner").textContent = "Verbindung zu Supabase fehlgeschlagen – Demo-Modus aktiv.";
  }
  if (!CLOSED) {
    setupForm();
    if (!DISCORD) setupAdmin();
  }
  setupChat();
  setupProfiles();
  loadStats();
  window.addEventListener("hashchange", route);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) route(); });
  route();
}

function showView(name) {
  for (const v of $$(".view")) v.hidden = v.dataset.view !== name;
  for (const a of $$("[data-nav]")) a.classList.toggle("active", a.dataset.nav === name);
  const has = !DISCORD && Boolean(getCreds());
  $("#nav-chat").hidden = !has;
  $("#hero-chat").hidden = !has;
}

/** Traegt die Anschrift aus config.js (impressum: {name, street, city, email}) ein; leer = Platzhalter bleibt stehen. */
function fillImpressum() {
  const imp = (window.TWIN_CONFIG && window.TWIN_CONFIG.impressum) || {};
  for (const el of $$("[data-imp]")) {
    const v = String(imp[el.dataset.imp] || "").trim();
    if (v) el.textContent = v;
  }
}

function route() {
  clearInterval(pollTimer);
  const hash = location.hash.replace(/^#/, "") || "start";
  if (hash.startsWith("spieler/")) {
    const who = decodeURIComponent(hash.slice(8));
    showView("spieler");
    if (/^[A-Za-z0-9_]{3,16}$/.test(who)) openProfile(who);
    return;
  }
  if (hash.startsWith("chat/")) {
    const [id, token] = hash.slice(5).split(".");
    if (id && token) setCreds({ id, token });
    history.replaceState(null, "", "#chat");
    return route();
  }
  let view = ["start", "team", "creator", "spieler", "bestenliste", "galerie", "bewerben", "chat", "admin", "danke", "impressum"].includes(hash) ? hash : "start";
  if (DISCORD && (view === "chat" || view === "admin")) view = "start";
  showView(view);
  if (view === "impressum") fillImpressum();
  if (view === "bestenliste") loadLeaderboard();
  if (view === "galerie") loadGallery();
  if (view === "chat") openChat();
  if (view === "admin") openAdmin();
  window.scrollTo({ top: 0 });
}

// ----------------------------------------------------------------------- Creator

/** Macht aus "@kanal", "kanal" oder einem Link einen sauberen Kanal-Link; "" wenn leer oder ungueltig. */
function socialUrl(platform, raw) {
  const s = String(raw || "").trim().replace(/^https?:\/\//i, "").replace(/^(www\.|m\.)/i, "");
  if (!s) return "";
  let m;
  if (platform === "twitch") {
    if ((m = s.match(/^twitch\.tv\/([A-Za-z0-9_]{2,25})(?:[/?#].*)?$/i))) return `https://twitch.tv/${m[1]}`;
    if (/^@?[A-Za-z0-9_]{2,25}$/.test(s)) return `https://twitch.tv/${s.replace(/^@/, "")}`;
    return "";
  }
  if ((m = s.match(/^youtube\.com\/(@[\w.\-]{2,40}|channel\/UC[\w-]{22}|c\/[\w.\-]+|user\/[\w.\-]+)(?:[/?#].*)?$/i))) return `https://youtube.com/${m[1]}`;
  if (/^@?[\w.\-]{2,40}$/.test(s)) return `https://youtube.com/@${s.replace(/^@/, "")}`;
  return "";
}

const CREATOR_LINK = /^https:\/\/(www\.|m\.)?(youtube\.com|youtu\.be|twitch\.tv)\/\S+$/i;

// ----------------------------------------------------------------------- Daten vom Server-Plugin

/** Wie replaceChildren, laesst aber null/false weg. */
const fill = (el, ...kids) => el.replaceChildren(...kids.flat().filter((c) => c != null && c !== false));
let siteData = null;
async function getSiteData() {
  if (siteData) return siteData;
  try {
    const res = await fetch(`leaderboard.json?t=${Date.now()}`, { cache: "no-store" });
    if (res.ok) siteData = await res.json();
  } catch { /* offline */ }
  siteData = siteData || {};
  // Galerie-Bilder pro Spieler (fuer das Fotograf-Abzeichen)
  try {
    const res = await fetch(`galerie.json?t=${Date.now()}`, { cache: "no-store" });
    if (res.ok) galleryCache = (await res.json()).images || [];
  } catch { /* offline */ }
  siteData.galleryCount = {};
  for (const x of galleryCache || []) if (x.mc) siteData.galleryCount[x.mc.toLowerCase()] = (siteData.galleryCount[x.mc.toLowerCase()] || 0) + 1;
  return siteData;
}
let creatorList = [];
const head = (p, size) => `https://mc-heads.net/avatar/${encodeURIComponent(/^[0-9a-f]{32}$/i.test(p?.uuid || "") ? p.uuid : p?.name || "MHF_Steve")}/${size}?d=${SKIN_DAY}`;
const hours = (s) => Math.round(s / 3600);
const prettyBlock = (id) => String(id || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

/** Startseite: wer gerade live ist (live.json legt das Plugin bei jeder Aenderung ab). */
async function loadLive() {
  const box = $("#live-banner");
  let list = [];
  try {
    const res = await fetch(`live.json?t=${Date.now()}`, { cache: "no-store" });
    if (res.ok) list = (await res.json()).live || [];
  } catch { /* offline */ }
  list = list.filter((l) => /^https:\/\/(www\.)?(twitch\.tv|youtube\.com)\//i.test(l.url || ""));
  box.replaceChildren(...list.map((l) => h("a", { class: "live-pill", href: l.url, target: "_blank", rel: "noopener noreferrer" },
    h("b", {}, "LIVE"),
    l.mc ? h("img", { src: head({ name: l.mc }, 24), alt: "" }) : null,
    h("span", {}, `${l.name || l.mc} auf ${/twitch/i.test(l.platform) ? "Twitch" : "YouTube"}${l.title ? ": " + l.title : ""}`))));
  box.hidden = !list.length;
}

/** Startseite: Season-Countdown, Spieler der Woche, Masken-Statistik, Server in Zahlen. */
/** videos.json: neue YouTube-Videos der Creator mit "TwinSMP" in Titel oder Beschreibung (schreibt das Server-Plugin). */
async function loadVideos() {
  const grid = $("#videos");
  if (!grid) return;
  let list = [];
  try {
    const res = await fetch(`videos.json?t=${Date.now()}`, { cache: "no-store" });
    if (res.ok) list = (await res.json()).videos || [];
  } catch { /* offline oder Datei fehlt */ }
  list = (Array.isArray(list) ? list : []).filter((v) => v && /^[\w-]{11}$/.test(v.id || "")).slice(0, 8);
  if (!list.length) {
    grid.replaceChildren(h("p", { class: "card video-empty" },
      "Noch keine Videos. Creator: Schreibt „TwinSMP“ in Titel oder Beschreibung eures YouTube-Videos – dann erscheint es hier und im Discord."));
    return;
  }
  const date = new Intl.DateTimeFormat("de-DE", { dateStyle: "medium" });
  grid.replaceChildren(...list.map((v) => {
    const url = v.short ? `https://www.youtube.com/shorts/${v.id}` : `https://www.youtube.com/watch?v=${v.id}`;
    return h("a", { class: "card video-card", href: url, target: "_blank", rel: "noopener noreferrer" },
      h("div", { class: "video-thumb" },
        h("img", { src: `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`, alt: "", loading: "lazy", width: 320, height: 180 }),
        v.short ? h("span", { class: "video-tag" }, "Short") : null),
      h("div", { class: "video-info" },
        h("h3", {}, String(v.title || "")),
        h("p", {}, `${v.channel || v.mc || ""}${v.published ? ` · ${date.format(new Date(v.published))}` : ""}`)));
  }));
}

async function loadFun() {
  const d = await getSiteData();
  // Countdown
  const cd = $("#season-countdown");
  const fixed = window.TWIN_CONFIG?.nextSeason;
  const s = d.season?.start > Date.now() ? d.season : fixed?.start > Date.now() ? fixed : d.season || {};
  clearInterval(loadFun.timer);
  if (s.start && s.start > Date.now()) {
    const units = h("div", { class: "cd-units" });
    const tick = () => {
      let r = Math.max(0, Math.floor((s.start - Date.now()) / 1000));
      const parts = [[Math.floor(r / 86400), "Tage"], [Math.floor((r % 86400) / 3600), "Std."], [Math.floor((r % 3600) / 60), "Min."], [r % 60, "Sek."]];
      units.replaceChildren(...parts.map(([v, l]) => h("div", {}, h("strong", {}, String(v).padStart(2, "0")), h("span", {}, l))));
    };
    tick();
    loadFun.timer = setInterval(tick, 1000);
    fill(cd, h("h3", {}, `⏳ ${s.name || "Nächste Season"}`), units,
      h("p", {}, `Start: ${new Intl.DateTimeFormat("de-DE", { dateStyle: "full", timeStyle: "short" }).format(new Date(s.start))} Uhr`));
    cd.hidden = false;
  } else if (s["next-text"]) {
    cd.replaceChildren(h("h3", {}, "⏳ Season 2"), h("p", {}, s["next-text"]));
    cd.hidden = false;
  }
  // Spieler der Woche
  const w = d.weekly || {};
  const wc = $("#week-card");
  const winner = w.last || w.current;
  if (winner) {
    fill(wc, 
      h("h2", {}, "👑 Spieler der Woche"),
      h("div", { class: "week-row", "data-player": winner.name },
        h("img", { src: head(winner, 64), alt: "" }),
        h("div", {}, h("strong", {}, winner.name),
          h("span", { class: "muted" }, `${hours(winner.value)} Std. gespielt${winner.kills ? `, ${winner.kills} Kills` : ""}${w.last ? " (letzte Woche)" : " (diese Woche bisher)"}`))),
      w.last && w.current ? h("p", {}, `Diese Woche führt gerade ${w.current.name} mit ${hours(w.current.value)} Std.`) : null);
    wc.hidden = false;
  }
  // Masken
  const m = d.masks;
  const mc = $("#mask-card");
  if (m && (m.captured || m["masked-kills"])) {
    const cell = (v, l) => h("div", {}, h("strong", {}, v), h("span", {}, l));
    fill(mc, h("h2", {}, "🎭 Masken"),
      h("div", { class: "mask-stats" },
        cell(fmtNum(m.captured || 0), "Masken erbeutet"),
        cell(`${fmtNum(Math.round(m["worn-hours"] || 0))} Std.`, "mit fremdem Gesicht unterwegs"),
        cell(fmtNum(m["masked-kills"] || 0), "Kills unter Maske"),
        cell(fmtNum(m.reveals || 0), "Maskierte entlarvt")),
      m["top-face"] ? h("p", {}, `Das beliebteste Gesicht: ${m["top-face"]} (${m["top-face-count"]}× als Maske erbeutet)`) : null);
    mc.hidden = false;
  }
  $("#fun").hidden = wc.hidden && mc.hidden;
  // Server in Zahlen
  const t = d.totals;
  const tg = $("#totals");
  if (t) {
    const km = Math.round((t.walk || 0) / 1000);
    const trips = [[9000, "einmal um die halbe Erde"], [3000, "von Berlin nach Moskau und zurück"], [1600, "von Berlin nach Moskau"], [600, "von Berlin nach München"], [100, "von Berlin nach Potsdam und zurück"]];
    const trip = trips.find(([d]) => km >= d);
    const cell = (v, l, extra) => h("div", {}, h("strong", {}, v), h("span", {}, l), extra ? h("em", {}, extra) : null);
    fill(tg, 
      cell(`${fmtNum(km)} km`, "zusammen gelaufen", trip ? `so weit wie ${trip[1]}` : null),
      cell(`${fmtNum(Math.round((t.elytra || 0) / 1000))} km`, "mit der Elytra geflogen"),
      cell(`${fmtNum(hours(t.playtime || 0))} Std.`, "zusammen gespielt", `das sind ${fmtNum(Math.round((t.playtime || 0) / 86400))} Tage`),
      cell(fmtNum(t.kills || 0), "Spieler besiegt"),
      cell(fmtNum(t.deaths || 0), "Tode"),
      cell(fmtNum(t.diamonds || 0), "Diamanten abgebaut"),
      cell(fmtNum(t.mined || 0), "Blöcke abgebaut"),
      cell(fmtNum(t.placed || 0), "Blöcke gesetzt"),
      cell(fmtNum(t.jumps || 0), "Sprünge"));
    $("#totals-head").hidden = false;
  }
}

// ----------------------------------------------------------------------- Spieler-Profil

const DE_NAMES = {
  zombie: "Zombie", husk: "Wüstenzombie", drowned: "Ertrunkener", zombie_villager: "Zombie-Dorfbewohner", skeleton: "Skelett", stray: "Eiswanderer",
  bogged: "Sumpfskelett", creeper: "Creeper", spider: "Spinne", cave_spider: "Höhlenspinne", enderman: "Enderman", witch: "Hexe", slime: "Schleim",
  magma_cube: "Magmawürfel", blaze: "Lohe", ghast: "Ghast", piglin: "Piglin", piglin_brute: "Piglin-Barbar", zombified_piglin: "Zombifizierter Piglin",
  hoglin: "Hoglin", zoglin: "Zoglin", wither_skeleton: "Witherskelett", wither: "Wither", ender_dragon: "Enderdrache", warden: "Wärter",
  guardian: "Wächter", elder_guardian: "Großer Wächter", pillager: "Plünderer", vindicator: "Diener", evoker: "Magier", ravager: "Verwüster",
  vex: "Plagegeist", phantom: "Phantom", silverfish: "Silberfischchen", endermite: "Endermite", shulker: "Shulker", breeze: "Böe",
  player: "Spieler", iron_golem: "Eisengolem", wolf: "Wolf", bee: "Biene", llama: "Lama", polar_bear: "Eisbär", goat: "Ziege", tnt: "TNT",
  cow: "Kuh", pig: "Schwein", sheep: "Schaf", chicken: "Huhn", villager: "Dorfbewohner", squid: "Tintenfisch", rabbit: "Kaninchen", horse: "Pferd",
  fox: "Fuchs", cod: "Kabeljau", salmon: "Lachs", bat: "Fledermaus", turtle: "Schildkröte", end_crystal: "Endkristall", firework_rocket: "Feuerwerk",
  arrow: "Pfeil", trident: "Dreizack", creaking: "Knarz", mace: "Streitkolben",
};
const DE_CAUSES = {
  fall: "Fallschaden", drowning: "Ertrunken", lava: "Lava", fire: "Feuer", fire_tick: "Verbrannt", void: "Ins Void gefallen", suffocation: "Erstickt",
  starvation: "Verhungert", entity_explosion: "Explosion", block_explosion: "Explosion", magic: "Magie", wither: "Verdorrt", lightning: "Vom Blitz getroffen",
  freeze: "Erfroren", contact: "Kaktus oder Beerenstrauch", kill: "/kill", cramming: "Zerquetscht", fly_into_wall: "Gegen die Wand geflogen",
  hot_floor: "Magmablock", falling_block: "Von einem Block erschlagen", sonic_boom: "Schallwelle des Wärters", thorns: "Dornen", poison: "Gift",
  dragon_breath: "Drachenatem", campfire: "Lagerfeuer", unknown: "Unbekannt", custom: "Unbekannt",
};
const niceId = (id) => DE_NAMES[id] || prettyBlock(id);
const causeText = (key) => {
  const [kind, id] = String(key).split(/-(.+)/);
  return kind === "entity" ? `von ${id === "player" ? "Spielern" : niceId(id)} getötet` : (DE_CAUSES[id] || prettyBlock(id));
};
const MOVE = [["laufen", "Laufen", "#7bc67e"], ["sprinten", "Sprinten", "#f3c851"], ["schwimmen", "Schwimmen", "#4fa3e0"], ["elytra", "Elytra", "#b48ade"],
  ["boot", "Boot", "#c98b55"], ["reiten", "Reiten", "#e07b4f"], ["lore", "Lore", "#9aa5ad"], ["klettern", "Klettern", "#5fc4b5"]];

/** Abzeichen aus den Profil-Daten. */
function badgesFor(p, d) {
  const b = [];
  // ok = erreicht, prog = Fortschritt 0..1
  const add = (ok, icon, name, why, req, prog) => b.push({ ok, icon, name, why, req, prog: ok ? 1 : Math.max(0, Math.min(0.99, prog || 0)) });
  const wins = d.weekly?.winners?.[p.name.toLowerCase()] || 0;
  const night = (p["night-minutes"] || 0) / (p["tracked-minutes"] || 1);
  add(wins > 0, "👑", "Spieler der Woche", `${wins}× gewonnen`, "Spiele in einer Woche (Montag bis Sonntag) länger als alle anderen.", 0);
  add(p.diamonds >= 100, "💎", "Diamantenjäger", `${fmtNum(p.diamonds)} Diamanten`, "Baue mindestens 100 Diamanterze ab.", p.diamonds / 100);
  add(p.deaths >= 100, "🪦", "Stammgast im Jenseits", `${fmtNum(p.deaths)} Tode`, "Stirb mindestens 100-mal (gezählt seit Serverstart).", p.deaths / 100);
  add(p.walk >= 100000, "🏃", "Marathon", `${fmtNum(Math.round(p.walk / 1000))} km gelaufen`, "Lauf insgesamt 100 km (Gehen, Sprinten, Schleichen, im und auf dem Wasser).", p.walk / 100000);
  add((p.elytra || 0) >= 500000, "🦅", "Vielflieger", `${fmtNum(Math.round((p.elytra || 0) / 1000))} km geflogen`, "Flieg insgesamt 500 km mit der Elytra.", (p.elytra || 0) / 500000);
  add((p["masks-owned"] || 0) >= 5, "🎭", "Meister der Masken", `${p["masks-owned"] || 0} Masken erbeutet`, "Erbeute mindestens 5 Masken, indem du Spieler besiegst.", (p["masks-owned"] || 0) / 5);
  add(p.placed >= 50000, "🧱", "Baumeister", `${fmtNum(p.placed)} Blöcke gesetzt`, "Setze mindestens 50.000 Blöcke.", p.placed / 50000);
  add(p.mined >= 50000, "⛏️", "Bergarbeiter", `${fmtNum(p.mined)} Blöcke abgebaut`, "Baue mindestens 50.000 Blöcke ab.", p.mined / 50000);
  add(p.kills >= 50, "⚔️", "Kämpfer", `${fmtNum(p.kills)} Kills`, "Besiege mindestens 50 Spieler (gezählt seit Serverstart).", p.kills / 50);
  add(p.playtime >= 100 * 3600, "⏱️", "Dauerzocker", `${fmtNum(hours(p.playtime))} Std. gespielt`, "Spiele insgesamt mindestens 100 Stunden.", p.playtime / 360000);
  add((p["tracked-minutes"] || 0) >= 600 && night >= 0.3, "🌙", "Nachteule", `${Math.round(night * 100)} % der Zeit nachts online`,
    "Verbringe mindestens 30 % deiner Spielzeit zwischen 22 und 6 Uhr (ab 10 Stunden Spielzeit, gezählt seit dem 8.12.2026).",
    Math.min(night / 0.3, (p["tracked-minutes"] || 0) / 600));
  add((p["mobs-killed"] || 0) >= 5000, "🧟", "Monsterjäger", `${fmtNum(p["mobs-killed"] || 0)} Mobs besiegt`, "Besiege mindestens 5.000 Mobs.", (p["mobs-killed"] || 0) / 5000);
  add((p.jumps || 0) >= 50000, "🐇", "Hüpfer", `${fmtNum(p.jumps || 0)} Sprünge`, "Springe mindestens 50.000-mal.", (p.jumps || 0) / 50000);
  const n = (k) => Number(p[k]) || 0;
  add(n("bred") >= 500, "🐔", "Hühnerflüsterer", `${fmtNum(n("bred"))} Tiere gezüchtet`, "Züchte mindestens 500 Tiere.", n("bred") / 500);
  add(n("fish") >= 500, "🎣", "Angelprofi", `${fmtNum(n("fish"))} Fische geangelt`, "Angle mindestens 500 Fische.", n("fish") / 500);
  add(n("eaten") >= 5000, "🍗", "Vielfraß", `${fmtNum(n("eaten"))}-mal gegessen`, "Iss mindestens 5.000-mal etwas.", n("eaten") / 5000);
  const swim = Number(p.move?.schwimmen) || 0;
  add(swim >= 50000, "🌊", "Tiefseetaucher", `${fmtNum(Math.round(swim / 1000))} km geschwommen`, "Schwimm insgesamt 50 km.", swim / 50000);
  const fall = Number(p["death-causes"]?.["cause-fall"]) || 0;
  add(fall >= 25, "🪂", "Pechvogel", `${fmtNum(fall)}-mal durch Fallschaden gestorben`, "Stirb mindestens 25-mal durch Fallschaden (gezählt seit dem 8.12.2026).", fall / 25);
  add(n("dragon") >= 1, "🐉", "Drachentöter", n("dragon") ? `${fmtNum(n("dragon"))}× den Enderdrachen besiegt` : "Drache lebt noch", "Besiege den Enderdrachen.", 0);
  add(n("wither") >= 1, "🖤", "Wither-Bezwinger", n("wither") ? `${fmtNum(n("wither"))}× den Wither besiegt` : "Wither noch nicht besiegt", "Besiege den Wither.", 0);
  add(n("face-stolen") >= 3, "🕵️", "Gesichtsloser", `Gesicht ${fmtNum(n("face-stolen"))}-mal gestohlen`, "Dein Gesicht wurde mindestens 3-mal als Maske erbeutet.", n("face-stolen") / 3);
  const pics = d.galleryCount?.[p.name.toLowerCase()] || 0;
  add(pics >= 5, "📸", "Fotograf", `${fmtNum(pics)} Bilder in der Galerie`, "Teile mindestens 5 Screenshots im Discord-Kanal #galerie.", pics / 5);
  add(!!p.bio, "✍️", "Steckbrief", p.bio ? "Steckbrief ausgefüllt" : "Noch kein Steckbrief", "Schreib ingame /steckbrief text <über dich>.", 0);
  add(n("online-days") >= 30, "🔥", "Treue Seele", (n("online-days") === 1 ? "an 1 Tag online" : `an ${fmtNum(n("online-days"))} Tagen online`), "Sei an mindestens 30 verschiedenen Tagen online (gezählt seit dem 8.12.2026).", n("online-days") / 30);
  add(wins >= 3, "🥇", "Seriensieger", `${wins}× Spieler der Woche`, "Werde mindestens 3-mal Spieler der Woche.", wins / 3);
  add(n("nether") >= 10000, "🧭", "Weltenbummler", `${fmtNum(Math.round(n("nether") / 100) / 10)} km im Nether`, "Reise mindestens 10 km durch den Nether (gezählt seit dem 8.12.2026).", n("nether") / 10000);
  const others = b.filter((x) => x.ok).length;
  add(others >= 10, "🏆", "Abzeichen-Sammler", `${others} andere Abzeichen`, "Sammle mindestens 10 andere Abzeichen.", others / 10);
  // erreichte zuerst, dann die naechsten am weitesten fortgeschrittenen
  return b.sort((x, y) => (y.ok - x.ok) || (y.prog - x.prog));
}

/** Platzierungen in allen Kategorien. */
function ranksFor(name, d) {
  const all = Object.values(d.profiles || {});
  const cats = [["playtime", "Spielzeit"], ["walk", "Laufstrecke"], ["kills", "Kills"], ["deaths", "Tode"], ["mined", "abgebaut"], ["placed", "gesetzt"], ["diamonds", "Diamanten"]];
  return cats.map(([k, l]) => {
    const sorted = [...all].sort((a, b) => (b[k] || 0) - (a[k] || 0));
    const i = sorted.findIndex((x) => x.name.toLowerCase() === name.toLowerCase());
    return { k, l, rank: i + 1, of: sorted.length, avg: all.reduce((s, x) => s + (x[k] || 0), 0) / (all.length || 1) };
  }).filter((r) => r.rank > 0);
}

function kdText(k, d) {
  const r = d ? k / d : k;
  const label = r >= 2 ? "Kampfmaschine" : r >= 1 ? "Gefährlich" : r >= 0.5 ? "Ausgeglichen" : r >= 0.3 ? "Lernt noch" : "Kanonenfutter";
  return [r.toLocaleString("de-DE", { maximumFractionDigits: 2 }), label];
}

function activityCalendar(act) {
  const days = 26 * 7;
  const today = new Date();
  const start = new Date(today);
  start.setDate(start.getDate() - days + 1);
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7)); // Montag
  const cells = [];
  for (let dt = new Date(start); dt <= today; dt.setDate(dt.getDate() + 1)) {
    const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    const m = act?.[key] || 0;
    const lvl = m === 0 ? 0 : m < 30 ? 1 : m < 90 ? 2 : m < 180 ? 3 : 4;
    cells.push(h("i", { class: `lvl${lvl}`, title: `${new Intl.DateTimeFormat("de-DE", { dateStyle: "medium" }).format(dt)}: ${m ? `${Math.floor(m / 60)} Std. ${m % 60} Min.` : "nicht online"}` }));
  }
  return h("div", { class: "cal" }, cells);
}

let galleryCache = null;
async function galleryFor(name) {
  if (!galleryCache) {
    try {
      const res = await fetch(`galerie.json?t=${Date.now()}`, { cache: "no-store" });
      galleryCache = res.ok ? (await res.json()).images || [] : [];
    } catch { galleryCache = []; }
  }
  return galleryCache.filter((x) => (x.mc || "").toLowerCase() === name.toLowerCase() && /^assets\/galerie\/[\w.-]+\.jpg$/.test(x.src || ""));
}

async function openProfile(name) {
  const d = await getSiteData();
  const p = d.profiles?.[name.toLowerCase()];
  const dlg = $("#profile");
  const roles = [];
  if ($$(".team-grid .member h3").some((x) => x.textContent.toLowerCase() === name.toLowerCase())) roles.push("Team");
  const creator = creatorList.find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (creator) roles.push("Creator");
  if (!roles.length) roles.push("Spieler");
  const links = creator ? ((Array.isArray(creator.links) && creator.links.length ? creator.links : [{ link: creator.link }])
    .filter((l) => CREATOR_LINK.test(l.link || ""))) : [];
  const bodyId = p?.uuid || creator?.uuid || name;
  const realName = p?.name || name;
  const stat = (l, v, sub) => h("div", {}, h("dt", {}, l), h("dd", {}, v), sub ? h("small", {}, sub) : null);
  const date = (ms) => new Intl.DateTimeFormat("de-DE", { dateStyle: "long" }).format(new Date(ms));
  const section = (title, ...kids) => h("section", { class: "profile-sec" }, h("h3", {}, title), ...kids);

  const kids = [];
  const ranks = p ? ranksFor(realName, d) : [];
  const topRanks = ranks.filter((r) => r.rank <= 3).sort((a, b) => a.rank - b.rank);
  kids.push(h("div", { class: "profile-head" },
    h("img", { src: `https://mc-heads.net/body/${encodeURIComponent(bodyId)}/96?d=${SKIN_DAY}`, alt: `Skin von ${realName}` }),
    h("div", {},
      h("h2", { id: "profile-name" }, realName),
      h("div", { class: "profile-badges" }, roles.map((b) => h("span", {}, b))),
      topRanks.length ? h("p", { class: "profile-ranks" }, topRanks.map((r) => `${["🥇", "🥈", "🥉"][r.rank - 1]} #${r.rank} ${r.l}`).join("  ")) : null)));

  if (p?.bio || p?.base) kids.push(h("div", { class: "profile-bio" },
    p.bio ? h("p", {}, `„${p.bio}“`) : null,
    p.base ? h("p", { class: "muted" }, `🏠 Base: ${p.base}`) : null));

  if (!p) {
    kids.push(h("p", { class: "profile-meta" }, "Für diesen Spieler gibt es noch keine Statistik."));
  } else {
    const badges = badgesFor(p, d);
    const got = badges.filter((x) => x.ok).length;
    kids.push(h("p", { class: "achv-count" }, `Abzeichen: ${got} von ${badges.length}`));
    if (badges.length) {
      const info = h("p", { class: "achv-info", hidden: true });
      let open = null;
      const btns = badges.map((b) => {
        const btn = h("button", { type: "button", class: `achv${b.ok ? "" : " locked"}`, "aria-expanded": "false",
          title: b.ok ? b.name : `${b.name} (noch nicht erreicht)` }, h("b", {}, b.ok ? b.icon : "🔒"), b.name);
        btn.addEventListener("click", () => {
          btns.forEach((x) => x.setAttribute("aria-expanded", "false"));
          if (open === b) { open = null; info.hidden = true; return; }
          open = b;
          btn.setAttribute("aria-expanded", "true");
          fill(info, h("strong", {}, `${b.icon} ${b.name}${b.ok ? " ✅" : " – noch nicht erreicht"}`), h("span", {}, b.req),
            h("em", {}, `${realName}: ${b.why}`),
            b.ok ? null : h("div", { class: "achv-prog" }, h("i", { style: `width:${Math.round(b.prog * 100)}%` }), h("span", {}, `${Math.floor(b.prog * 100)} %`)));
          info.hidden = false;
        });
        return btn;
      });
      kids.push(h("div", { class: "achievements" }, btns), info);
    }

    const [kd, kdLabel] = kdText(p.kills, p.deaths);
    const avg = (k) => { const r = ranks.find((x) => x.k === k); if (!r || !r.avg) return null; const pct = Math.round(((p[k] || 0) / r.avg - 1) * 100); return `${pct >= 0 ? "+" : ""}${pct} % zum Schnitt · #${r.rank}`; };
    kids.push(h("dl", { class: "profile-stats" },
      stat("Spielzeit", `${fmtNum(hours(p.playtime))} Std.`, avg("playtime")),
      stat("Gelaufen", `${fmtNum(Math.round(p.walk / 100) / 10)} km`, avg("walk")),
      stat("Kills", fmtNum(p.kills), avg("kills")),
      stat("Tode", fmtNum(p.deaths), avg("deaths")),
      stat("K/D", kd, kdLabel),
      stat("Diamanten", fmtNum(p.diamonds), avg("diamonds")),
      stat("Blöcke abgebaut", fmtNum(p.mined), avg("mined")),
      stat("Blöcke gesetzt", fmtNum(p.placed), avg("placed"))));

    // Lustige Fakten
    const facts = [];
    const causes = Object.entries(p["death-causes"] || {}).sort((a, b) => b[1] - a[1]);
    if (causes.length) facts.push(["💀", "Häufigste Todesursache", `${causeText(causes[0][0])} (${causes[0][1]}×)`]);
    else if (p["killed-by"]) facts.push(["💀", "Am häufigsten getötet von", `${niceId(p["killed-by"])} (${fmtNum(p["killed-by-count"])}×)`]);
    if (p.victim) facts.push(["🎯", "Lieblings-Opfer", `${p.victim.name} (${p.victim.count}× besiegt)`]);
    if (p.nemesis) facts.push(["😈", "Erzfeind", `${p.nemesis.name} (${p.nemesis.count}× von ihm besiegt)`]);
    if (p.mob) facts.push(["🧟", "Meistbesiegtes Mob", `${niceId(p.mob)} (${fmtNum(p["mob-count"])}×)`]);
    if (p.tool) facts.push(["🛠️", "Lieblingswerkzeug", `${prettyBlock(p.tool)} (${fmtNum(p["tool-count"])}×)`]);
    if (p["fav-block"]) facts.push(["🧱", "Lieblingsblock", `${prettyBlock(p["fav-block"])} (${fmtNum(p["fav-count"])}×)`]);
    if (p["masks-owned"]) facts.push(["🎭", "Masken erbeutet", fmtNum(p["masks-owned"])]);
    if (p["face-stolen"]) facts.push(["🫥", "Eigenes Gesicht geklaut", `${p["face-stolen"]}× als Maske erbeutet`]);
    if (facts.length) kids.push(section("Steckbrief in Zahlen", h("ul", { class: "facts" }, facts.map(([i, l, v]) => h("li", {}, h("b", {}, i), h("span", {}, l), h("strong", {}, v))))));

    // Fortbewegung
    const mv = MOVE.map(([k, l, c]) => [l, c, p.move?.[k] || 0]).filter((x) => x[2] > 0);
    const total = mv.reduce((s, x) => s + x[2], 0);
    if (total > 0) kids.push(section(`So ist ${realName} unterwegs`,
      h("div", { class: "move-bar" }, mv.map(([l, c, v]) => h("i", { style: `flex:${v};background:${c}`, title: `${l}: ${fmtNum(Math.round(v / 1000))} km` }))),
      h("div", { class: "move-legend" }, mv.filter((x) => x[2] / total >= 0.01).map(([l, c, v]) =>
        h("span", {}, h("i", { style: `background:${c}` }), `${l} ${Math.round((v / total) * 100)} %`)))));

    // Aktivitaet
    if (p.activity && Object.keys(p.activity).length) {
      kids.push(section("Online in den letzten 6 Monaten", activityCalendar(p.activity),
        h("p", { class: "muted small" }, "Gezählt seit dem 8.12.2026. Je grüner, desto länger online.")));
    }
    if (p["first-joined"]) kids.push(h("p", { class: "profile-meta" }, `Dabei seit ${date(p["first-joined"])}`
      + (p["last-seen"] ? ` · zuletzt online am ${date(p["last-seen"])}` : "")));
  }

  const pics = await galleryFor(realName);
  if (pics.length) kids.push(section("Screenshots", h("div", { class: "profile-pics" }, pics.slice(0, 6).map((x) => {
    const img = h("img", { src: x.src, alt: x.caption || "", loading: "lazy" });
    img.addEventListener("click", () => { $("#lightbox-img").src = x.src; $("#lightbox-cap").textContent = x.caption || ""; $("#lightbox").showModal(); });
    return img;
  }))));

  const share = h("button", { type: "button", class: "btn btn-small btn-ghost" }, "🔗 Link kopieren");
  share.addEventListener("click", async () => {
    const url = `${location.origin}${location.pathname}#spieler/${encodeURIComponent(realName)}`;
    try { await navigator.clipboard.writeText(url); share.textContent = "✅ Kopiert"; }
    catch { prompt("Link zum Profil:", url); }
  });
  kids.push(h("div", { class: "profile-links" }, links.map((l) => {
    const tw = /twitch\.tv/i.test(l.link);
    return h("a", { class: `btn btn-small btn-${tw ? "twitch" : "youtube"}`, href: l.link, target: "_blank", rel: "noopener noreferrer" }, tw ? "Twitch" : "YouTube");
  }), share));

  fill($("#profile-body"), kids);
  if (!dlg.open) dlg.showModal();
  $("#profile").scrollTop = 0;
}

function setupProfiles() {
  document.addEventListener("click", (e) => {
    if (e.target.closest("a, button")) return;
    const el = e.target.closest("[data-player], .team-grid .member");
    if (!el) return;
    const name = el.dataset.player || el.querySelector("h3")?.textContent;
    if (name) openProfile(name.trim());
  });
  for (const [btn, dlg] of [["#profile-close", "#profile"], ["#lightbox-close", "#lightbox"]]) {
    $(btn).addEventListener("click", () => $(dlg).close());
    $(dlg).addEventListener("click", (e) => { if (e.target === $(dlg)) $(dlg).close(); });
  }
}

// ----------------------------------------------------------------------- Galerie

async function loadGallery() {
  const grid = $("#gallery-grid");
  let list = [];
  try {
    const res = await fetch(`galerie.json?t=${Date.now()}`, { cache: "no-store" });
    if (res.ok) list = (await res.json()).images || [];
  } catch { /* offline */ }
  list = list.filter((x) => /^assets\/galerie\/[\w.-]+\.jpg$/.test(x.src || ""));
  grid.classList.toggle("is-empty", !list.length);
  if (!list.length) {
    grid.replaceChildren(h("div", { class: "card creator-empty" }, h("p", {}, "Noch keine Bilder. Poste den ersten Screenshot im Discord-Kanal #galerie!")));
    return;
  }
  grid.replaceChildren(...list.map((x) => {
    const when = x.time ? new Intl.DateTimeFormat("de-DE", { dateStyle: "medium" }).format(new Date(x.time)) : "";
    const btn = h("button", { type: "button", class: "gallery-item" },
      h("figure", { style: "margin:0" },
        h("img", { src: x.src, alt: x.caption || `Screenshot von ${x.author}`, loading: "lazy" }),
        h("figcaption", {}, h("b", {}, x.author || ""), when ? ` · ${when}` : "", x.caption ? h("div", {}, x.caption) : null)));
    btn.addEventListener("click", () => {
      $("#lightbox-img").src = x.src;
      $("#lightbox-img").alt = x.caption || "";
      $("#lightbox-cap").textContent = [x.author, x.caption].filter(Boolean).join(": ");
      $("#lightbox").showModal();
    });
    return btn;
  }));
}

// ----------------------------------------------------------------------- Bestenliste

const fmtNum = (n) => new Intl.NumberFormat("de-DE").format(n);
const LB_BOARDS = [
  ["playtime", "⏱️", "Meiste Spielzeit", (s) => { const h = Math.floor(s / 3600); return h >= 1 ? `${fmtNum(h)} Std.` : `${Math.floor(s / 60)} Min.`; }],
  ["walk", "🥾", "Am weitesten gelaufen", (b) => b >= 10000 ? `${(b / 1000).toLocaleString("de-DE", { maximumFractionDigits: 1 })} km` : `${fmtNum(b)} Blöcke`],
  ["kills", "⚔️", "Meiste Kills", (n) => fmtNum(n)],
  ["deaths", "💀", "Meiste Tode", (n) => fmtNum(n)],
  ["mined", "⛏️", "Meiste Blöcke abgebaut", (n) => fmtNum(n)],
  ["placed", "🧱", "Meiste Blöcke gesetzt", (n) => fmtNum(n)],
];

// Ranglisten, die die Webseite aus den Profilen berechnet
const PROFILE_BOARDS = [
  ["💎", "Meiste Diamanten", (p) => p.diamonds || 0, (v) => fmtNum(v)],
  ["⚖️", "Beste K/D (ab 10 Kills)", (p) => (p.kills >= 10 ? p.kills / Math.max(1, p.deaths || 0) : 0), (v) => v.toLocaleString("de-DE", { maximumFractionDigits: 2 })],
  ["🦅", "Weiteste Elytra-Strecke", (p) => p.elytra || 0, (b) => b >= 10000 ? `${(b / 1000).toLocaleString("de-DE", { maximumFractionDigits: 1 })} km` : `${fmtNum(b)} Blöcke`],
  ["🐇", "Meiste Sprünge", (p) => p.jumps || 0, (v) => fmtNum(v)],
  ["🧟", "Meiste Mobs besiegt", (p) => p["mobs-killed"] || 0, (v) => fmtNum(v)],
];

/** leaderboard.json legt das Server-Plugin alle 30 Minuten ins Repo. */
async function loadLeaderboard() {
  const grid = $("#lb-grid");
  siteData = null;
  const data = await getSiteData();
  grid.replaceChildren();
  const boards = data?.boards || {};
  $("#lb-updated").textContent = data?.updated ? `Stand: ${fmtTime(data.updated)} Uhr` : "";
  for (const [key, icon, title, fmt] of LB_BOARDS) {
    const rows = (Array.isArray(boards[key]) ? boards[key] : []).filter((r) => r && /^[A-Za-z0-9_]{3,16}$/.test(r.name || ""));
    const list = h("ol", { class: "lb-list" }, rows.map((r, i) => {
      const id = /^[0-9a-f]{32}$/i.test(r.uuid || "") ? r.uuid : r.name;
      return h("li", { "data-player": r.name },
        h("span", { class: "lb-rank" }, String(i + 1)),
        h("img", { src: `https://mc-heads.net/avatar/${encodeURIComponent(id)}/32?d=${SKIN_DAY}`, alt: "", width: 32, height: 32, loading: "lazy" }),
        h("span", { class: "lb-name" }, r.name),
        h("span", { class: "lb-value" }, fmt(Number(r.value) || 0)));
    }));
    grid.append(h("article", { class: "card lb-card" },
      h("h2", {}, h("span", { class: "lb-icon", "aria-hidden": "true" }, icon), title),
      rows.length ? list : h("p", { class: "lb-empty" }, "Noch keine Daten.")));
  }
  const profs = Object.values(data?.profiles || {}).filter((p) => p && /^[A-Za-z0-9_]{3,16}$/.test(p.name || ""));
  for (const [icon, title, val, fmt] of PROFILE_BOARDS) {
    const rows = profs.map((p) => ({ p, v: Number(val(p)) || 0 })).filter((r) => r.v > 0)
      .sort((a, b) => (b.v - a.v) || a.p.name.localeCompare(b.p.name)).slice(0, 10);
    const list = h("ol", { class: "lb-list" }, rows.map((r, i) => h("li", { "data-player": r.p.name },
      h("span", { class: "lb-rank" }, String(i + 1)),
      h("img", { src: head(r.p, 32), alt: "", width: 32, height: 32, loading: "lazy" }),
      h("span", { class: "lb-name" }, r.p.name),
      h("span", { class: "lb-value" }, fmt(r.v)))));
    grid.append(h("article", { class: "card lb-card" },
      h("h2", {}, h("span", { class: "lb-icon", "aria-hidden": "true" }, icon), title),
      rows.length ? list : h("p", { class: "lb-empty" }, "Noch keine Daten.")));
  }
  // Abzeichen-Rangliste: aus den Profilen berechnet, gleiche Regeln wie im Profil
  const ranked = Object.values(data?.profiles || {})
    .filter((p) => p && /^[A-Za-z0-9_]{3,16}$/.test(p.name || ""))
    .map((p) => { const b = badgesFor(p, data); return { p, got: b.filter((x) => x.ok), total: b.length, prog: b.reduce((s, x) => s + x.prog, 0) }; })
    .filter((r) => r.got.length > 0)
    .sort((a, b) => (b.got.length - a.got.length) || (b.prog - a.prog))
    .slice(0, 10);
  const list = h("ol", { class: "lb-list" }, ranked.map((r, i) => {
    const id = /^[0-9a-f]{32}$/i.test(r.p.uuid || "") ? r.p.uuid : r.p.name;
    return h("li", { "data-player": r.p.name, title: r.got.map((x) => x.name).join(", ") },
      h("span", { class: "lb-rank" }, String(i + 1)),
      h("img", { src: `https://mc-heads.net/avatar/${encodeURIComponent(id)}/32?d=${SKIN_DAY}`, alt: "", width: 32, height: 32, loading: "lazy" }),
      h("span", { class: "lb-name" }, r.p.name, h("small", { class: "lb-badges", "aria-hidden": "true" }, r.got.map((x) => x.icon).join(""))),
      h("span", { class: "lb-value" }, `${r.got.length} / ${r.total}`));
  }));
  grid.prepend(h("article", { class: "card lb-card" },
    h("h2", {}, h("span", { class: "lb-icon", "aria-hidden": "true" }, "🏅"), "Meiste Abzeichen"),
    ranked.length ? list : h("p", { class: "lb-empty" }, "Noch keine Daten.")));
  // Alle Abzeichen mit ihren Besitzern: haeufigste zuerst
  const owners = new Map();
  for (const p of profs) for (const b of badgesFor(p, data)) {
    if (!owners.has(b.name)) owners.set(b.name, { b, who: [], best: null });
    const o = owners.get(b.name);
    if (b.ok) o.who.push(p);
    else if (b.prog > 0 && (!o.best || b.prog > o.best.prog)) o.best = { p, prog: b.prog, why: b.why };
  }
  const all = [...owners.values()].sort((a, b) => (b.who.length - a.who.length) || a.b.name.localeCompare(b.b.name, "de"));
  $("#badge-all").replaceChildren(...all.map(({ b, who, best }) => h("article", { class: `card badge-card${who.length ? "" : " none"}` },
    h("div", { class: "badge-head" },
      h("span", { class: "badge-icon", "aria-hidden": "true" }, b.icon),
      h("div", {}, h("h3", {}, b.name), h("p", {}, b.req)),
      h("span", { class: "badge-num" }, who.length === 1 ? "1 Spieler" : `${who.length} Spieler`)),
    who.length
      ? h("div", { class: "badge-who" }, who.sort((x, y) => x.name.localeCompare(y.name, "de", { sensitivity: "base" })).map((p) =>
          h("span", { class: "badge-player", "data-player": p.name, title: `Profil von ${p.name}` },
            h("img", { src: head(p, 24), alt: "", width: 24, height: 24, loading: "lazy" }), p.name)))
      : best
        ? h("div", { class: "badge-closest" },
            h("p", { class: "badge-nobody" }, "Noch hat es niemand. Am nächsten dran:"),
            h("div", { class: "badge-who" },
              h("span", { class: "badge-player", "data-player": best.p.name, title: `Profil von ${best.p.name}` },
                h("img", { src: head(best.p, 24), alt: "", width: 24, height: 24, loading: "lazy" }), best.p.name),
              h("span", { class: "badge-closest-val" }, `${best.why} · ${Math.floor(best.prog * 100)} %`)),
            h("div", { class: "achv-prog" }, h("i", { style: `width:${Math.floor(best.prog * 100)}%` })))
        : h("p", { class: "badge-nobody" }, "Noch hat es niemand – sei der Erste!"))));
}

/** Startseite: Spieler insgesamt (Team + Creator + Spieler, ohne Doppelte) und wer gerade online ist. */
async function loadStats() {
  const [creators, players] = await Promise.all([loadCreators(), loadPlayers()]);
  const names = new Set([...$$(".team-grid .member h3").map((x) => x.textContent), ...creators, ...players]
    .map((n) => String(n).trim().toLowerCase()).filter(Boolean));
  $("#stat-total").textContent = String(names.size);
  updateOnline();
  setInterval(updateOnline, 60_000);
  loadLive();
  setInterval(loadLive, 120_000);
  loadFun();
  loadVideos();
  setInterval(loadVideos, 600_000);
}

/** Echte Spieler online (Bots zaehlen beim Server-Ping nicht mit). Quelle: mcstatus.io, aktualisiert jede Minute. */
async function updateOnline() {
  const dot = $("#stat-dot"), num = $("#stat-online"), label = $("#stat-online-label");
  try {
    const res = await fetch(`https://api.mcstatus.io/v2/status/java/${encodeURIComponent(CFG.serverAddress)}`, { cache: "no-store" });
    const d = await res.json();
    if (!d.online) { num.textContent = "0"; label.textContent = "Server offline"; dot.className = "dot off"; return; }
    const n = Number(d.players?.online) || 0;
    num.textContent = String(n);
    label.textContent = "gerade online";
    dot.className = "dot on";
  } catch {
    num.textContent = "?"; label.textContent = "Status nicht erreichbar"; dot.className = "dot";
  }
}

/** players.json: Spieler ohne YouTube/Twitch (Team und Creator stehen auf ihren eigenen Seiten). */
async function loadPlayers() {
  let list = [];
  try {
    const res = await fetch(`players.json?t=${Date.now()}`, { cache: "no-store" });
    if (res.ok) list = await res.json();
  } catch { /* offline oder Datei fehlt */ }
  list = (Array.isArray(list) ? list : [])
    .filter((p) => p && /^[A-Za-z0-9_]{3,16}$/.test(p.name || ""))
    .sort((a, b) => a.name.localeCompare(b.name, "de", { sensitivity: "base" }));
  const grid = $(".player-grid");
  if (!grid) return list.map((p) => p.name);
  grid.replaceChildren();
  if (!list.length) {
    grid.append(h("div", { class: "card creator-empty" }, h("p", {}, "Hier stehen bald unsere Spieler.")));
    return [];
  }
  for (const p of list) {
    const id = /^[0-9a-f]{32}$/i.test(p.uuid || "") ? p.uuid : p.name;
    grid.append(h("article", { class: "card member player", "data-player": p.name },
      h("img", { class: "avatar", src: `https://mc-heads.net/avatar/${encodeURIComponent(id)}/96?d=${SKIN_DAY}`, alt: `Minecraft-Kopf von ${p.name}`, width: 96, height: 96, loading: "lazy" }),
      h("h3", {}, p.name)));
  }
  return list.map((p) => p.name);
}

/** creators.json traegt der Discord-Bot beim Annehmen ein. */
async function loadCreators() {
  let list = [];
  try {
    const res = await fetch(`creators.json?t=${Date.now()}`, { cache: "no-store" });
    if (res.ok) list = await res.json();
  } catch { /* offline oder Datei fehlt */ }
  list = (Array.isArray(list) ? list : [])
    .filter((c) => c && /^[A-Za-z0-9_]{3,16}$/.test(c.name || "") && CREATOR_LINK.test(c.link || ""))
    .sort((a, b) => String(a.added || "").localeCompare(String(b.added || "")));
  for (const grid of $$(".creator-grid")) {
    const limit = Number(grid.dataset.limit) || Infinity;
    grid.replaceChildren();
    if (!list.length) {
      grid.append(h("div", { class: "card creator-empty" },
        h("p", {}, "Noch keine Creator – vielleicht bist du der Erste?"),
        h("a", { class: "btn btn-gold btn-small", href: "#bewerben" }, "Bewerben")));
      continue;
    }
    for (const c of list.slice(0, limit)) {
      const links = (Array.isArray(c.links) ? c.links : [])
        .filter((l) => l && CREATOR_LINK.test(l.link || ""))
        .map((l) => ({ link: l.link, twitch: /twitch\.tv/i.test(l.link) }));
      if (!links.length) links.push({ link: c.link, twitch: /twitch\.tv/i.test(c.link) });
      const id = /^[0-9a-f]{32}$/i.test(c.uuid || "") ? c.uuid : c.name;
      const img = h("img", { class: "avatar", src: `https://mc-heads.net/avatar/${encodeURIComponent(id)}/128?d=${SKIN_DAY}`, alt: `Minecraft-Kopf von ${c.name}`, width: 128, height: 128, loading: "lazy" });
      grid.append(h("article", { class: "card member creator", "data-player": c.name },
        img,
        h("h3", {}, c.name),
        h("div", { class: "creator-links" }, links.map((l) => h("a", {
          class: `btn btn-small btn-${l.twitch ? "twitch" : "youtube"}`, href: l.link, target: "_blank", rel: "noopener noreferrer",
          "aria-label": `${l.twitch ? "Twitch" : "YouTube"}-Kanal von ${c.name}`,
        }, l.twitch ? "Twitch" : "YouTube")))));
    }
  }
  creatorList = list;
  return list.map((c) => c.name);
}

// ----------------------------------------------------------------------- Formular

function setupForm() {
  const form = $("#apply-form");
  let step = 1;
  const steps = $$("fieldset[data-step]", form);
  const errBox = $("#form-error");

  $$("#playstyle .chip").forEach((c) => c.addEventListener("click", () => {
    c.classList.toggle("active");
    c.setAttribute("aria-pressed", c.classList.contains("active"));
    $("#playstyle").classList.remove("invalid");
  }));
  form.addEventListener("input", (e) => e.target.classList?.remove("invalid"));

  const role = () => form.elements.bewerbung_als.value;
  function applyRole() {
    const r = role();
    $$('[data-for="creator-links"]', form).forEach((x) => (x.hidden = r === "Mitspieler"));
    $$("[data-opt]", form).forEach((x) => (x.textContent = r === "Creator" ? "(YouTube oder Twitch)" : "(optional)"));
    $("#creator-hint").textContent = r === "Creator"
      ? "Trag mindestens einen Kanal ein. Wirst du angenommen, erscheint er auf unserer Seite unter „Creator“."
      : "Wenn du Videos machst oder streamst: Trag deinen Kanal ein. Wirst du angenommen, erscheint er auf unserer Seite unter „Creator“.";
    $$('[data-for="team"]', form).forEach((x) => (x.hidden = r !== "Teamler"));
  }
  function setRole(r) {
    form.elements.bewerbung_als.value = r;
    $$("#role-cards .role-card").forEach((c) => c.setAttribute("aria-checked", String(c.dataset.role === r)));
    $("#role-cards").classList.remove("invalid");
    applyRole();
  }
  $$("#role-cards .role-card").forEach((c) => c.addEventListener("click", () => { setRole(c.dataset.role); errBox.hidden = true; }));
  const MAX_VIDEO = 10 * 1024 * 1024;
  const videoFile = () => form.elements.video_file?.files?.[0] || null;
  const videoLink = () => {
    const v = val("video_link");
    if (!v) return "";
    const u = /^https?:\/\//i.test(v) ? v : "https://" + v;
    try { const x = new URL(u); return /\./.test(x.hostname) ? x.href : null; } catch { return null; }
  };

  const val = (n) => (form.elements[n]?.value || "").trim();
  const playstyle = () => $$("#playstyle .chip.active").map((c) => c.dataset.value);

  function check(s) {
    const bad = [];
    const mark = (name, msg) => { const el = form.elements[name]; if (el) el.classList.add("invalid"); bad.push(msg); };
    if (s === 1) {
      if (!role()) { $("#role-cards").classList.add("invalid"); bad.push("Wähle aus, als was du dich bewirbst."); }
    }
    if (s === 2) {
      if (!/^[A-Za-z0-9_]{3,16}$/.test(val("mc_name"))) mark("mc_name", "Minecraft-Name: 3–16 Zeichen, nur Buchstaben, Zahlen und _.");
      if (!val("discord") && !val("email")) { mark("discord"); mark("email", "Gib deinen Discord-Namen oder deine E-Mail an."); }
      if (val("youtube") && !socialUrl("youtube", val("youtube"))) mark("youtube", "YouTube: Bitte gib den Link oder @Namen deines Kanals an (kein einzelnes Video).");
      if (val("twitch") && !socialUrl("twitch", val("twitch"))) mark("twitch", "Twitch: Bitte gib deinen Twitch-Namen oder -Link an.");
      if (role() === "Creator" && !val("youtube") && !val("twitch")) { mark("youtube"); mark("twitch", "Als Creator: Gib deinen YouTube- oder Twitch-Kanal an."); }
      if (val("email") && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val("email"))) mark("email", "Die E-Mail-Adresse sieht nicht richtig aus.");
      const a = Number(val("alter"));
      if (!val("alter") || !Number.isInteger(a) || a < 6 || a > 99) mark("alter", "Bitte gib dein Alter an.");
    }
    if (s === 3) {
      if (!val("spielzeit")) mark("spielzeit", "Wie viel Zeit hast du pro Woche?");
      if (!val("discord_aktiv")) mark("discord_aktiv", "Bist du auf Discord aktiv?");
      if (!playstyle().length) { $("#playstyle").classList.add("invalid"); bad.push("Wähle mindestens einen Spielstil."); }
      if (!val("edition")) mark("edition", "Java oder Bedrock?");
    }
    if (s === 4) {
      if (role() === "Teamler" && val("team_grund").length < 10) mark("team_grund", "Erzähl uns, warum du ins Team willst (mind. 10 Zeichen).");
      if (val("video_link") && !videoLink()) mark("video_link", "Der Video-Link sieht nicht richtig aus.");
      const f = videoFile();
      if (f && f.size > MAX_VIDEO) mark("video_file", "Das Video ist größer als 10 MB. Bitte lade es z. B. auf YouTube (nicht gelistet) hoch und gib den Link an.");
      if (f && !/^video\//.test(f.type)) mark("video_file", "Bitte wähle eine Videodatei aus.");
      if (val("verrat").length < 10) mark("verrat", "Erzähl uns etwas mehr, wie du mit Verrat umgehst (mind. 10 Zeichen).");
      if (val("pvp").length < 10) mark("pvp", "Erzähl uns etwas mehr über deine Einstellung zu PvP (mind. 10 Zeichen).");
    }
    const msgs = bad.filter(Boolean);
    errBox.hidden = !msgs.length;
    errBox.textContent = msgs.join(" ");
    return !msgs.length;
  }

  function show(s) {
    step = s;
    steps.forEach((f) => (f.hidden = Number(f.dataset.step) !== s));
    $$(".step-dot").forEach((d) => {
      const n = Number(d.dataset.dot);
      d.classList.toggle("current", n === s);
      d.classList.toggle("done", n < s);
    });
    $("#btn-back").hidden = s === 1;
    $("#btn-next").hidden = s === steps.length;
    $("#btn-submit").hidden = s !== steps.length;
    errBox.hidden = true;
    if (s > 1) steps[s - 1].querySelector("input:not([type=hidden]), select, textarea")?.focus({ preventScroll: true });
  }

  $("#btn-next").addEventListener("click", () => { if (check(step)) show(step + 1); });
  $("#btn-back").addEventListener("click", () => show(step - 1));

  const openedAt = Date.now();
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    for (let i = 1; i <= steps.length; i++) if (!check(i)) { show(i); check(i); return; }
    if (val("website")) return; // Bot-Falle ausgefuellt
    if (Date.now() - openedAt < 8000) {
      errBox.hidden = false;
      errBox.textContent = "Das ging sehr schnell – bitte prüf deine Antworten und schick sie dann nochmal ab.";
      return;
    }
    const btn = $("#btn-submit");
    btn.disabled = true;
    btn.textContent = "Wird gesendet …";
    try {
      const r = role();
      const answers = {
        bewerbung_als: r,
        ...(r === "Teamler" ? { team_grund: val("team_grund") } : {}),
        ...(videoLink() ? { video_link: videoLink() } : {}),
        alter: Number(val("alter")),
        spielzeit: val("spielzeit"),
        discord_aktiv: val("discord_aktiv"),
        spielstil: playstyle(),
        edition: val("edition"),
        version: val("version"),
        verrat: val("verrat"),
        pvp: val("pvp"),
      };
      const creds = await api.submit({
        mc_name: val("mc_name"), discord: val("discord"), email: val("email"),
        youtube: r === "Mitspieler" ? null : socialUrl("youtube", val("youtube")),
        twitch: r === "Mitspieler" ? null : socialUrl("twitch", val("twitch")),
        answers, first_message: val("first_message"), video_file: videoFile(),
      });
      if (creds) setCreds(creds);
      form.reset();
      $$(".invalid", document).forEach((x) => x.classList.remove("invalid"));
      $$("#playstyle .chip").forEach((c) => c.classList.remove("active"));
      setRole("");
      show(1);
      if (DISCORD) {
        location.hash = "#danke";
      } else {
        location.hash = "#chat";
        toast("Bewerbung gesendet! Speichere dir den Link rechts.");
      }
    } catch (err) {
      errBox.hidden = false;
      errBox.textContent = err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = "Bewerbung absenden";
    }
  });
  applyRole();
  show(1);
}

// ----------------------------------------------------------------------- Bewerber-Chat

function setupChat() {
  const form = $("#chat-form");
  const input = $("#chat-input");
  enterToSend(input, form);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const c = getCreds();
    const body = input.value.trim();
    if (!c || !body) return;
    input.disabled = true;
    try {
      await api.send(c.id, c.token, body);
      input.value = "";
      autoGrow(input);
      await loadChat();
    } catch (err) {
      toast(err.message);
    } finally {
      input.disabled = false;
      input.focus();
    }
  });
  $("#btn-copy-link").addEventListener("click", async () => {
    const c = getCreds();
    if (!c) return;
    try { await navigator.clipboard.writeText(secretLink(c)); toast("Link kopiert."); }
    catch { toast("Kopieren nicht möglich – markiere den Link rechts."); }
  });
}

async function openChat() {
  const c = getCreds();
  $(".chat-layout").hidden = !c;
  $("#chat-empty").hidden = Boolean(c);
  if (!c) return;
  $("#secret-link").textContent = secretLink(c);
  $("#chat-messages").dataset.sig = "";
  await loadChat();
  pollTimer = setInterval(() => { if (!document.hidden) loadChat(); }, POLL_MS);
}

async function loadChat() {
  const c = getCreds();
  if (!c) return;
  try {
    const d = await api.getChat(c.id, c.token);
    $("#chat-title").textContent = `Bewerbung von ${d.mc_name}`;
    const st = $("#chat-status");
    st.textContent = STATUS[d.status] || d.status;
    st.dataset.s = d.status;
    renderAnswers($("#chat-answers"), d.answers);
    renderMessages($("#chat-messages"), d.messages || [], "bewerber", {
      me: "Du", them: "Team Twin SMP",
      empty: "Noch keine Nachrichten. Schreib dem Team hier – wir antworten so bald wie möglich.",
    });
    if (d.status === "angenommen" && CFG.serverAddress && !$("#chat-messages").dataset.ipShown) {
      $("#chat-messages").dataset.ipShown = "1";
      toast(`Angenommen! Server: ${CFG.serverAddress}`);
    }
  } catch (err) {
    clearInterval(pollTimer);
    $(".chat-layout").hidden = true;
    $("#chat-empty").hidden = false;
    $("#chat-empty p").textContent = `${err.message} Prüfe deinen Link oder bewirb dich neu.`;
  }
}

// ----------------------------------------------------------------------- Admin

let adminState = { filter: "alle", selected: null, apps: [] };

function setupAdmin() {
  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("#login-error");
    err.hidden = true;
    try {
      await api.adminLogin($("#admin-password").value);
      $("#admin-password").value = "";
      openAdmin();
    } catch (ex) {
      err.hidden = false;
      err.textContent = ex.message;
    }
  });
  $("#btn-logout").addEventListener("click", async () => {
    await api.adminLogout();
    adminState.selected = null;
    openAdmin();
  });
  $$("#filters .chip").forEach((c) => c.addEventListener("click", () => {
    adminState.filter = c.dataset.filter;
    $$("#filters .chip").forEach((x) => x.classList.toggle("active", x === c));
    renderAppList();
  }));
}

async function openAdmin() {
  clearInterval(pollTimer);
  const ok = await api.adminSession();
  $("#admin-login").hidden = ok;
  $("#admin-panel").hidden = !ok;
  if (!ok) { $("#admin-password")?.focus(); return; }
  await refreshAdmin();
  pollTimer = setInterval(() => { if (!document.hidden) refreshAdmin(); }, POLL_MS);
}

const isUnread = (a) => a.last_sender === "bewerber" && (!a.admin_seen_at || a.last_message_at > a.admin_seen_at);

async function refreshAdmin() {
  try {
    adminState.apps = await api.listApps();
    renderAppList();
    if (adminState.selected) await renderDetail(adminState.selected, false);
  } catch (err) {
    toast(err.message);
  }
}

function renderAppList() {
  const list = $("#app-list");
  const apps = adminState.apps.filter((a) => adminState.filter === "alle" || a.status === adminState.filter);
  list.replaceChildren();
  if (!apps.length) { list.append(h("li", { class: "muted" }, "Keine Bewerbungen.")); return; }
  for (const a of apps) {
    list.append(h("li", {},
      h("button", { class: `app-item${a.id === adminState.selected ? " selected" : ""}`, type: "button", onclick: () => selectApp(a.id) },
        h("span", { class: "top" },
          h("span", { class: "name" }, a.mc_name),
          isUnread(a) ? h("span", { class: "unread", title: "Neue Nachricht" }) : null),
        h("span", { class: "sub" },
          h("span", { class: "status", dataset: { s: a.status } }, STATUS[a.status] || a.status), " ", fmtTime(a.last_message_at)))));
  }
}

async function selectApp(id) {
  adminState.selected = id;
  renderAppList();
  await renderDetail(id, true);
  api.markSeen(id).then(() => {
    const a = adminState.apps.find((x) => x.id === id);
    if (a) { a.admin_seen_at = new Date().toISOString(); renderAppList(); }
  });
}

async function renderDetail(id, fresh) {
  const a = adminState.apps.find((x) => x.id === id);
  const box = $("#admin-detail");
  if (!a) { box.replaceChildren(h("p", { class: "muted" }, "Diese Bewerbung gibt es nicht mehr.")); adminState.selected = null; return; }
  const messages = await api.adminMessages(id);

  if (fresh || box.dataset.id !== id) {
    box.dataset.id = id;
    const answers = h("dl", { class: "answer-grid" });
    renderAnswers(answers, a.answers, "answer");
    const msgBox = h("div", { class: "messages", id: "admin-messages", "aria-live": "polite" });
    const input = h("textarea", { rows: 1, maxlength: 2000, placeholder: `Antwort an ${a.mc_name} …`, "aria-label": "Antwort" });
    const form = h("form", { class: "composer" }, input, h("button", { class: "btn btn-gold", type: "submit" }, "Senden"));
    enterToSend(input, form);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const body = input.value.trim();
      if (!body) return;
      try {
        await api.adminSend(id, body);
        input.value = "";
        autoGrow(input);
        await api.markSeen(id);
        await refreshAdmin();
      } catch (err) { toast(err.message); }
    });
    const statusBtns = Object.entries(STATUS).map(([k, label]) =>
      h("button", { class: `btn btn-small ${k === "angenommen" ? "btn-ok" : k === "abgelehnt" ? "btn-danger" : "btn-ghost"}`, type: "button",
        dataset: { status: k },
        onclick: async () => { try { await api.setStatus(id, k); await refreshAdmin(); toast(`Status: ${label}`); } catch (err) { toast(err.message); } } },
        label));
    const del = h("button", { class: "btn btn-small btn-danger", type: "button", onclick: async () => {
      if (!confirm(`Bewerbung von ${a.mc_name} endgültig löschen?`)) return;
      try { await api.deleteApp(id); adminState.selected = null; box.replaceChildren(h("p", { class: "muted" }, "Gelöscht.")); await refreshAdmin(); }
      catch (err) { toast(err.message); }
    } }, "Löschen");

    box.replaceChildren(
      h("div", { class: "detail-head" },
        h("div", {},
          h("h2", {}, a.mc_name),
          h("div", { class: "contact" },
            a.discord ? h("span", {}, "Discord: ", h("b", {}, a.discord)) : null,
            a.email ? h("span", {}, "E-Mail: ", h("a", { href: `mailto:${a.email}` }, a.email)) : null,
            h("span", {}, "Eingegangen: ", fmtTime(a.created_at)))),
        h("div", { class: "status-actions" }, ...statusBtns, del)),
      answers,
      h("div", { class: "admin-chat" }, msgBox, form));
  }
  // Status-Knopf hervorheben
  $$("#admin-detail [data-status]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.status === a.status));
  $$("#admin-detail [data-status]").forEach((b) => (b.style.outline = b.dataset.status === a.status ? "3px solid var(--gold)" : ""));
  renderMessages($("#admin-messages"), messages, "admin", {
    me: "Team", them: a.mc_name, empty: "Noch keine Nachrichten.",
  });
}

main();
