import worker from "../src/index.js";

const ctx = { waitUntil() {} };

const page = await worker.fetch(new Request("https://example.com/code"), {}, ctx);
const html = await page.text();
console.log("code status:", page.status, page.headers.get("content-type"));
console.log("html bytes:", html.length);
console.log("has title:", html.includes("Telegram Voice"));
console.log("has source:", html.includes("const TELEGRAM_API"));
console.log("escaped import:", html.includes("bot-code.generated.js"));

const raw = await worker.fetch(new Request("https://example.com/code.js"), {}, ctx);
const text = await raw.text();
console.log("code.js status:", raw.status, raw.headers.get("content-type"));
console.log("code.js lines:", text.split("\n").length);
console.log("code.js has source:", text.includes("const TELEGRAM_API"));
