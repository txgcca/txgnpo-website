/**
 * 臺中市韌民協會官網｜靜態快照（給搜尋引擎與 AI 讀）
 *
 * 為什麼需要：
 *   官網的清單內容（大事記、活動紀錄、媒體報導、常見問題、學習地圖、章程）是網頁打開後
 *   才由程式從 Sheet 抓進來的。很多 AI 爬蟲（ChatGPT、Claude、Perplexity）不執行程式，
 *   所以看不到這些內容。這支工具會用瀏覽器把網頁完整打開一次，把「畫面上的內容」抄一份
 *   寫回 HTML，讓不跑程式的爬蟲也讀得到。
 *
 * 怎麼運作：
 *   - HTML 裡用  <!--snapshot:#元素id-->  …  <!--/snapshot-->  標出要抄寫的位置
 *     （加上 :number 代表只抄數字，用在首頁統計列）
 *   - 只讀「正式 Sheet」已發布的內容（不加 ?preview=1），草稿不會被抄進來
 *   - 圖片、影片不抄（避免訪客重複下載），只留文字和連結
 *   - 某一頁讀 Sheet 失敗，那一頁就保留上次的內容，不會被清空
 *   - 訪客打開網頁時，程式仍會照常抓最新資料覆蓋這份快照，畫面跟以前一樣
 *
 * 執行：由 .github/workflows/snapshot.yml 每月 1 日、15 日自動執行，也可以在 GitHub
 *       Actions 頁面手動按「Run workflow」。本機執行：node tools/snapshot/snapshot.mjs .
 */
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(process.argv[2] || '.');
const PAGES = ['index.html', 'about.html', 'past-activities.html', 'media.html',
  'contact.html', 'learning-map.html', 'training.html', 'charter.html'];
const MARKER = /<!--snapshot:#([\w-]+)(?::(\w+))?-->([\s\S]*?)<!--\/snapshot-->/g;

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.otf': 'font/otf', '.ttf': 'font/ttf' };

function serve() {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(ROOT, path.normalize(p));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); return res.end();
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

/* 在瀏覽器裡執行：抄出每個標記位置的內容 */
function capture(specs) {
  return specs.map(({ id, mode }) => {
    const el = document.getElementById(id);
    if (!el) return null;
    if (mode === 'number') {
      const n = parseInt(el.getAttribute('data-target'), 10);
      return n ? n.toLocaleString() : null;
    }
    const c = el.cloneNode(true);
    c.querySelectorAll('img, iframe, video, audio, picture, source, script').forEach(n => n.remove());
    c.querySelectorAll('[onerror]').forEach(n => n.removeAttribute('onerror'));
    c.querySelectorAll('[data-fb]').forEach(n => n.removeAttribute('data-fb'));
    c.querySelectorAll('.show').forEach(n => n.classList.remove('show'));
    c.querySelectorAll('[style]').forEach(n => {
      n.style.removeProperty('min-width');
      if (!n.getAttribute('style').trim()) n.removeAttribute('style');
    });
    if (!c.textContent.trim()) return null;
    return c.innerHTML.trim();
  });
}

const server = await serve();
const base = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();
const problems = [];
let changedFiles = 0;

for (const name of PAGES) {
  const file = path.join(ROOT, name);
  const src = fs.readFileSync(file, 'utf8');
  const specs = [...src.matchAll(MARKER)].map(m => ({ id: m[1], mode: m[2] || '' }));
  if (!specs.length) continue;

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-TW' });
  const page = await context.newPage();
  let sheetFailed = false;
  /* 只看 Sheet 的 CSV 請求（含它轉址後的請求）。頁面上其他 Google 圖片載入失敗不影響內容，不算失敗。
     Google 發布的 CSV 會先轉址（3xx）到 googleusercontent.com，轉址本身也不算失敗。 */
  const isCsv = req => { for (let r = req; r; r = r.redirectedFrom()) if (/output=csv/.test(r.url())) return true; return false; };
  page.on('response', r => {
    if (isCsv(r.request()) && r.status() >= 400) {
      sheetFailed = true; console.log(`  ${name}：Sheet 回應 ${r.status()}`);
    }
  });
  page.on('requestfailed', r => {
    if (isCsv(r)) {
      sheetFailed = true; console.log(`  ${name}：Sheet 連線失敗 ${r.failure()?.errorText || ''}`);
    }
  });

  try {
    await page.goto(base + name, { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(2000);
    /* 過往活動：把每個年份「查看其餘 N 筆」都展開，抄到完整清單 */
    for (const btn of await page.locator('.show-more-btn').all()) await btn.click().catch(() => {});
  } catch (e) {
    sheetFailed = true;
    console.log(`::warning::${name} 載入失敗：${e.message}`);
  }
  if (sheetFailed) {
    problems.push(name);
    console.log(`::warning::${name}：讀取 Sheet 失敗，這一頁保留上次的內容`);
    await context.close();
    continue;
  }

  const results = await page.evaluate(capture, specs);
  await context.close();

  let i = 0, updated = [], kept = [];
  const out = src.replace(MARKER, (all, id, mode) => {
    const html = results[i++];
    if (html == null) { kept.push(id); return all; }
    updated.push(id);
    const tag = `<!--snapshot:#${id}${mode ? ':' + mode : ''}-->`;
    return mode === 'number' ? `${tag}${html}<!--/snapshot-->` : `${tag}\n${html}\n<!--/snapshot-->`;
  });
  if (out !== src) { fs.writeFileSync(file, out); changedFiles++; }
  console.log(`${name}：更新 ${updated.length} 處${kept.length ? `，保留原內容 ${kept.length} 處（${kept.join('、')}）` : ''}${out === src ? '（內容沒有變動）' : ''}`);
}

await browser.close();
server.close();
console.log(`完成：${changedFiles} 個檔案有變動。`);
if (problems.length) {
  console.log(`::error::以下頁面讀取 Sheet 失敗：${problems.join('、')}`);
  process.exitCode = 1;
}
