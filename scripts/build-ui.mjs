// 构建单文件 MCP App HTML：用 esbuild 打包前端与 ext-apps SDK 并安全内联进 ui/dist/app.html。
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, transform } from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const result = await build({
  entryPoints: [path.join(ROOT, "ui", "src", "main.js")],
  bundle: true,
  minify: true,
  format: "esm",
  write: false,
  platform: "browser",
  target: ["es2022"],
});

const jsBundle = result.outputFiles[0].text;
const template = await fs.readFile(path.join(ROOT, "ui", "src", "app.html"), "utf-8");
const marker = "<!-- __INLINE_SCRIPT__ -->";
if (!template.includes(marker)) {
  throw new Error("模板缺少脚本占位符 <!-- __INLINE_SCRIPT__ -->");
}

// 使用回调函数替代字符串替换，避免 JS 源码里的 $& / $' 等被 replace() 误解析
const safeScript = `<script type="module">\n${jsBundle.replace(/<\/script>/gi, "<\\/script>")}\n</script>`;
const finalHtml = template.replace(marker, () => safeScript);

// 校验内联脚本文法完整性
const scriptMatch = finalHtml.match(/<script type="module">\n([\s\S]*?)\n<\/script>/);
if (!scriptMatch) {
  throw new Error("构建校验失败：未能提取内联脚本");
}
await transform(scriptMatch[1], { loader: "js", format: "esm" });

await fs.mkdir(path.join(ROOT, "ui", "dist"), { recursive: true });
await fs.writeFile(path.join(ROOT, "ui", "dist", "app.html"), finalHtml, "utf-8");
console.log(`Built ui/dist/app.html (${Buffer.byteLength(finalHtml, "utf-8")} bytes)`);
