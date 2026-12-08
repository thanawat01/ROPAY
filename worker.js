/* RO Pay — Worker: เสิร์ฟไฟล์เกมจาก R2 (ซ่อน .html) + ห้องเล่นหลายคน (Durable Object ต่อแผนที่) */
import { DurableObject } from "cloudflare:workers";

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    // ---- เล่นหลายคน: wss://…/ws?map=prontera ----
    if (url.pathname === "/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      const map = (url.searchParams.get("map") || "lobby").slice(0, 40);
      return env.ROOM.get(env.ROOM.idFromName(map)).fetch(req);
    }

    // ---- จำนวนคนออนไลน์แต่ละเซิร์ฟเวอร์ (หน้า Select Service): /online?s=Odin,Thor,... ----
    if (url.pathname === "/online") {
      const names = (url.searchParams.get("s") || "").split(",").map(x => x.trim()).filter(x => /^[A-Za-z0-9_]{1,20}$/.test(x)).slice(0, 12);
      const out = {};
      await Promise.all(names.map(async n => {
        try { const r = await env.ROOM.get(env.ROOM.idFromName("__all:" + n)).fetch("https://room/count"); out[n] = (await r.json()).n; } catch (e) { out[n] = 0; }
      }));
      return new Response(JSON.stringify(out), { headers: { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*" } });
    }

    // ---- ไฟล์เกม ----
    // เบราว์เซอร์ที่ยังจำหน้าแรกเวอร์ชันเก่า (Worker รุ่นแรกให้เก็บไว้ 1 วัน): สั่งล้างแคช HTTP ของเว็บนี้ครั้งเดียว
    // → เข้าเว็บครั้งต่อไปจะได้หน้าโหลดใหม่ทันที (ไม่แตะตัวเกมที่เก็บไว้ใน Cache Storage)
    const fresh = /(?:^|;\s*)rpv=3(?:;|$)/.test(req.headers.get("cookie") || "");
    const res = await serve(req, env, url);
    if (fresh || req.method !== "GET") return res;
    const out = new Response(res.body, res);
    out.headers.append("Set-Cookie", "rpv=3; Max-Age=31536000; Path=/; Secure; SameSite=Lax");
    out.headers.set("Clear-Site-Data", '"cache"');
    return out;
  },
};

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

// ห้อง 1 ห้อง = 1 แผนที่ · ส่งต่อข้อความให้ทุกคนในห้อง (ใช้ Hibernation API ประหยัดโควตา)
export class Room extends DurableObject {
  async fetch(req) {
    if (new URL(req.url).pathname === "/count") return Response.json({ n: this.ctx.getWebSockets().length });
    // ห้องรวมของเซิร์ฟเวอร์ (__all:ชื่อเซิร์ฟ) รับได้ 300 คน = เซิร์ฟเต็ม · ห้องแผนที่รับได้ 100
    const cap = (new URL(req.url).searchParams.get("map") || "").startsWith("__all:") ? 300 : 100;
    if (this.ctx.getWebSockets().length >= cap) return new Response("Room full", { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    // ค่าที่ใช้ร่วมกันทั้งเซิร์ฟเวอร์ (เช่น % จำนวนมอนสเตอร์) — ส่งให้คนที่เพิ่งเข้ามา
    const cfg = await this.ctx.storage.get("cfg");
    if (cfg) try { server.send(JSON.stringify({ t: "cfg", id: "server", n: "server", ...cfg })); } catch (e) { }
    return new Response(null, { status: 101, webSocket: client });
  }
  webSocketMessage(ws, msg) {
    if (typeof msg !== "string" || msg.length > 8000) return;
    let d; try { d = JSON.parse(msg); } catch (e) { return; }
    if (!d || typeof d.id !== "string" || d.id.length > 16) return;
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
