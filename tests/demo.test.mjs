// End-to-end tests for index.html.
// The page is driven in Chromium with Playwright. CDN libraries are served from
// local node_modules and the Anthropic API is mocked, so no network or key is needed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import JSZip from "jszip";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const nm = path.join(here, "node_modules");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "policy-demo-"));

let server, baseUrl, browser, sdkBundle;

before(async () => {
  const out = path.join(tmp, "sdk.mjs");
  await build({ entryPoints: [path.join(nm, "@anthropic-ai/sdk/index.mjs")], bundle: true, format: "esm", platform: "browser", outfile: out, logLevel: "silent" });
  sdkBundle = fs.readFileSync(out);
  server = http.createServer((req, res) => {
    const file = path.join(root, decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": file.endsWith(".html") ? "text/html" : "application/octet-stream" }).end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, r));
  baseUrl = `http://127.0.0.1:${server.address().port}/index.html`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  server?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const CDN = {
  "dompurify@3.4.17/dist/purify.min.js": "dompurify/dist/purify.min.js",
  "marked@18.2.0/lib/marked.umd.js": "marked/lib/marked.umd.js",
  "mammoth@1.13.0/mammoth.browser.min.js": "mammoth/mammoth.browser.min.js",
};

// Opens the page. `reply` returns the {answer, citations} the mocked model gives.
async function openPage({ reply, withKey = true, apiStatus = 200 } = {}) {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const requests = [];
  const errors = [];
  page.on("pageerror", (e) => errors.push(e));
  await page.route("https://cdn.jsdelivr.net/npm/**", (route) => {
    const p = new URL(route.request().url()).pathname.replace("/npm/", "");
    const cors = { "access-control-allow-origin": "*", "content-type": "text/javascript" };
    if (p === "@anthropic-ai/sdk@1.8.0/+esm") return route.fulfill({ status: 200, headers: cors, body: sdkBundle });
    if (CDN[p]) return route.fulfill({ status: 200, headers: cors, body: fs.readFileSync(path.join(nm, CDN[p])) });
    return route.fulfill({ status: 404, body: "not mocked: " + p });
  });
  await page.route("https://api.anthropic.com/**", async (route) => {
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const body = JSON.parse(route.request().postData());
    requests.push({ body, headers: await route.request().allHeaders() });
    if (apiStatus !== 200) {
      return route.fulfill({ status: apiStatus, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }) });
    }
    const out = reply(body);
    return route.fulfill({
      status: 200,
      headers: { ...cors, "content-type": "application/json" },
      body: JSON.stringify({
        id: "msg_test", type: "message", role: "assistant", model: body.model,
        content: [{ type: "text", text: JSON.stringify(out) }],
        stop_reason: "end_turn", stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0 },
      }),
    });
  });
  if (withKey) await page.addInitScript(() => localStorage.setItem("ask-policy:apiKey", "sk-ant-test"));
  await page.goto(baseUrl);
  await page.waitForFunction(() => window.__policyDemo && window.__policyDemo.state.chunks.length > 0);
  return { page, requests, errors, close: () => context.close() };
}

const ids = (page) => page.evaluate(() => window.__policyDemo.state.chunks.map((c) => c.id));

async function ask(page, question) {
  await page.fill("#question", question);
  await page.click("#askBtn");
  await page.waitForFunction(() => !document.querySelector("#history .spinner"));
}

async function upload(page, name, content) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, content);
  await page.setInputFiles("#fileInput", file);
  await page.waitForFunction((n) => document.getElementById("docName").textContent === n, name);
}

