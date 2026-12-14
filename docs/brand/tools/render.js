// Usage: node render.js <node_modules parent dir> <out_dir>
const { createRequire } = require('module');
const fs = require('fs');
const path = require('path');
const [, , modDir, out] = process.argv;
const req = createRequire(path.join(modDir, 'package.json'));
const { Resvg } = req('@resvg/resvg-js');
const pngToIco = req('png-to-ico');

const renders = JSON.parse(fs.readFileSync(path.join(out, 'renders.json'), 'utf8'));
fs.mkdirSync(path.join(out, 'png'), { recursive: true });
for (const [src, dst, size] of renders) {
  const svg = fs.readFileSync(path.join(out, 'svg', src), 'utf8');
  const fitTo = size > 0 ? { mode: 'width', value: size } : { mode: 'height', value: -size };
  const png = new Resvg(svg, { fitTo, font: { loadSystemFonts: false } }).render().asPng();
  fs.writeFileSync(path.join(out, dst), png);
}
(pngToIco.default || pngToIco)(
  ['16', '32', '48'].map((s) => path.join(out, `png/favicon-${s}.png`)),
).then((ico) => {
  fs.writeFileSync(path.join(out, 'favicon.ico'), ico);
  fs.unlinkSync(path.join(out, 'renders.json'));
  console.log(`png done: ${renders.length} files + favicon.ico`);
});
