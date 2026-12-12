// Генерирует src/bot-code.generated.js — строку с исходником воркера
// для страницы /code. Запускается автоматически перед npm run deploy.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "src", "index.js");
const dst = join(here, "..", "src", "bot-code.generated.js");

const source = readFileSync(src, "utf8");
const banner = "// Сгенерировано scripts/sync-code.mjs — не редактировать вручную.\n";
writeFileSync(dst, `${banner}export default ${JSON.stringify(source)};\n`, "utf8");

console.log(`synced ${src} -> ${dst} (${source.split("\n").length} lines)`);