test("the sample policy loads with clause-style IDs", async () => {
  const { page, errors, close } = await openPage();
  const all = await ids(page);
  assert.equal(errors.length, 0, errors.join("\n"));
  for (const id of ["doc-title", "s0-p1", "s1", "s1-p1", "s3-1", "s3-2-p2", "s4-t1-head", "s4-t1-r1", "s4-t1-r6", "s5-img1", "s5-li3", "s7-p2"]) {
    assert.ok(all.includes(id), `missing ${id}`);
  }
  assert.equal(new Set(all).size, all.length, "IDs are unique");
  const row = await page.evaluate(() => window.__policyDemo.state.chunks.find((c) => c.id === "s4-t1-r1").text);
  assert.match(row, /Location: London/);
  assert.match(row, /Limit: £200/);
  assert.equal(await page.locator("#s4-t1-r1").evaluate((el) => el.tagName), "TR");
  await close();
});

test("an answer highlights the cited elements and sends the chunks", async () => {
  const { page, requests, close } = await openPage({
    reply: () => ({ answer: "The London hotel limit is £200 per night [s4-t1-r1], with approval before booking [s2-li3].", citations: ["s4-t1-r1", "s2-li3"] }),
  });
  await page.selectOption("#model", "claude-haiku-5-5");
  await ask(page, "What is the hotel limit in London?");

  assert.deepEqual(await page.$$eval("#doc .hl", (els) => els.map((e) => e.id)).then((a) => a.sort()), ["s2-li3", "s4-t1-r1"]);
  assert.equal(await page.locator("#history .cite").count(), 2);
  assert.equal(await page.locator("#history .cite.invalid").count(), 0);

  const { body, headers } = requests[0];
  assert.equal(body.model, "claude-haiku-5-5");
  assert.equal(body.messages[0].content, "What is the hotel limit in London?");
  const docText = body.system.map((b) => b.text).join("\n");
  assert.match(docText, /\[s4-t1-r1\] \(table row, in "4\. Accommodation and meals"\) Expense: Hotel/);
  assert.ok(body.system.at(-1).cache_control, "document block is cached");
  assert.equal(body.output_config.format.type, "json_schema");
  assert.ok(headers["x-api-key"] === "sk-ant-test" || headers["authorization"] === "Bearer sk-ant-test", "key is sent");
  assert.equal(headers["anthropic-dangerous-direct-browser-access"], "true");
  assert.equal(body.fallbacks, undefined, "Haiku has no server-side fallback");
  await close();
});

test("clicking a citation highlights only that element", async () => {
  const { page, close } = await openPage({ reply: () => ({ answer: "See [s4-t1-r1] and [s4-p2].", citations: ["s4-t1-r1", "s4-p2"] }) });
  await ask(page, "q");
  await page.click('#history .cite[data-cite="s4-p2"]');
  assert.deepEqual(await page.$$eval("#doc .hl", (els) => els.map((e) => e.id)), ["s4-p2"]);
  await close();
});

test("made-up citations are flagged and not highlighted", async () => {
  const { page, close } = await openPage({ reply: () => ({ answer: "It is £200 [s4-t1-r1] per clause [s9-p9].", citations: ["s4-t1-r1", "s9-p9"] }) });
  await ask(page, "q");
  assert.equal(await page.locator("#history .cite.invalid").textContent(), "s9-p9");
  assert.match(await page.locator("#history .warn").textContent(), /s9-p9 is not in the document/);
  assert.deepEqual(await page.$$eval("#doc .hl", (els) => els.map((e) => e.id)), ["s4-t1-r1"]);
  await close();
});

test("an answer with no citations says so", async () => {
  const { page, close } = await openPage({ reply: () => ({ answer: "The policy does not cover parental leave.", citations: [] }) });
  await ask(page, "What is the parental leave entitlement?");
  assert.match(await page.locator("#history .card").first().textContent(), /No citations/);
  assert.equal(await page.locator("#doc .hl").count(), 0);
  await close();
});

