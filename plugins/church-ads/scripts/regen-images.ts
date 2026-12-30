#!/usr/bin/env bun
/**
 * Regenerate clean bilingual slide images for each ad in segments.json
 * using Gemini Nano Banana 3 (gemini-nano-banana-3), plus one square preview
 * WITHOUT any text per ad (preview-{slug}.png, shared by both languages; it
 * becomes the event's `preview` thumbnail in Sanity).
 *
 * A preview that fails (quota, model error, too small) never stops the run:
 * the flyers are still written, and the ads left without a preview file are
 * named at the end. apply-plan.ts publishes those events without one.
 *
 * Usage:
 *   bun run regen-images.ts --out <YYYYMMDD.church-ads dir>
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { homedir } from 'node:os';
import { GoogleGenAI } from '@google/genai';

function loadEnvD(): void {
  const envFile = join(homedir(), '.config', '.env.d');
  if (!existsSync(envFile)) return;
  const raw = readFileSync(envFile, 'utf8');
  for (const line of raw.split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

interface Ad {
  index: number;
  slug: string;
  page_indices: number[];
  regen_prompt: { en: string; ko: string };
}

const MODEL = 'gemini-nano-banana-3';

async function readAsBase64(path: string) {
  const buf = await readFile(path);
  return { mimeType: 'image/png', data: buf.toString('base64') };
}

async function regenerate(
  ai: GoogleGenAI,
  primaryPath: string,
  refPaths: string[],
  prompt: string,
  aspectRatio = '16:9',
): Promise<Buffer> {
  const parts: any[] = [{ text: prompt }, { inlineData: await readAsBase64(primaryPath) }];
  for (const r of refPaths) parts.push({ inlineData: await readAsBase64(r) });

  const res = await ai.models.generateContent({
    model: MODEL,
    contents: parts,
    config: {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { aspectRatio },
    },
  });

  const candidate = res.candidates?.[0];
  const respParts = candidate?.content?.parts || [];
  for (const p of respParts) {
    if (p.inlineData?.data) {
      return Buffer.from(p.inlineData.data, 'base64');
    }
  }
  const text = respParts.map((p) => p.text).filter(Boolean).join('\n');
  throw new Error(`No image returned. Text: ${text || '(none)'}`);
}

async function main() {
  loadEnvD();
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  if (outIdx < 0) throw new Error('Missing --out');
  const outDir = resolve(args[outIdx + 1]);

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY not set');

  await regenAll(new GoogleGenAI({ apiKey }), outDir);
}

// Split from main() so a test can pass a stub generator: no key, no paid call.
export async function regenAll(ai: GoogleGenAI, outDir: string) {
  const segPath = join(outDir, 'raw', 'segments.json');
  const { ads } = JSON.parse(readFileSync(segPath, 'utf8')) as { ads: Ad[] };
  console.log(`Regenerating ${ads.length} images...`);

  await mkdir(outDir, { recursive: true });

  const langs: ('en' | 'ko')[] = ['en', 'ko'];

  for (const ad of ads) {
    const pageFile = (n: number) => join(outDir, 'raw', `page-${String(n).padStart(2, '0')}.png`);
    const primary = pageFile(ad.page_indices[0]);
    const refs = ad.page_indices.slice(1).map(pageFile);
    for (const lang of langs) {
      const out = join(outDir, `regen-${ad.slug}.${lang}.png`);
      const prompt = strictPrompt(ad.regen_prompt[lang], lang);
      process.stdout.write(`  [${ad.index}/${ads.length}] ${ad.slug} (${lang})... `);
      try {
        const buf = await regenerate(ai, primary, refs, prompt);
        await writeFile(out, buf);
        console.log(`OK (${(buf.length / 1024).toFixed(0)} KB)`);
      } catch (err) {
        console.log(`FAIL: ${(err as Error).message}`);
      }
    }
    process.stdout.write(`  [${ad.index}/${ads.length}] ${ad.slug} (preview)... `);
    try {
      const buf = await regenerate(ai, primary, refs, previewPrompt(ad.regen_prompt.en), '1:1');
      // Imported here, not at the top: a broken sharp install may cost the
      // previews, never the flyers.
      const { width = 0, height = 0 } = await (await import('sharp')).default(buf).metadata();
      if (Math.min(width, height) < 800) throw new Error(`too small: ${width}x${height}, need at least 800x800`);
      await writeFile(previewFile(outDir, ad.slug), buf);
      console.log(`OK (${(buf.length / 1024).toFixed(0)} KB, ${width}x${height})`);
    } catch (err) {
      console.log(`FAIL: ${(err as Error).message}`);
    }
  }

  // Read off the disk, not off this run's failures: the file is what
  // apply-plan.ts will look for, and one left by an earlier run still counts.
  const noPreview = ads.filter((ad) => !existsSync(previewFile(outDir, ad.slug))).map((ad) => ad.slug);
  console.log(
    noPreview.length
      ? `\nNO PREVIEW for ${noPreview.length} of ${ads.length} ad(s): ${noPreview.join(', ')} — each would be published without a thumbnail.`
      : `\nPreview: all ${ads.length} ad(s) have one.`,
  );
  console.log('\nDone.');
}

function previewFile(outDir: string, slug: string): string {
  return join(outDir, `preview-${slug}.png`);
}

function previewPrompt(base: string): string {
  return `Create ONE square (1:1) picture that shows the SUBJECT of the church event described below. It is the small thumbnail of this event in a list.

CRITICAL: the picture carries NO letters and NO numbers at all, in any language or script. No words, no title, no caption, no date, no time, no price, no logo, no watermark, no name badge or name tag on any person, no QR code or barcode. Anything that would normally carry writing (a sign, banner, poster, book cover, screen, T-shirt) is left blank.

The slide photo and the description below are a reference for the subject, the mood and the colours ONLY. The description was written for a flyer and asks for text: ignore every request to render text, and copy no text from the photo.

One clear subject in the centre, simple composition that still reads at a small size.

Event description:
${base}`;
}

function strictPrompt(base: string, lang: 'en' | 'ko'): string {
  const langName = lang === 'en' ? 'English' : 'Korean (한국어)';
  const otherName = lang === 'en' ? 'Korean' : 'English';
  return `Render a church announcement slide with text EXCLUSIVELY in ${langName}. CRITICAL: Do NOT include any ${otherName} text — every word, label, heading, and body line must be in ${langName} only.

CRITICAL: Do NOT render any QR code, barcode, or scannable square matrix in the image. If the source slide contains a QR code, OMIT it entirely and leave that area as clean background. (Regenerated QR codes do not scan — the real sign-up link is provided separately as a clickable button, so the QR is unnecessary.) Do not draw QR-like noise or placeholder squares.

${base}`;
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
