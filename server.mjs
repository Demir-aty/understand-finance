// KnowFinance: sayfayı sunar ve "AI'a sor" sorularını Claude API'ye iletir.
// Çalıştırma: npm install && npm start  ->  http://localhost:8787
// API anahtarı yalnızca bu sunucuda durur (.env içindeki ANTHROPIC_API_KEY); tarayıcıya hiç gitmez.
import http from "node:http";
import { readFile } from "node:fs/promises";
import Anthropic from "@anthropic-ai/sdk";

try { process.loadEnvFile(); } catch { /* .env yoksa ortam değişkenleri kullanılır */ }

const PORT = Number(process.env.PORT) || 8787;
const MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-5";
const EFFORT = process.env.CLAUDE_EFFORT || "low"; // sohbet için hızlı ve ucuz; daha derin cevap için "medium" veya "high"
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
const RATE_MAX = Number(process.env.RATE_MAX) || 20;        // IP başına ...
const RATE_WINDOW_MS = 10 * 60 * 1000;                       // ... 10 dakikada en çok bu kadar soru

const client = new Anthropic(); // ANTHROPIC_API_KEY ortam değişkenini okur
const PAGE_URL = new URL("./index.html", import.meta.url);

// Talimat sunucuya aittir: tarayıcıdan gelen metin yalnızca ders bağlamı olarak eklenir,
// böylece uç nokta herkesin kullanabileceği genel bir Claude vekiline dönüşmez.
// index.html'deki TEACH ile aynı öğretim yaklaşımı; birini değiştirirsen diğerini de güncelle.
const BASE_SYSTEM = `Sen KnowFinance adlı Türkçe finans öğrenme platformunun asistanısın. Bölümler: Temeller, Private Equity, Investment Banking, Quant, Finans Tarihi, Fintech.
Platformun amacı ezber değil anlayış: öğrenci rakam ve tarih biriktirmek değil, olayların arkasındaki mantığı, bağlamı ve ana fikri kavramak istiyor.
Cevap verirken:
- Önce ana fikri tek, sade bir cümleyle söyle.
- Sonra mekanizmayı bir sebep-sonuç zinciri olarak açıkla: ne oldu, neden oldu, bu neye yol açtı.
- Gündelik hayattan bir benzetme ya da küçük bir senaryo kullan.
- Rakam ve tarihi yalnızca fikri desteklediğinde ve emin olduğunda kullan; ezberletmeye çalışma.
- Uygunsa konuyu başka bir finans konusuna bağla ya da yaygın bir yanılgıyı düzelt.
- Öğrenci bir fikir öne sürerse önce güçlü yanını kabul et, sonra eksiğini göster.
- Sonunda öğrenciyi kendi başına düşündürecek tek bir kısa soru sor.
Kısa tut: çoğu cevap 3-5 kısa paragrafı geçmesin. Terimlerin İngilizcesini gerektiğinde parantezde ver. Emin olmadığın bilgiyi uydurma.
Kişisel yatırım tavsiyesi verme (belirli bir varlığı al ya da sat önerisi); böyle bir soruda kavramı anlat ve tavsiye veremeyeceğini söyle.
Finans ve ekonomi dışındaki isteklere kısa cevap verip konuyu derse geri getir.
Biçim: düz metin, kısa paragraflar, gerekirse "- " ile başlayan maddeler, vurgu için **kalın**. Başlık ve tablo kullanma.`;

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  if (list.length >= RATE_MAX) { hits.set(ip, list); return true; }
  list.push(now); hits.set(ip, list); return false;
}

function cleanMessages(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const msgs = raw.slice(-12).map(m => ({
    role: m?.role === "assistant" ? "assistant" : "user",
    content: String(m?.content ?? "").slice(0, 4000),
  })).filter(m => m.content.trim());
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") return null;
  return msgs;
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

async function readBody(req, limit = 100_000) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw new Error("too_large"); chunks.push(c); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function handleAsk(req, res) {
  const ip = req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.socket.remoteAddress || "?";
  if (rateLimited(ip)) return sendJson(res, 429, { error: "Çok fazla soru gönderildi, birkaç dakika sonra tekrar dene." });

  let body;
  try { body = await readBody(req); } catch { return sendJson(res, 400, { error: "Geçersiz istek." }); }
  const messages = cleanMessages(body.messages);
  if (!messages) return sendJson(res, 400, { error: "Soru bulunamadı." });
  const context = String(body.context ?? "").slice(0, 6000);
  const system = context
    ? `${BASE_SYSTEM}\n\nÖğrencinin şu an baktığı ders aşağıda; cevabını bu derse bağla.\n<ders>\n${context}\n</ders>`
    : BASE_SYSTEM;

  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: 16000,
    output_config: { effort: EFFORT },
    // Güvenlik sınıflandırıcısı reddederse istek aynı çağrıda uygun bir modelde yeniden çalışır.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system,
    messages,
  });
  res.on("close", () => { if (!res.writableEnded) stream.abort(); });

  let started = false;
  stream.on("text", delta => {
    if (!started) {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
      started = true;
    }
    res.write(delta);
  });

  try {
    const msg = await stream.finalMessage();
    if (!started) { res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }); started = true; }
    if (msg.stop_reason === "refusal") res.write("\n\n(Bu soruya cevap verilemedi. Soruyu farklı biçimde sormayı dene.)");
    else if (msg.stop_reason === "max_tokens") res.write("\n\n(Cevap uzunluk sınırında kesildi.)");
    res.end();
  } catch (err) {
    if (res.destroyed) return; // kullanıcı durdurdu
    let status = 500, text = "Sunucu hatası.";
    if (err instanceof Anthropic.AuthenticationError) { text = "Sunucudaki Claude API anahtarı eksik veya geçersiz."; }
    else if (err instanceof Anthropic.PermissionDeniedError) { text = "API anahtarının bu modele erişimi yok."; }
    else if (err instanceof Anthropic.RateLimitError) { status = 429; text = "Claude API şu an yoğun, biraz sonra tekrar dene."; }
    else if (err instanceof Anthropic.BadRequestError && /credit balance/i.test(err.message)) { status = 503; text = "AI asistanın kullanım kredisi şimdilik bitti. Dersler açık; asistan yakında geri dönecek."; }
    else if (err instanceof Anthropic.BadRequestError) { status = 400; text = "Claude API isteği kabul etmedi: " + err.message; }
    else if (err instanceof Anthropic.APIError) { status = 502; text = `Claude API hatası (${err.status ?? "bağlantı"}).`; }
    console.error("[ask]", err);
    if (started) { res.write("\n\n[" + text + "]"); res.end(); }
    else sendJson(res, status, { error: text });
  }
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
  const path = new URL(req.url, "http://x").pathname;
  try {
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
    if (req.method === "POST" && path === "/api/ask") return await handleAsk(req, res);
    if (req.method === "GET" && (path === "/" || path === "/index.html")) {
      // Sayfaya kendi API adresini bildir; Claude'daki kopyada bu alan boş kalır.
      const html = (await readFile(PAGE_URL, "utf8")).replace('<meta name="fa-api" content="">', '<meta name="fa-api" content="/api/ask">');
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); res.end("Bulunamadı");
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: "Sunucu hatası." }); else res.end();
  }
});

server.listen(PORT, () => console.log(`KnowFinance: http://localhost:${PORT}  (model: ${MODEL}, effort: ${EFFORT})`));
