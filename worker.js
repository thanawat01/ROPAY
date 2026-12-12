/* RO Pay — Worker
   · เสิร์ฟไฟล์เกมจาก R2 bucket (ซ่อน .html) — ไม่ยุ่งกับข้อมูลผู้เล่น
   · ห้องเล่นหลายคน (Durable Object ต่อแผนที่ / ต่อเซิร์ฟเวอร์)
   · บัญชีผู้เล่น + เซฟตัวละคร + ระบบ GM (บล็อก ID/เครื่อง/IP · ตรวจจับโกง · ย้อนข้อมูล)
     เก็บใน Durable Object ห้อง "__gm" (คนละที่กับไฟล์เกมใน R2) */
import { DurableObject } from "cloudflare:workers";

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const ip = req.headers.get("CF-Connecting-IP") || "";

    // ---- เล่นหลายคน: wss://…/ws?map=prontera&a=<ID>&d=<เครื่อง> ----
    if (url.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      const map = (url.searchParams.get("map") || "lobby").slice(0, 40);
      const acc = (url.searchParams.get("a") || "").slice(0, 24), dev = (url.searchParams.get("d") || "").slice(0, 40);
      if (acc && (await banOf(env, acc, dev, ip))) return new Response("Banned", { status: 403 });   // ถูกบล็อก = เข้าห้องไม่ได้
      return env.ROOM.get(env.ROOM.idFromName(map)).fetch(req);
    }

    // ---- บัญชีผู้เล่น: สมัคร / ล็อกอิน / เซฟ / สร้าง-ลบตัวละคร ----
    if (url.pathname === "/acc") {
      if (req.method === "OPTIONS") return json({});
      if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
      const body = await req.text(); if (body.length > 400000) return json({ ok: false, error: "ข้อมูลใหญ่เกินไป" }, 413);
      const r = await gmRoom(env).fetch("https://gm/acc", { method: "POST", body, headers: { "x-ip": ip } });
      const out = await r.json();
      if (out._kick) { await kickAll(env, out._kick); delete out._kick; }
      return json(out);
    }

    // ---- ระบบ GM ----
    if (url.pathname === "/gm/check") {
      const b = await banOf(env, url.searchParams.get("id") || "", url.searchParams.get("d") || "", ip);
      return json(b ? { ban: true, until: b.until, reason: b.reason } : { ban: false });
    }
    if (url.pathname === "/gm/api") {
      if (req.method === "OPTIONS") return json({});
      if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
      let d; try { d = await req.json(); } catch (e) { return json({ ok: false, error: "bad json" }, 400); }
      if (!d || d.k !== gmKey(env)) return json({ ok: false, error: "รหัส GM ไม่ถูกต้อง" }, 403);
      const r = await gmRoom(env).fetch("https://gm/api", { method: "POST", body: JSON.stringify(d) });
      const out = await r.json();
      if (out._kick) { await kickAll(env, out._kick, d.srv); delete out._kick; }   // เตะออกจากทุกเซิร์ฟเวอร์ทันที
      return json(out);
    }

    // ---- จำนวนคนออนไลน์แต่ละเซิร์ฟเวอร์ (หน้า Select Service): /online?s=Chaos,Loki,... ----
    if (url.pathname === "/online") {
      const names = (url.searchParams.get("s") || "").split(",").map(x => x.trim()).filter(x => /^[A-Za-z0-9_]{1,20}$/.test(x)).slice(0, 12);
      const out = {};
      await Promise.all(names.map(async n => {
        try { const r = await env.ROOM.get(env.ROOM.idFromName("__all:" + n)).fetch("https://room/count"); out[n] = (await r.json()).n; } catch (e) { out[n] = 0; }
      }));
      return json(out);
    }

    // ---- ไฟล์เกม ----
    // เบราว์เซอร์ที่ยังจำหน้าแรกเวอร์ชันเก่า (Worker รุ่นแรกให้เก็บไว้ 1 วัน): สั่งล้างแคช HTTP ของเว็บนี้ครั้งเดียว
    const fresh = /(?:^|;\s*)rpv=3(?:;|$)/.test(req.headers.get("cookie") || "");
    const res = await serve(req, env, url);
    if (fresh || req.method !== "GET") return res;
    const out = new Response(res.body, res);
    out.headers.append("Set-Cookie", "rpv=3; Max-Age=31536000; Path=/; Secure; SameSite=Lax");
    out.headers.set("Clear-Site-Data", '"cache"');
    return out;
  },
};

const SERVERS = ["Chaos", "Loki", "Iris", "Fenrir", "Lydia", "Sarah"];
// รหัส GM: ตั้งเป็น Secret ชื่อ GM_KEY ในหน้า Worker ได้ (ถ้าไม่ตั้ง = รหัสชั่วคราวเดียวกับหน้า Login)
const gmKey = env => env.GM_KEY || "P@ssw0rd";
const gmRoom = env => env.ROOM.get(env.ROOM.idFromName("__gm"));
const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" } });
async function banOf(env, id, dev, ip) {
  id = String(id || "").trim().toLowerCase(); if (id.length > 24) return null;
  try {
    const q = new URLSearchParams({ id, d: String(dev || "").slice(0, 40), ip: String(ip || "") });
    const r = await gmRoom(env).fetch("https://gm/check?" + q); const j = await r.json(); return j.ban ? j : null;
  } catch (e) { return null; }
}
async function kickAll(env, k, srv) {
  const list = (Array.isArray(srv) ? srv : SERVERS).filter(x => /^[A-Za-z0-9_]{1,20}$/.test(x)).slice(0, 12);
  const msg = JSON.stringify(k);
  await Promise.all(list.map(n => env.ROOM.get(env.ROOM.idFromName("__all:" + n)).fetch("https://room/kick", { method: "POST", body: msg }).catch(() => { })));
}

async function serve(req, env, url) {
  {
    let path = decodeURIComponent(url.pathname);
    if (path.endsWith(".html")) {
      let clean = path.slice(0, -5);
      if (clean === "/index" || clean === "/ro-pay") clean = "/";
      return Response.redirect(url.origin + clean + url.search, 301);
    }
    let key = path.slice(1);
    if (key === "") key = "loader.html";                              // หน้าแรก = หน้าโหลดเกม (มีแถบความคืบหน้า)
    else if (key === "play") key = "ro-pay.html";                     // ตัวเกม
    else if (!/\.[a-z0-9]+$/i.test(key)) key += ".html";

    // HEAD = เช็กเวอร์ชันไฟล์ (หน้าโหลดใช้ดูว่าเกมในเครื่องยังใหม่อยู่ไหม) ไม่ต้องอ่านไฟล์ทั้งก้อน
    if (req.method === "HEAD") {
      let hd = await env.BUCKET.head(key);
      if (!hd && key === "loader.html") hd = await env.BUCKET.head(key = "ro-pay.html");
      if (!hd) return new Response(null, { status: 404 });
      const h = new Headers(); hd.writeHttpMetadata(h); h.set("etag", hd.httpEtag); h.set("x-size", String(hd.size));
      return new Response(null, { headers: h });
    }
    let obj = await env.BUCKET.get(key, { onlyIf: req.headers });   // มี If-None-Match ตรง = ไม่ต้องโหลดใหม่ (304)
    if (!obj && key === "loader.html") obj = await env.BUCKET.get(key = "ro-pay.html", { onlyIf: req.headers });   // ยังไม่ได้อัปหน้าโหลด
    if (!obj) return new Response("Not found", { status: 404 });
    const h = new Headers();
    obj.writeHttpMetadata(h);
    h.set("etag", obj.httpEtag);
    h.set("x-size", String(obj.size));
    h.set("access-control-expose-headers", "etag, x-size");
    if (!("body" in obj) || !obj.body) return new Response(null, { status: 304, headers: h });
    h.set("cache-control", key.endsWith(".html") ? "no-cache" : "public, max-age=86400");
    if (key.endsWith(".html")) h.set("content-type", "text/html; charset=utf-8");
    if (key.endsWith(".js")) h.set("content-type", "application/javascript");
    if (key.endsWith(".css")) h.set("content-type", "text/css");
    return new Response(obj.body, { headers: h });
  }
}