test("clicking an earlier answer highlights its citations again", async () => {
  let n = 0;
  const { page, close } = await openPage({
    reply: () => (++n === 1 ? { answer: "A [s3-2-p1]", citations: ["s3-2-p1"] } : { answer: "B [s5-li1]", citations: ["s5-li1"] }),
  });
  await ask(page, "first");
  await ask(page, "second");
  assert.deepEqual(await page.$$eval("#doc .hl", (els) => els.map((e) => e.id)), ["s5-li1"]);
  await page.locator("#history .card").nth(1).click();
  assert.deepEqual(await page.$$eval("#doc .hl", (els) => els.map((e) => e.id)), ["s3-2-p1"]);
  await close();
});

test("a rejected API key shows a clear error", async () => {
  const { page, close } = await openPage({ apiStatus: 401 });
  await ask(page, "q");
  assert.match(await page.locator("#history .error").textContent(), /API key was rejected/);
  await close();
});

test("asking without a key prompts for one", async () => {
  const { page, requests, close } = await openPage({ withKey: false, reply: () => ({ answer: "", citations: [] }) });
  await page.fill("#question", "q");
  await page.click("#askBtn");
  assert.match(await page.locator("#status").textContent(), /API key/);
  assert.equal(requests.length, 0);
  await close();
});

test("the chunks toggle shows ID badges", async () => {
  const { page, close } = await openPage();
  assert.equal(await page.locator("#s3-2-p1 .id-badge").isVisible(), false);
  await page.check("#showIds");
  assert.equal(await page.locator("#s3-2-p1 .id-badge").isVisible(), true);
  assert.equal(await page.locator("#s3-2-p1 .id-badge").textContent(), "s3-2-p1");
  assert.match(await page.locator("#chunkList").textContent(), /\[s4-t1-r2\]/);
  await close();
});

test("markdown uploads are tagged", async () => {
  const { page, close } = await openPage();
  await upload(page, "leave.md", "# Leave Policy\n\nIntro.\n\n## Annual leave\n\nYou get 25 days.\n\n- Item one\n- Item two\n\n| Years | Days |\n|---|---|\n| 0-2 | 25 |\n| 3+ | 28 |\n\n## Sick leave\n\nTell your manager.\n");
  const all = await ids(page);
  assert.deepEqual(all, ["doc-title", "s0-p1", "s1", "s1-p1", "s1-li1", "s1-li2", "s1-t1-head", "s1-t1-r1", "s1-t1-r2", "s2", "s2-p1"]);
  await close();
});

test("HTML uploads keep existing IDs and are sanitised", async () => {
  const { page, errors, close } = await openPage();
  await upload(page, "p.html", `<!doctype html><html><head><script>window.pwned=1</script></head><body>
    <h2 id="purpose">Purpose</h2><p id="clause-1">First.</p><p>Second.</p><p id="clause-1">Dup.</p>
    <img src="x" onerror="window.pwned=2" alt="A chart"><h2>Scope</h2><p>Third.</p></body></html>`);
  const all = await ids(page);
  assert.deepEqual(all, ["purpose", "clause-1", "s1-p2", "clause-1-2", "s1-img1", "s2", "s2-p1"]);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.equal(errors.length, 0);
  await close();
});

test("documents without headings get sequential IDs", async () => {
  const { page, close } = await openPage();
  await upload(page, "plain.md", "First para.\n\nSecond para.\n\n- a\n- b\n");
  assert.deepEqual(await ids(page), ["p-1", "p-2", "li-1", "li-2"]);
  await close();
});

