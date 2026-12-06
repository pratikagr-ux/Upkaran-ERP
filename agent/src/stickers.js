// A sticker on a Status photo ("Huge Demand", "Best Seller"…): a rounded label in the top-left corner, drawn with sharp.
// The font is bundled (assets/fonts, Roboto Bold, Apache 2.0) so it looks the same on the Mac and the Windows PC.
// If anything goes wrong the post goes out without the sticker — a sticker never stops a post.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const FONT = path.join(here, '../assets/fonts/Roboto-Bold.ttf');
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function addSticker(buf, { text, color = '#d32f2f' }) {
  const sharp = (await import('sharp')).default;
  const meta = await sharp(buf).metadata(), W = meta.width || 800, H = meta.height || 800;
  const fontPx = Math.max(22, Math.round(Math.min(W, H) * 0.062)), padX = Math.round(fontPx * 0.8), padY = Math.round(fontPx * 0.5);
  // the label text, rendered by sharp/pango with the bundled font
  const label = await sharp({ text: { text: `<span foreground="white">${esc(String(text).toUpperCase())}</span>`, font: `Roboto Bold ${fontPx}`, fontfile: FONT, rgba: true, dpi: 72 } }).png().toBuffer();
  const lm = await sharp(label).metadata(), bw = lm.width + padX * 2, bh = lm.height + padY * 2, r = Math.round(bh / 2);
  const bg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${bw + 8}" height="${bh + 8}"><rect x="6" y="7" width="${bw}" height="${bh}" rx="${r}" fill="#000" opacity="0.28"/><rect x="2" y="2" width="${bw}" height="${bh}" rx="${r}" fill="${esc(color)}" stroke="#fff" stroke-width="${Math.max(2, Math.round(fontPx / 10))}"/></svg>`);
  const margin = Math.round(Math.min(W, H) * 0.035);
  return sharp(buf).composite([{ input: bg, left: margin, top: margin }, { input: label, left: margin + 2 + padX, top: margin + 2 + padY }]).jpeg({ quality: 90 }).toBuffer();
}