// =====================================================================
// Room = Durable Object ตัวเดียวใช้ 3 แบบ (ตามชื่อห้อง):
//   · "<เซิร์ฟ>:<แผนที่>"  ห้องแผนที่ (ส่งต่อตำแหน่ง/แชต)
//   · "__all:<เซิร์ฟ>"     ห้องรวมของเซิร์ฟเวอร์ (ใครออนไลน์ · กระซิบ · เพื่อน · คำสั่งเตะ)
//   · "__gm"               ฐานข้อมูลบัญชีผู้เล่น + ระบบ GM (ไม่มีคนต่อ WebSocket)
// =====================================================================
const PACKS = [[100, 35], [500, 165], [1000, 320], [3000, 950], [5000, 1550], [10000, 3000]];   // [Cash, บาท]
// QR พร้อมเพย์ (มาตรฐาน EMVCo ของ ธปท.) · id = เบอร์มือถือ 10 หลัก / เลขบัตร ปชช.-นิติบุคคล 13 หลัก / e-Wallet 15 หลัก
// Bill Payment (Ref1/Ref2) — ใช้ได้เมื่อมี Biller ID 15 หลักจากธนาคาร (บัญชีร้านค้า/นิติบุคคล) ตั้งเป็น PROMPTPAY_BILLER
function billPayload(biller, ref1, ref2, amount) {
  const f = (t, v) => t + String(v.length).padStart(2, "0") + v, R = x => String(x || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20);
  let p = f("00", "01") + f("01", "12") + f("30", f("00", "A000000677010112") + f("01", String(biller).replace(/\D/g, "")) + f("02", R(ref1)) + (R(ref2) ? f("03", R(ref2)) : "")) + f("53", "764") + f("54", amount.toFixed(2)) + f("58", "TH") + "6304";
  let c = 0xFFFF; for (let i = 0; i < p.length; i++) { c ^= p.charCodeAt(i) << 8; for (let j = 0; j < 8; j++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF; }
  return p + c.toString(16).toUpperCase().padStart(4, "0");
}
function ppPayload(id, amount) {
  id = String(id).replace(/\D/g, ""); const f = (t, v) => t + String(v.length).padStart(2, "0") + v;
  const acc = id.length >= 15 ? f("03", id) : id.length >= 13 ? f("02", id) : f("01", ("0000000000000" + id.replace(/^0/, "66")).slice(-13));
  let p = f("00", "01") + f("01", "12") + f("29", f("00", "A000000677010111") + acc) + f("53", "764") + f("54", amount.toFixed(2)) + f("58", "TH") + "6304";
  let c = 0xFFFF; for (let i = 0; i < p.length; i++) { c ^= p.charCodeAt(i) << 8; for (let j = 0; j < 8; j++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF; }
  return p + c.toString(16).toUpperCase().padStart(4, "0");
}
const ID_RE = /^[A-Za-z0-9_]{4,23}$/, SRV_RE = /^[A-Za-z0-9_]{1,20}$/;
const SNAP_EVERY = 10 * 60000, SNAP_KEEP = 10, MAX_CHAR = 120000;
const nextBackup = () => { const d = new Date(); d.setUTCHours(21, 0, 0, 0); if (d <= Date.now()) d.setUTCDate(d.getUTCDate() + 1); return d.getTime(); };   // 04:00 เวลาไทย
const nameErr = n => { n = String(n || "");
  if (n.length < 4 || n.length > 23) return "ชื่อตัวละครต้องยาว 4–23 ตัวอักษร";
  if (/[<>"'\\%]/.test(n) || n !== n.trim() || /\s{2,}/.test(n)) return "ชื่อมีตัวอักษรที่ใช้ไม่ได้";
  if (/^(gm|admin|server|system)\b|^gm_/i.test(n)) return "ชื่อนี้สงวนไว้สำหรับทีมงาน";
  return ""; };
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = buf => [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, "0")).join("");
const rnd = n => hex(crypto.getRandomValues(new Uint8Array(n)));

export class Room extends DurableObject {
  async fetch(req) {
    const url = new URL(req.url), path = url.pathname;
    if (path === "/count") return Response.json({ n: this.ctx.getWebSockets().length - this.ctx.getWebSockets("obs").length });   // ไม่นับช่องดูของ GM
    if (path === "/check") return Response.json(await this.banCheck(url.searchParams.get("id"), url.searchParams.get("d"), url.searchParams.get("ip")) || { ban: false });
    if (path === "/api") return Response.json(await this.gmApi(await req.json()));
    if (path === "/acc") { let d; try { d = JSON.parse(await req.text()); } catch (e) { return Response.json({ ok: false, error: "bad json" }); }
      try { return Response.json(await this.accApi(d || {}, req.headers.get("x-ip") || "")); } catch (e) { return Response.json({ ok: false, error: "เซิร์ฟเวอร์ผิดพลาด: " + e.message }); } }
    if (path === "/kick") {                               // จาก Worker เท่านั้น (ผู้เล่นส่ง t:"kick" เองไม่ได้)
      const d = await req.json(); this.broadcast(null, JSON.stringify({ t: "kick", id: "server", n: "server", ...d }));
      return Response.json({ ok: true });
    }
    // ห้องรวมของเซิร์ฟเวอร์ (__all:ชื่อเซิร์ฟ) รับได้ 300 คน = เซิร์ฟเต็ม · ห้องแผนที่รับได้ 100
    const cap = (url.searchParams.get("map") || "").startsWith("__all:") ? 300 : 100;
    // GM เฝ้าดูทุกเซิร์ฟเวอร์ (obs=1 + รหัส GM): ไม่นับเป็นผู้เล่น · ไม่ติดจำนวนเต็ม
    const obs = url.searchParams.get("obs") === "1";
    if (obs && url.searchParams.get("k") !== (this.env.GM_KEY || "P@ssw0rd")) return new Response("Forbidden", { status: 403 });
    if (!obs && this.ctx.getWebSockets().length - this.ctx.getWebSockets("obs").length >= cap) return new Response("Room full", { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, obs ? ["obs"] : []);
    // ค่าที่ใช้ร่วมกันทั้งเซิร์ฟเวอร์ (เช่น % จำนวนมอนสเตอร์) — ส่งให้คนที่เพิ่งเข้ามา
    const cfg = await this.ctx.storage.get("cfg");
    if (cfg) try { server.send(JSON.stringify({ t: "cfg", id: "server", n: "server", ...cfg })); } catch (e) { }
    return new Response(null, { status: 101, webSocket: client });
  }

  // ======================= บล็อก (ID / เครื่อง / IP) =======================
  async live(k) {                                         // อ่านรายการบล็อก · หมดเวลาแล้ว = ลบทิ้ง
    const b = await this.ctx.storage.get(k); if (!b) return null;
    if (b.until && b.until < Date.now()) { await this.ctx.storage.delete(k); return null; }
    return b;
  }
  async banCheck(id, dev, ip) {
    id = String(id || "").trim().toLowerCase();
    let b = id && await this.live("b:" + id);
    if (!b && dev) { const x = await this.live("bd:" + dev); if (x) b = await this.live("b:" + x.id) || x; }
    if (!b && ip) { const x = await this.live("bi:" + ip); if (x) b = await this.live("b:" + x.id) || x; }
    return b ? { ban: true, id: b.id, until: b.until, reason: b.reason || "" } : null;
  }

  // ======================= บัญชีผู้เล่น =======================
  async secret() {
    if (!this._hk) this._hk = await crypto.subtle.importKey("raw", new TextEncoder().encode(this.env.TOKEN_SECRET || ("ropay-tok:" + (this.env.GM_KEY || "P@ssw0rd"))), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return this._hk;
  }
  async token(id) {
    const p = id + "." + (Date.now() + 7 * 864e5);
    return p + "." + b64u(await crypto.subtle.sign("HMAC", await this.secret(), new TextEncoder().encode(p)));
  }
  async tokenId(t) {
    const m = String(t || "").match(/^([a-z0-9_]{4,23})\.(\d+)\.([A-Za-z0-9_-]+)$/); if (!m || +m[2] < Date.now()) return null;
    const sig = b64u(await crypto.subtle.sign("HMAC", await this.secret(), new TextEncoder().encode(m[1] + "." + m[2])));
    return sig === m[3] ? m[1] : null;
  }
  async pwHash(ph, salt) {                                // ph = รหัสที่เครื่องผู้เล่น hash มาแล้ว → hash ซ้ำอีกชั้นพร้อม salt
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(ph)), "PBKDF2", false, ["deriveBits"]);
    return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 2000 }, k, 256));
  }
  async loadAcc(idl, meta) {
    const srv = {};
    for (const [k, c] of await this.ctx.storage.list({ prefix: "c:" + idl + ":" })) {
      const [, , s, slot] = k.split(":"); (srv[s] || (srv[s] = { chars: [], storage: [] })).chars[+slot] = c;
    }
    for (const [k, st] of await this.ctx.storage.list({ prefix: "s:" + idl + ":" })) { const s = k.split(":")[2]; (srv[s] || (srv[s] = { chars: [], storage: [] })).storage = st; }
    for (const s in srv) for (let i = 0; i < srv[s].chars.length; i++) if (!srv[s].chars[i]) srv[s].chars[i] = null;
    return { id: meta.id, srv, cash: meta.cash || 0, bank: meta.bank || 0, friends: meta.friends || {}, created: meta.created };
  }
  // ดัชนีย่อของตัวละคร (สำหรับรายชื่อผู้เล่นทั้งหมดใน GM Tool — ไม่ต้องอ่านข้อมูลตัวละครเต็ม)
  async idxPut(idl, s, slot, c) { const st = c.stats || {}; await this.ctx.storage.put(`i:${idl}:${s}:${slot}`, { name: c.name, srv: s, job: st.job, lv: st.baseLv | 0, jl: st.jobLv | 0, zeny: +c.zeny || 0, map: c.map || "", t: c._t || 0 }); }
  async flag(f) { const L = (await this.ctx.storage.get("flags")) || []; L.unshift({ at: Date.now(), ...f }); await this.ctx.storage.put("flags", L.slice(0, 300)); }
  async log(t, by) { const L = (await this.ctx.storage.get("log")) || []; L.unshift({ t, at: Date.now(), by: by || "GM" }); await this.ctx.storage.put("log", L.slice(0, 200)); }
  touch(meta, dev, ip) {
    const add = (L, v, n) => { L = (L || []).filter(x => x !== v); if (v) L.unshift(v); return L.slice(0, n); };
    meta.last = Date.now(); meta.devs = add(meta.devs, dev, 10); meta.ips = add(meta.ips, ip, 10);
  }
  async uniqueName(name, idl, s, slot) {
    let n = String(name || "").slice(0, 23), i = 1;
    while (true) { const o = await this.ctx.storage.get("n:" + n.toLowerCase()); if (!o || (o.id === idl && o.srv === s && o.slot === slot)) return n; n = String(name).slice(0, 20) + "_" + (++i); }
  }

  // ======================= สำรองข้อมูลผู้เล่นอัตโนมัติ (ลง R2 bucket "ropay-backup" แบบส่วนตัว) =======================
  // ทุกวันตี 4 (เวลาไทย) + กดสำรองเองได้ใน GM Tool · เก็บ 40 ไฟล์ล่าสุด · ใช้กู้บัญชีที่เสียหายได้
  async ensureAlarm() {
    if (this._alarmOk) return; this._alarmOk = true;
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(nextBackup());
  }
  async alarm() {
    try { await this.backup("auto"); }
    finally { await this.ctx.storage.setAlarm(nextBackup()); }
  }
  async backup(kind, by) {
    if (!this.env.BACKUP) return { ok: false, error: "ยังไม่ได้ผูก bucket สำรองข้อมูล (BACKUP) ใน wrangler.toml" };
    const keys = {}; let n = 0;
    for (const [k, v] of await this.ctx.storage.list()) if (!/^(ri:|idx_ok$|cfg$)/.test(k)) { keys[k] = v; if (k.startsWith("a:")) n++; }
    const name = `ropay-${new Date().toISOString().replace(/[:.]/g, "-")}-${kind}.json`, body = JSON.stringify({ v: 1, at: Date.now(), keys });
    await this.env.BACKUP.put(name, body, { httpMetadata: { contentType: "application/json" } });
    const L = (await this.env.BACKUP.list({ prefix: "ropay-" })).objects.sort((a, b) => b.uploaded - a.uploaded);
    for (const o of L.slice(40)) await this.env.BACKUP.delete(o.key);
    if (kind !== "auto") await this.log(`สำรองข้อมูล (${n} บัญชี · ${(body.length / 1024).toFixed(0)} KB)`, by);
    return { ok: true, name, size: body.length, accounts: n };
  }
  async accApi(d, ip) {
    await this.ensureAlarm();
    const op = d.op, dev = String(d.dev || "").slice(0, 40);
    // ---------- เช็กชื่อตัวละครซ้ำ (ทั้งเกม ทุกเซิร์ฟเวอร์) ----------
    if (op === "checkname") {
      const e = nameErr(d.name); if (e) return { ok: true, free: false, error: e };
      const o = await this.ctx.storage.get("n:" + String(d.name).toLowerCase());
      return { ok: true, free: !o, error: o ? `ชื่อ "${d.name}" มีผู้เล่นอื่นใช้แล้ว` : "" };
    }
    // ---------- สมัคร / ล็อกอิน ----------
    if (op === "login" || op === "register") {
      const id = String(d.id || "").trim(), idl = id.toLowerCase();
      if (!ID_RE.test(id)) return { ok: false, error: "ID ต้องเป็น a-z, 0-9, _ ยาว 4–23 ตัว" };
      if (!/^[0-9a-fh]{8,64}$/.test(String(d.ph || ""))) return { ok: false, error: "รหัสผ่านไม่ถูกต้อง" };
      const ban = await this.banCheck(idl, dev, ip); if (ban) return { ok: false, ban };
      let meta = await this.ctx.storage.get("a:" + idl), renamed = [];
      if (op === "login") {
        if (!meta) return { ok: false, code: "noacc" };
        if (await this.pwHash(d.ph, meta.salt) !== meta.ph) return { ok: false, error: "Password ไม่ถูกต้อง" };
        if (d.web) return { ok: true, token: await this.token(idl), id: meta.id };   // หน้าเว็บ (เติม Cash / Item Mall): ไม่ต้องโหลดตัวละครทั้งหมด
      } else {
        if (meta) return { ok: false, error: `ID "${id}" มีผู้ใช้แล้ว` };
        const day = new Date().toISOString().slice(0, 10), rk = "ri:" + ip, rl = (await this.ctx.storage.get(rk)) || {};
        if (ip && rl.day === day && rl.n >= 10) return { ok: false, error: "สมัครจากเครือข่ายนี้เกินกำหนดวันนี้แล้ว (10 บัญชี/วัน)" };
        if (ip) await this.ctx.storage.put(rk, { day, n: rl.day === day ? rl.n + 1 : 1 });
        const salt = rnd(12);
        meta = { id, salt, ph: await this.pwHash(d.ph, salt), created: Date.now(), cash: 0, bank: 0, friends: {} };
        // ย้ายข้อมูลจากเครื่อง (บัญชีเดิมก่อนมีเซิร์ฟเวอร์) — ชื่อตัวละครซ้ำกับคนอื่นจะต่อท้ายด้วย _2, _3 …
        const D = d.data && typeof d.data === "object" ? d.data : null;
        if (D) {                                          // ชื่อตัวละครซ้ำกับผู้เล่นอื่น → ให้ผู้เล่นตั้งชื่อใหม่ก่อน (ยังไม่สร้างบัญชี)
          const seen = new Set(), dup = [];
          for (const s of Object.keys(D.srv || {})) for (const c of (D.srv[s] || {}).chars || []) {
            if (!c || !c.name) continue; const k = String(c.name).toLowerCase();
            if (seen.has(k) || nameErr(c.name) || await this.ctx.storage.get("n:" + k)) dup.push(c.name); seen.add(k);
          }
          if (dup.length) return { ok: false, code: "dupnames", names: dup };
        }
        if (D) {
          meta.cash = Math.max(0, Math.min(1e9, +D.cash || 0)); meta.bank = Math.max(0, Math.min(2147483647, +D.bank || 0));
          if (D.friends && typeof D.friends === "object" && JSON.stringify(D.friends).length < 20000) meta.friends = D.friends;
          for (const s of Object.keys(D.srv || {}).filter(x => SRV_RE.test(x)).slice(0, 12)) {
            const S = D.srv[s] || {};
            for (let slot = 0; slot < Math.min(15, (S.chars || []).length); slot++) {
              const c = S.chars[slot]; if (!c || typeof c !== "object" || !c.name || JSON.stringify(c).length > MAX_CHAR) continue;
              const nn = await this.uniqueName(c.name, idl, s, slot); if (nn !== c.name) renamed.push(`${c.name} → ${nn}`);
              c.name = nn; c._v = 1; c._t = Date.now();
              await this.ctx.storage.put("c:" + idl + ":" + s + ":" + slot, c); await this.ctx.storage.put("n:" + nn.toLowerCase(), { id: idl, srv: s, slot }); await this.idxPut(idl, s, slot, c);
            }
            if (Array.isArray(S.storage) && JSON.stringify(S.storage).length < MAX_CHAR) await this.ctx.storage.put("s:" + idl + ":" + s, S.storage.slice(0, 1000));
          }
        }
      }
      this.touch(meta, dev, ip); await this.ctx.storage.put("a:" + idl, meta);
      return { ok: true, token: await this.token(idl), acc: await this.loadAcc(idl, meta), renamed };
    }
    // ---------- ต้องล็อกอินแล้ว ----------
    const idl = await this.tokenId(d.t); if (!idl) return { ok: false, relogin: true, error: "หมดเวลาเชื่อมต่อ กรุณาล็อกอินใหม่" };
    const meta = await this.ctx.storage.get("a:" + idl); if (!meta) return { ok: false, relogin: true, error: "ไม่พบบัญชี" };
    const ban = await this.live("b:" + idl); if (ban) return { ok: false, ban: { ban: true, until: ban.until, reason: ban.reason } };
    const shop = await this.shopApi(op, d, idl, meta); if (shop) return shop;
    const s = String(d.srv || ""), slot = d.slot | 0;
    if (!SRV_RE.test(s) || slot < 0 || slot > 14) return { ok: false, error: "ข้อมูลไม่ถูกต้อง" };
    if (op === "mail_take") {                             // ของจาก Item Mall บนเว็บ → กล่องจดหมาย (RODEX) ของตัวละครนี้
      const L = (await this.ctx.storage.get("m:" + idl)) || [], mine = L.filter(m => m.srv === s && m.slot === slot);
      if (mine.length) await this.ctx.storage.put("m:" + idl, L.filter(m => !(m.srv === s && m.slot === slot)));
      return { ok: true, mail: mine, cash: meta.cash || 0 };
    }
    const ck = "c:" + idl + ":" + s + ":" + slot;
    if (op === "mkchar") {
      const c = d.c; if (!c || typeof c !== "object" || JSON.stringify(c).length > MAX_CHAR) return { ok: false, error: "ข้อมูลตัวละครไม่ถูกต้อง" };
      if (await this.ctx.storage.get(ck)) return { ok: false, error: "ช่องนี้มีตัวละครแล้ว" };
      const name = String(c.name || ""), ne = nameErr(name); if (ne) return { ok: false, error: ne };
      if (await this.ctx.storage.get("n:" + name.toLowerCase())) return { ok: false, error: `ชื่อ "${name}" ถูกใช้แล้ว` };
      const st = c.stats || {};
      if (!meta.gm && ((st.baseLv | 0) > 1 || (st.jobLv | 0) > 1 || (c.zeny | 0) > 0 || (c.items || []).length > 5))
        { await this.flag({ id: idl, ch: name, srv: s, t: "สร้างตัวละครที่เลเวล/ของเกินค่าเริ่มต้น", rej: true }); return { ok: false, error: "ข้อมูลตัวละครใหม่ไม่ถูกต้อง" }; }
      c._v = 1; c._t = Date.now(); await this.ctx.storage.put(ck, c); await this.ctx.storage.put("n:" + name.toLowerCase(), { id: idl, srv: s, slot }); await this.idxPut(idl, s, slot, c);
      return { ok: true, v: 1 };
    }
    if (op === "delchar") {
      const c = await this.ctx.storage.get(ck); if (!c) return { ok: true };
      await this.ctx.storage.delete(ck); await this.ctx.storage.delete("n:" + String(c.name).toLowerCase()); await this.ctx.storage.delete("i" + ck.slice(1));
      for (const k of (await this.ctx.storage.list({ prefix: "h:" + ck.slice(2) + ":" })).keys()) await this.ctx.storage.delete(k);
      return { ok: true };
    }
    if (op === "save") {
      const p = await this.ctx.storage.get(ck), c = d.c;
      if (!p) return { ok: false, error: "ไม่พบตัวละครบนเซิร์ฟเวอร์" };
      if (!c || typeof c !== "object") return { ok: false, error: "ข้อมูลไม่ถูกต้อง" };
      if ((d.v | 0) !== (p._v | 0)) return { ok: false, stale: true, error: "ตัวละครนี้ถูกเปิดจากที่อื่น หรือ GM แก้ไขข้อมูล — กรุณาล็อกอินใหม่" };
      const size = JSON.stringify(c).length;
      const chk = meta.gm ? { rej: [], soft: [] } : this.cheatCheck(p, c, size, d);
      if (chk.rej.length) { await this.flag({ id: idl, ch: p.name, srv: s, slot, t: chk.rej.concat(chk.soft).join(" · "), rej: true }); return { ok: false, cheat: true, error: "พบข้อมูลผิดปกติ: " + chk.rej.join(", ") + "\nระบบไม่บันทึกข้อมูลนี้ และแจ้ง GM ตรวจสอบแล้ว" }; }
      if (chk.soft.length) await this.flag({ id: idl, ch: p.name, srv: s, slot, t: chk.soft.join(" · "), rej: false });
      // เก็บสำเนาย้อนหลัง (สำหรับ GM ย้อนข้อมูล) ทุก ~10 นาที เก็บไว้ 10 ชุดล่าสุด
      const hk = "h:" + ck.slice(2) + ":", hs = await this.ctx.storage.list({ prefix: hk });
      const lastT = hs.size ? Math.max(...[...hs.keys()].map(k => +k.slice(hk.length))) : 0;
      if (Date.now() - lastT > SNAP_EVERY) {
        await this.ctx.storage.put(hk + Date.now(), p);
        const ks = [...hs.keys()].sort((a, b) => +a.slice(hk.length) - +b.slice(hk.length));
        for (const k of ks.slice(0, Math.max(0, ks.length + 1 - SNAP_KEEP))) await this.ctx.storage.delete(k);
      }
      c.name = p.name; c._v = (p._v | 0) + 1; c._t = Date.now(); await this.ctx.storage.put(ck, c); await this.idxPut(idl, s, slot, c);
      if (Array.isArray(d.st) && JSON.stringify(d.st).length < MAX_CHAR) await this.ctx.storage.put("s:" + idl + ":" + s, d.st.slice(0, 1000));
      // Cash ไม่รับค่าจากเครื่องผู้เล่นแล้ว — เปลี่ยนได้เฉพาะผ่านเซิร์ฟเวอร์ (spend / เติมเงินที่ GM อนุมัติ / mall_buy)
      if (d.bank != null) meta.bank = Math.max(0, Math.min(2147483647, +d.bank || 0));
      if (d.friends && typeof d.friends === "object" && JSON.stringify(d.friends).length < 20000) meta.friends = d.friends;
      this.touch(meta, dev, ip); await this.ctx.storage.put("a:" + idl, meta);
      return { ok: true, v: c._v, soft: chk.soft.length ? 1 : 0 };
    }
    return { ok: false, error: "ไม่รู้จักคำสั่ง" };
  }
  // ======================= Cash: เติมเงิน (QR พร้อมเพย์ + GM อนุมัติ) / Item Mall บนเว็บ / ซื้อใน Cash Shop ของเกม =======================
  async mall() {                                          // รายการสินค้า + ราคา (ไฟล์ mall.json ใน bucket "ropay" — อัปพร้อมไฟล์เกม)
    if (this._mall && Date.now() - this._mallT < 300000) return this._mall;
    try { const f = await this.env.BUCKET.get("mall.json"); if (f) { const j = await f.json(); const P = {}; for (const t of j.tabs || []) for (const [id, p] of t[2] || []) if (p > 0) P[id] = p; this._mall = { P, packs: j.packs || PACKS }; this._mallT = Date.now(); } } catch (e) { }
    return this._mall || { P: {}, packs: PACKS };
  }
  qrOf(o) { const E = this.env; return E.PROMPTPAY_BILLER ? billPayload(E.PROMPTPAY_BILLER, o.oid, o.id, o.baht) : E.PROMPTPAY_ID ? ppPayload(E.PROMPTPAY_ID, o.baht) : ""; }
  // ตรวจสลิปอัตโนมัติด้วย EasySlip (ตั้ง EASYSLIP_KEY) · ผ่าน = อนุมัติเอง · ไม่ผ่าน = ส่งให้ GM ตรวจ
  async autoCheck(o, img) {
    const E = this.env; if (!E.EASYSLIP_KEY) return { ok: false, why: "" };
    let j; try {
      const r = await fetch("https://api.easyslip.com/v2/verify/bank", { method: "POST", headers: { "Authorization": "Bearer " + E.EASYSLIP_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ base64: img, matchAmount: o.baht, matchAccount: E.EASYSLIP_MATCH_ACCOUNT !== "0", checkDuplicate: true, remark: "ropay " + o.oid }) });
      j = await r.json();
    } catch (e) { return { ok: false, why: "ต่อระบบตรวจสลิปไม่ได้" }; }
    if (!j || !j.success || !j.data) return { ok: false, why: (j && j.error && (j.error.code + " " + (j.error.message || ""))) || "ตรวจสลิปไม่ผ่าน" };
    const D = j.data, raw = D.rawSlip || {}, amt = +((raw.amount || {}).amount), tr = String(raw.transRef || "");
    if (D.isDuplicate) return { ok: false, why: "สลิปนี้เคยใช้แล้ว", tr };
    if (tr && await this.ctx.storage.get("tr:" + tr)) return { ok: false, why: "สลิปนี้เคยใช้กับรายการอื่นแล้ว", tr };
    if (!(Math.abs(amt - o.baht) < 0.005) || D.isAmountMatched === false) return { ok: false, why: `ยอดในสลิป ${amt} ไม่ตรงกับ ${o.baht.toFixed(2)}`, tr };
    if (E.EASYSLIP_MATCH_ACCOUNT !== "0" && !D.matchedAccount) return { ok: false, why: "บัญชีผู้รับในสลิปไม่ตรงกับบัญชีร้าน", tr };
    return { ok: true, tr, amt };
  }
  async hist(idl, h) { const k = "p:" + idl, L = (await this.ctx.storage.get(k)) || []; L.unshift({ at: Date.now(), ...h }); await this.ctx.storage.put(k, L.slice(0, 60)); }
  async shopApi(op, d, idl, meta) {
    const cash = () => meta.cash || 0;
    if (op === "cash") return { ok: true, cash: cash() };
    if (op === "spend") {                                 // ซื้อใน Cash Shop ของเกม: หัก Cash ที่เซิร์ฟเวอร์ก่อน แล้วเกมค่อยให้ของ
      const n = Math.round(+d.n || 0); if (n <= 0 || n > 1e7) return { ok: false, error: "จำนวนไม่ถูกต้อง" };
      if (cash() < n) return { ok: false, error: `Cash ไม่พอ (มี ${cash().toLocaleString()})`, cash: cash() };
      meta.cash = cash() - n; await this.ctx.storage.put("a:" + idl, meta);
      await this.hist(idl, { t: "game", n: -n, what: String(d.what || "").slice(0, 120) });
      return { ok: true, cash: meta.cash };
    }
    if (op === "webinfo") {                               // หน้าเว็บ: ยอด Cash + รายชื่อตัวละคร + ประวัติ
      const chars = [];
      for (const [k, x] of await this.ctx.storage.list({ prefix: "i:" + idl + ":" })) { const [, , s, slot] = k.split(":"); chars.push({ srv: s, slot: +slot, name: x.name, job: x.job, lv: x.lv }); }
      const ol = []; for (const oid of (await this.ctx.storage.get("ou:" + idl)) || []) { const o = await this.ctx.storage.get("o:" + oid); if (o) ol.push(o); }
      return { ok: true, id: meta.id, cash: cash(), chars, orders: ol, hist: (await this.ctx.storage.get("p:" + idl)) || [], self: this.env.TOPUP_SELF === "1", pp: !!(this.env.PROMPTPAY_ID || this.env.PROMPTPAY_BILLER), ppName: this.env.PROMPTPAY_NAME || "", packs: (await this.mall()).packs };
    }
    if (op === "topup_new") {
      if (!this.env.PROMPTPAY_ID && !this.env.PROMPTPAY_BILLER) return { ok: false, error: "ยังไม่เปิดรับเติมเงิน (GM ยังไม่ได้ตั้งค่าพร้อมเพย์)" };
      const pk = (await this.mall()).packs.find(p => p[0] === (d.cash | 0)); if (!pk) return { ok: false, error: "ไม่มีแพ็กเกจนี้" };
      const ou = (await this.ctx.storage.get("ou:" + idl)) || [];
      let wait = 0; for (const oid of ou) { const o = await this.ctx.storage.get("o:" + oid); if (o && (o.st === "wait" || o.st === "review")) wait++; }
      if (wait >= 3) return { ok: false, error: "มีรายการรอตรวจสอบอยู่ 3 รายการแล้ว — รอ GM อนุมัติก่อน" };
      const oid = new Date().toISOString().replace(/\D/g, "").slice(2, 14) + rnd(2), sat = 1 + (crypto.getRandomValues(new Uint8Array(1))[0] % 99);
      const o = { oid, idl, id: meta.id, cash: pk[0], baht: Math.round(pk[1] * 100 + sat) / 100, st: "wait", at: Date.now() };
      await this.ctx.storage.put("o:" + oid, o); ou.unshift(oid); await this.ctx.storage.put("ou:" + idl, ou.slice(0, 30));
      return { ok: true, order: o, qr: this.qrOf(o), ppName: this.env.PROMPTPAY_NAME || "", ref: !!this.env.PROMPTPAY_BILLER };
    }
    if (op === "topup_qr") {
      const o = await this.ctx.storage.get("o:" + String(d.oid || "")); if (!o || o.idl !== idl) return { ok: false, error: "ไม่พบรายการ" };
      return { ok: true, qr: this.qrOf(o), ppName: this.env.PROMPTPAY_NAME || "", ref: !!this.env.PROMPTPAY_BILLER };
    }
    if (op === "topup_slip") {
      const k = "o:" + String(d.oid || ""), o = await this.ctx.storage.get(k);
      if (!o || o.idl !== idl) return { ok: false, error: "ไม่พบรายการ" };
      if (o.st !== "wait" && o.st !== "review") return { ok: false, error: "รายการนี้ปิดไปแล้ว" };
      const m = String(d.img || "").match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/); if (!m) return { ok: false, error: "ไฟล์สลิปต้องเป็นรูป JPG/PNG" };
      if (m[2].length > 1100000) return { ok: false, error: "รูปสลิปใหญ่เกินไป (ไม่เกิน ~800 KB)" };
      if (!this.env.BACKUP) return { ok: false, error: "เซิร์ฟเวอร์ยังไม่ได้ผูก bucket สำหรับเก็บสลิป" };
      await this.env.BACKUP.put("slips/" + o.oid, Uint8Array.from(atob(m[2]), c => c.charCodeAt(0)), { httpMetadata: { contentType: m[1] } });
      o.st = "review"; o.slip = Date.now();
      const ac = this.env.TOPUP_SELF === "1" ? { ok: true, tr: "", self: 1 } : await this.autoCheck(o, String(d.img));   // TOPUP_SELF=1: ผู้เล่นยืนยันเอง ไม่ต้องรอ GM
      if (ac.ok) {                                        // สลิปถูกต้อง → เติม Cash ทันที
        meta.cash = Math.min(1e9, cash() + o.cash); await this.ctx.storage.put("a:" + idl, meta);
        if (ac.tr) await this.ctx.storage.put("tr:" + ac.tr, o.oid);
        const who = ac.self ? "ผู้เล่นยืนยันเอง" : "ระบบตรวจสลิป";
        o.st = "paid"; o.by = who; o.done = Date.now(); o.tr = ac.tr; await this.ctx.storage.put(k, o);
        await this.log(`อนุมัติอัตโนมัติ (${who}): เติม ${o.cash.toLocaleString()} Cash ให้ ${o.id} (${ac.tr ? "สลิป " + ac.tr + " · " : ""}${o.baht.toFixed(2)} บาท)`, who);
        return { ok: true, order: o, auto: true, cash: meta.cash };
      }
      if (ac.why) o.auto = ac.why; if (ac.tr) o.tr = ac.tr;
      await this.ctx.storage.put(k, o);
      return { ok: true, order: o };
    }
    if (op === "topup_cancel") {
      const k = "o:" + String(d.oid || ""), o = await this.ctx.storage.get(k);
      if (!o || o.idl !== idl || o.st !== "wait") return { ok: false, error: "ยกเลิกไม่ได้" };
      o.st = "cancel"; o.done = Date.now(); await this.ctx.storage.put(k, o); return { ok: true };
    }
    if (op === "mall_buy") {                              // Item Mall บนเว็บ → ส่งของเข้า RODEX ของตัวละครที่เลือก
      const s = String(d.srv || ""), slot = d.slot | 0, ix = await this.ctx.storage.get(`i:${idl}:${s}:${slot}`);
      if (!SRV_RE.test(s) || !ix) return { ok: false, error: "ไม่พบตัวละครที่เลือก" };
      const { P } = await this.mall(), items = [];
      for (const it of Array.isArray(d.items) ? d.items.slice(0, 40) : []) { const id = +it[0] | 0, n = Math.max(1, Math.min(99, +it[1] | 0)); if (!P[id]) return { ok: false, error: `สินค้า ${id} ไม่มีขายแล้ว` }; items.push([id, n, P[id]]); }
      if (!items.length) return { ok: false, error: "ยังไม่ได้เลือกสินค้า" };
      const tot = items.reduce((a, [, n, p]) => a + n * p, 0);
      if (cash() < tot) return { ok: false, error: `Cash ไม่พอ (ต้องใช้ ${tot.toLocaleString()} · มี ${cash().toLocaleString()})`, cash: cash() };
      meta.cash = cash() - tot; await this.ctx.storage.put("a:" + idl, meta);
      const L = (await this.ctx.storage.get("m:" + idl)) || [];
      for (let i = 0; i < items.length; i += 5) L.push({ srv: s, slot, t: Date.now(), items: items.slice(i, i + 5).map(([id, n]) => [id, n]) });
      await this.ctx.storage.put("m:" + idl, L.slice(-200));
      await this.hist(idl, { t: "mall", n: -tot, to: ix.name, srv: s, items: items.map(([id, n]) => [id, n]) });
      return { ok: true, cash: meta.cash, to: ix.name };
    }
    return null;
  }
  // ตรวจจับโกง: เทียบกับเซฟครั้งก่อน · rej = ไม่ยอมบันทึก · soft = บันทึกแต่แจ้ง GM
  cheatCheck(p, c, size, d) {
    const rej = [], soft = [], S = c.stats || {}, PS = p.stats || {};
    const min = Math.max(0.25, (Date.now() - (p._t || Date.now())) / 60000);
    if (size > MAX_CHAR) rej.push("ข้อมูลตัวละครใหญ่ผิดปกติ");
    if (c.name !== p.name) rej.push("เปลี่ยนชื่อตัวละคร");
    if ((S.baseLv | 0) > 200 || (S.jobLv | 0) > 120 || (S.baseLv | 0) < 1) rej.push(`เลเวลผิดปกติ (Base ${S.baseLv} / Job ${S.jobLv})`);
    for (const k of ["str", "agi", "vit", "int", "dex", "luk"]) if ((S[k] | 0) > 130 || (S[k] | 0) < 0) rej.push(`ค่า ${k.toUpperCase()} = ${S[k]}`);
    if ((S.statusPoint | 0) > 3000 || (S.skillPoint | 0) > 500) rej.push(`แต้ม Status/Skill ผิดปกติ (${S.statusPoint}/${S.skillPoint})`);
    if (S.god || S.infSp || (S.dropMul || 1) > 1 || (S.mobHp || 1) < 1) rej.push("เปิดโหมด GM (อมตะ/SP ไม่จำกัด/อัตราดรอป)");
    const dB = (S.baseLv | 0) - (PS.baseLv | 0), dJ = (S.jobLv | 0) - (PS.jobLv | 0);
    if (dB > 10 + min * 3) rej.push(`Base Lv เพิ่ม ${dB} ใน ${min.toFixed(1)} นาที`); else if (dB > 5 + min) soft.push(`Base Lv เพิ่มเร็ว (+${dB} ใน ${min.toFixed(1)} นาที)`);
    if (S.job === PS.job && dJ > 10 + min * 3) rej.push(`Job Lv เพิ่ม ${dJ} ใน ${min.toFixed(1)} นาที`);
    const z = +c.zeny || 0, dz = z - (+p.zeny || 0);
    if (z < 0 || z > 2147483647) rej.push(`Zeny ผิดปกติ (${z})`);
    else if (dz > 1e9) rej.push(`Zeny เพิ่ม ${dz.toLocaleString()}`);
    else if (dz > 1e6 + min * 2e5) soft.push(`Zeny เพิ่มเร็ว (+${dz.toLocaleString()} ใน ${min.toFixed(1)} นาที)`);
    const items = Array.isArray(c.items) ? c.items : [];
    if (items.length > 500) rej.push(`ไอเทมในกระเป๋า ${items.length} ช่อง`);
    if (items.some(x => !x || (x.n | 0) > 30000 || (x.n | 0) < 0 || !(x.id > 0))) rej.push("จำนวน/รหัสไอเทมผิดปกติ");
    const cnt = L => (Array.isArray(L) ? L : []).reduce((a, x) => a + ((x && x.n) | 0 || 1), 0);
    const dI = cnt(items) - cnt(p.items);
    if (dI > 3000) soft.push(`ไอเทมเพิ่ม ${dI} ชิ้นในครั้งเดียว`);
    if (Array.isArray(d.st) && d.st.length > 1000) rej.push("คลังเก็บของเกินจำนวน");
    return { rej, soft };
  }

  // ======================= คำสั่ง GM =======================
  async gmApi(d) {
    await this.ensureAlarm();
    const id = String(d.id || "").trim(), idl = id.toLowerCase(), by = String(d.by || "GM").slice(0, 24);
    if (d.op === "backup") return await this.backup("manual", by);
    if (d.op === "backups") {
      if (!this.env.BACKUP) return { ok: true, files: [], nobind: true };
      const L = (await this.env.BACKUP.list({ prefix: "ropay-" })).objects.sort((a, b) => b.uploaded - a.uploaded);
      return { ok: true, files: L.map(o => ({ name: o.key, size: o.size, at: +o.uploaded })), next: await this.ctx.storage.getAlarm() };
    }
    if (d.op === "restoreacc") {                          // กู้บัญชีเดียว (ตัวละคร/คลัง/ประวัติ) จากไฟล์สำรอง — บัญชีอื่นไม่โดน
      if (!this.env.BACKUP) return { ok: false, error: "ยังไม่ได้ผูก bucket สำรองข้อมูล" };
      const f = await this.env.BACKUP.get(String(d.file || "")); if (!f) return { ok: false, error: "ไม่พบไฟล์สำรอง" };
      const K = (await f.json()).keys || {};
      if (!K["a:" + idl]) return { ok: false, error: `ไม่มีบัญชี "${id}" ในไฟล์สำรองนี้` };
      await this.backup("pre-restore", by);                // สำรองสถานะปัจจุบันไว้ก่อน (เผื่อกู้ผิด)
      const mine = k => k === "a:" + idl || ["c:", "s:", "i:", "h:"].some(p => k.startsWith(p + idl + ":"));
      const ver = {};
      for (const [k, c] of await this.ctx.storage.list({ prefix: "c:" + idl + ":" })) { ver[k] = c._v | 0; await this.ctx.storage.delete("n:" + String(c.name).toLowerCase()); }
      for (const p of ["c:", "s:", "i:", "h:"]) for (const k of (await this.ctx.storage.list({ prefix: p + idl + ":" })).keys()) await this.ctx.storage.delete(k);
      let nc = 0;
      for (const [k, v] of Object.entries(K)) if (mine(k)) {
        if (k.startsWith("c:")) { v._v = Math.max(ver[k] || 0, v._v | 0) + 1; v._t = Date.now(); nc++;
          const [, , s, slot] = k.split(":"), nn = await this.uniqueName(v.name, idl, s, +slot); v.name = nn;
          await this.ctx.storage.put("n:" + nn.toLowerCase(), { id: idl, srv: s, slot: +slot }); await this.idxPut(idl, s, +slot, v); }
        if (k.startsWith("i:")) continue;
        await this.ctx.storage.put(k, v);
      }
      await this.log(`กู้บัญชี ${id} จากไฟล์สำรอง ${d.file} (${nc} ตัวละคร)`, by);
      return { ok: true, chars: nc, _kick: { a: idl, reason: "GM กู้ข้อมูลบัญชีของคุณจากไฟล์สำรอง — กรุณาล็อกอินใหม่" } };
    }
    if (d.op === "list") {
      const bans = [], now = Date.now();
      for (const [kk, b] of await this.ctx.storage.list({ prefix: "b:" })) { if (b.until && b.until < now) await this.ctx.storage.delete(kk); else bans.push(b); }
      bans.sort((a, b) => b.at - a.at);
      return { ok: true, bans, log: (await this.ctx.storage.get("log")) || [], flags: (await this.ctx.storage.get("flags")) || [] };
    }
    if (d.op === "users") {                               // รายชื่อผู้เล่นทั้งหมด เรียงตามเลเวล
      if (!(await this.ctx.storage.get("idx_ok"))) {      // สร้างดัชนีครั้งแรก จากตัวละครที่มีอยู่แล้ว
        for (const [k, c] of await this.ctx.storage.list({ prefix: "c:" })) { const [, i, s, sl] = k.split(":"); await this.idxPut(i, s, +sl, c); }
        await this.ctx.storage.put("idx_ok", 1);
      }
      const now = Date.now(), bans = new Set(), metas = new Map(), rows = [];
      for (const [k, b] of await this.ctx.storage.list({ prefix: "b:" })) if (!b.until || b.until > now) bans.add(k.slice(2));
      for (const [k, m] of await this.ctx.storage.list({ prefix: "a:" })) metas.set(k.slice(2), m);
      const has = new Set();
      for (const [k, x] of await this.ctx.storage.list({ prefix: "i:" })) { const i = k.split(":")[1], m = metas.get(i); has.add(i);
        rows.push({ ...x, id: m ? m.id : i, last: m ? m.last : 0, ban: bans.has(i) }); }
      for (const [i, m] of metas) if (!has.has(i)) rows.push({ id: m.id, name: "", srv: "", job: "", lv: 0, jl: 0, zeny: 0, map: "", t: 0, last: m.last, ban: bans.has(i) });
      rows.sort((a, b) => b.lv - a.lv || b.jl - a.jl || b.zeny - a.zeny);
      return { ok: true, users: rows.slice(0, 1000), total: rows.length, accounts: metas.size };
    }
    if (d.op === "orders") {                              // รายการเติม Cash (รอโอน / รอตรวจสลิป / อนุมัติแล้ว / ปฏิเสธ)
      const L = [];
      for (const [, o] of await this.ctx.storage.list({ prefix: "o:", reverse: true, limit: 400 })) if (!d.st || d.st === "all" || o.st === d.st) L.push(o);
      return { ok: true, orders: L.slice(0, 200), pp: !!(this.env.PROMPTPAY_ID || this.env.PROMPTPAY_BILLER), auto: !!this.env.EASYSLIP_KEY };
    }
    if (d.op === "slip") {
      const o = await this.ctx.storage.get("o:" + String(d.oid || "")); if (!o || !o.slip) return { ok: false, error: "ไม่มีสลิป" };
      const f = this.env.BACKUP && await this.env.BACKUP.get("slips/" + o.oid); if (!f) return { ok: false, error: "ไม่พบไฟล์สลิป" };
      const b = new Uint8Array(await f.arrayBuffer()); let bin = ""; for (let i = 0; i < b.length; i += 8192) bin += String.fromCharCode(...b.subarray(i, i + 8192));
      return { ok: true, img: "data:" + (f.httpMetadata && f.httpMetadata.contentType || "image/jpeg") + ";base64," + btoa(bin) };
    }
    if (d.op === "order_ok" || d.op === "order_no") {
      const k = "o:" + String(d.oid || ""), o = await this.ctx.storage.get(k); if (!o) return { ok: false, error: "ไม่พบรายการ" };
      if (o.st === "paid") return { ok: false, error: "รายการนี้อนุมัติไปแล้ว" };
      if (d.op === "order_ok") {
        const m = await this.ctx.storage.get("a:" + o.idl); if (!m) return { ok: false, error: "ไม่พบบัญชี" };
        m.cash = Math.min(1e9, (m.cash || 0) + o.cash); await this.ctx.storage.put("a:" + o.idl, m);
        o.st = "paid"; o.by = by; o.done = Date.now(); await this.ctx.storage.put(k, o); if (o.tr) await this.ctx.storage.put("tr:" + o.tr, o.oid);
        await this.log(`อนุมัติเติม ${o.cash.toLocaleString()} Cash ให้ ${o.id} (โอน ${o.baht.toFixed(2)} บาท · ${o.oid})`, by);
        return { ok: true, cash: m.cash };
      }
      o.st = "rej"; o.by = by; o.done = Date.now(); o.why = String(d.reason || "").slice(0, 100); await this.ctx.storage.put(k, o);
      await this.log(`ปฏิเสธรายการเติม ${o.oid} ของ ${o.id}${o.why ? " (" + o.why + ")" : ""}`, by);
      return { ok: true };
    }
    if (d.op === "addcash") {                             // GM เพิ่ม/ลด Cash ด้วยมือ
      const m = await this.ctx.storage.get("a:" + idl); if (!m) return { ok: false, error: `ไม่พบบัญชี "${id}"` };
      const n = Math.round(+d.n || 0); if (!n || Math.abs(n) > 1e7) return { ok: false, error: "จำนวนไม่ถูกต้อง" };
      m.cash = Math.max(0, Math.min(1e9, (m.cash || 0) + n)); await this.ctx.storage.put("a:" + idl, m);
      await this.log(`${n > 0 ? "เพิ่ม" : "ลด"} Cash ${Math.abs(n).toLocaleString()} ให้ ${m.id} (คงเหลือ ${m.cash.toLocaleString()})${d.reason ? " · " + String(d.reason).slice(0, 80) : ""}`, by);
      return { ok: true, cash: m.cash };
    }
    if (d.op === "clrflags") { await this.ctx.storage.delete("flags"); await this.log("ล้างรายการผู้เล่นน่าสงสัย", by); return { ok: true }; }
    if (!/^[A-Za-z0-9_]{1,24}$/.test(id)) return { ok: false, error: "ID ไม่ถูกต้อง" };
    const meta = await this.ctx.storage.get("a:" + idl);
    if (d.op === "ban") {
      const mins = Math.max(0, Math.min(5256000, Math.round(+d.mins || 0)));            // 0 = ถาวร
      const scope = ["id", "dev", "ip"].includes(d.scope) ? d.scope : "id";
      const devs = scope !== "id" && meta ? (meta.devs || []) : [], ips = scope === "ip" && meta ? (meta.ips || []).slice(0, 3) : [];
      const ban = { id: meta ? meta.id : id, at: Date.now(), until: mins ? Date.now() + mins * 60000 : 0, reason: String(d.reason || "").slice(0, 100), by, scope, devs, ips };
      await this.ctx.storage.put("b:" + idl, ban);
      for (const x of devs) await this.ctx.storage.put("bd:" + x, { id: idl, until: ban.until, reason: ban.reason });
      for (const x of ips) await this.ctx.storage.put("bi:" + x, { id: idl, until: ban.until, reason: ban.reason });
      const sc = { id: "เฉพาะ ID", dev: `ID + เครื่อง (${devs.length})`, ip: `ID + เครื่อง (${devs.length}) + IP (${ips.length})` }[scope];
      await this.log(`บล็อก ${ban.id} ${mins ? mins + " นาที" : "ถาวร"} [${sc}]${ban.reason ? " (" + ban.reason + ")" : ""}`, by);
      return { ok: true, ban, _kick: { a: idl, ban: { until: ban.until }, reason: ban.reason } };
    }
    if (d.op === "unban") {
      const b = await this.ctx.storage.get("b:" + idl);
      if (b) { for (const x of b.devs || []) await this.ctx.storage.delete("bd:" + x); for (const x of b.ips || []) await this.ctx.storage.delete("bi:" + x); await this.ctx.storage.delete("b:" + idl); }
      await this.log(`ปลดบล็อก ${id}`, by); return { ok: true, had: !!b };
    }
    if (d.op === "kick") { await this.log(`เตะ ${id} ออกจากเกม${d.reason ? " (" + String(d.reason).slice(0, 100) + ")" : ""}`, by); return { ok: true, _kick: { a: idl, reason: String(d.reason || "").slice(0, 100) } }; }
    if (d.op === "get") {                                 // ข้อมูลบัญชีบนเซิร์ฟเวอร์ (ดูได้แม้ผู้เล่นออฟไลน์)
      if (!meta) return { ok: true, acc: null, ban: await this.live("b:" + idl) };
      const chars = [];
      for (const [k, c] of await this.ctx.storage.list({ prefix: "c:" + idl + ":" })) {
        const [, , s, slot] = k.split(":"), st = c.stats || {};
        chars.push({ srv: s, slot: +slot, name: c.name, job: st.job, lv: st.baseLv, jl: st.jobLv, zeny: c.zeny, map: c.map, x: c.x, y: c.y, t: c._t,
          st: ["str", "agi", "vit", "int", "dex", "luk"].map(x => st[x] | 0), eq: (c.items || []).filter(x => x.eq).map(x => [x.eq, x.id, x.ref || 0]), ni: (c.items || []).length });
      }
      const flags = ((await this.ctx.storage.get("flags")) || []).filter(f => f.id === idl).slice(0, 30);
      return { ok: true, acc: { id: meta.id, created: meta.created, last: meta.last, cash: meta.cash, bank: meta.bank, ndev: (meta.devs || []).length, nip: (meta.ips || []).length, ip: (meta.ips || [])[0] || "", gm: !!meta.gm }, chars, flags, ban: await this.live("b:" + idl) };
    }
    const s = String(d.srv || ""), slot = d.slot | 0, ck = "c:" + idl + ":" + s + ":" + slot, hk = "h:" + idl + ":" + s + ":" + slot + ":";
    if (d.op === "hist") {
      const L = [];
      for (const [k, c] of await this.ctx.storage.list({ prefix: hk })) { const st = c.stats || {}; L.push({ at: +k.slice(hk.length), job: st.job, lv: st.baseLv, jl: st.jobLv, zeny: c.zeny, map: c.map, ni: (c.items || []).length }); }
      L.sort((a, b) => b.at - a.at); return { ok: true, hist: L };
    }
    if (d.op === "rollback") {
      const snap = await this.ctx.storage.get(hk + (+d.at)), cur = await this.ctx.storage.get(ck);
      if (!snap || !cur) return { ok: false, error: "ไม่พบข้อมูลย้อนหลังชุดนี้" };
      await this.ctx.storage.put(hk + Date.now(), cur);              // เก็บสถานะปัจจุบันไว้ก่อน (ย้อนกลับได้อีก)
      snap.name = cur.name; snap._v = (cur._v | 0) + 1; snap._t = Date.now(); await this.ctx.storage.put(ck, snap); await this.idxPut(idl, s, slot, snap);
      await this.log(`ย้อนข้อมูล ${id} / ${cur.name} (${s}) กลับไปที่ ${new Date(+d.at).toISOString()}`, by);
      return { ok: true, _kick: { a: idl, reason: "GM ย้อนข้อมูลตัวละครของคุณ — กรุณาล็อกอินใหม่" } };
    }
    return { ok: false, error: "ไม่รู้จักคำสั่ง" };
  }

  // ======================= ห้องเล่นหลายคน =======================
  webSocketMessage(ws, msg) {
    if (typeof msg !== "string" || msg.length > 8000) return;
    let d; try { d = JSON.parse(msg); } catch (e) { return; }
    if (!d || typeof d.id !== "string" || d.id.length > 16) return;
    if (d.t === "kick") return;                           // คำสั่งเตะมาจากเซิร์ฟเวอร์เท่านั้น
    if (d.t === "gmq") { if (d.k !== (this.env.GM_KEY || "P@ssw0rd")) return; delete d.k; }   // GM ขอดูข้อมูลผู้เล่น: ต้องมีรหัส GM
    const a = ws.deserializeAttachment();
    if (!a || a.id !== d.id) ws.serializeAttachment({ id: d.id });
    if (d.t === "cfg") {                                  // ตั้งค่าร่วม: เก็บไว้ แล้วส่งให้ทุกคน
      const v = Math.max(0, Math.min(100, Math.round(+d.mobx || 0)));
      d.mobx = v; this.ctx.storage.put("cfg", { mobx: v, by: String(d.n || "").slice(0, 24) });
    }
    this.broadcast(ws, JSON.stringify(d));
  }
  webSocketClose(ws) { this.bye(ws); }
  webSocketError(ws) { this.bye(ws); }
  bye(ws) {
    const a = ws.deserializeAttachment();
    if (a && a.id) this.broadcast(ws, JSON.stringify({ t: "bye", id: a.id }));
    try { ws.close(1000, "bye"); } catch (e) { }
  }
  broadcast(from, s) {
    for (const o of this.ctx.getWebSockets()) if (o !== from) { try { o.send(s); } catch (e) { } }
  }
}