async function makeDocx() {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/_rels/document.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
  zip.file("word/styles.xml", `<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style></w:styles>`);
  const para = (text, style) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r><w:t>${text}</w:t></w:r></w:p>`;
  const cell = (t) => `<w:tc>${para(t)}</w:tc>`;
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
    ${para("Lone Working Policy", "Heading1")}${para("Purpose", "Heading2")}${para("Stay safe.")}
    ${para("Check-ins", "Heading2")}<w:tbl><w:tr>${cell("Task")}${cell("Interval")}</w:tr><w:tr>${cell("Site visit")}${cell("2 hours")}</w:tr></w:tbl>
  </w:body></w:document>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

test("docx uploads are converted and tagged", async () => {
  const { page, close } = await openPage();
  await upload(page, "lone.docx", await makeDocx());
  assert.deepEqual(await ids(page), ["doc-title", "s1", "s1-p1", "s2", "s2-t1-r1", "s2-t1-r2"]);
  await close();
});

test("the download contains the tagged HTML without demo markup", async () => {
  const { page, close } = await openPage();
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#download")]);
  assert.equal(download.suggestedFilename(), "Expenses-Travel-Policy-tagged.html");
  const html = fs.readFileSync(await download.path(), "utf8");
  assert.match(html, /<tr id="s4-t1-r1">/);
  assert.match(html, /<p id="s3-2-p1">/);
  assert.doesNotMatch(html, /id-badge|data-chunk/);
  await close();
});

test("Sonnet requests turn on server-side refusal fallback", async () => {
  const { page, requests, close } = await openPage({ reply: () => ({ answer: "A [s1-p1]", citations: ["s1-p1"] }) });
  assert.equal(await page.inputValue("#model"), "claude-sonnet-5-5", "Sonnet is the default");
  await ask(page, "q");
  assert.equal(requests[0].body.fallbacks, "default");
  assert.match(requests[0].headers["anthropic-beta"] || "", /server-side-fallback-2026-07-01/);
  await close();
});

test("an image-only paragraph does not use up a paragraph number", async () => {
  const { page, close } = await openPage();
  await upload(page, "img.html", `<h2>A</h2><p>One.</p><p><img src="x.png" alt="Chart"></p><p>Two.</p>`);
  assert.deepEqual(await ids(page), ["s1", "s1-p1", "s1-img1", "s1-p2"]);
  await close();
});

test("the example hybrid working docx is tagged", async () => {
  const { page, close } = await openPage();
  await page.setInputFiles("#fileInput", path.join(root, "examples/hybrid-working-policy.docx"));
  await page.waitForFunction(() => document.getElementById("docName").textContent.endsWith(".docx"));
  const all = await ids(page);
  for (const id of ["doc-title", "s2-li4", "s3-1-t1-head", "s3-1-t1-r4", "s4-t1-r5", "s5-img1", "s5-li4", "s5-p2", "s9-p1"]) {
    assert.ok(all.includes(id), `missing ${id}`);
  }
  assert.ok(!all.includes("s5-p3"));
  await close();
});

test("simulate incorrect citation works with no API key and flags the fake ID", async () => {
  const { page, requests, close } = await openPage({ withKey: false });
  await page.click("#simulateBtn");
  const card = page.locator("#history .card").first();
  assert.equal(await card.locator(".cite.invalid").count(), 1);
  const fake = await card.locator(".cite.invalid").textContent();
  assert.equal(fake, "s10-p2", "a section number past the end of the document");
  assert.match(await card.locator(".warn").textContent(), /s10-p2 is not in the document/);
  assert.match(await card.locator(".meta").textContent(), /no API call/);
  assert.equal(await page.locator("#doc .hl").count(), 1, "the real citation is still highlighted");
  assert.equal(requests.length, 0);
  await close();
});

test("simulate incorrect citation reuses the last real answer", async () => {
  const { page, close } = await openPage({ reply: () => ({ answer: "It is £200 [s4-t1-r1].", citations: ["s4-t1-r1"] }) });
  await ask(page, "Hotel limit in London?");
  await page.click("#simulateBtn");
  const card = page.locator("#history .card").first();
  assert.match(await card.locator(".q").textContent(), /Hotel limit in London\? \(simulated\)/);
  assert.deepEqual(await card.locator(".cite").allTextContents(), ["s4-t1-r1", "s10-p2"]);
  assert.deepEqual(await page.$$eval("#doc .hl", (els) => els.map((e) => e.id)), ["s4-t1-r1"]);
  await close();
});
