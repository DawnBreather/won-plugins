#!/usr/bin/env bun
/**
 * Regenerate clean bilingual slide images for each ad in segments.json
 * using Gemini Nano Banana 3 (gemini-nano-banana-3).
 *
 * Flyers only: two generator calls per ad (EN, KO), never a preview. The
 * square text-free preview is rendered by regen-previews.ts, once
 * MERGE_PLAN.md says which ads need one.
 *
 * Usage:
 *   bun run regen-images.ts --out <YYYYMMDD.church-ads dir> [--only <slug>]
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

export function pageFile(outDir: string, n: number): string {
  return join(outDir, 'raw', `page-${String(n).padStart(2, '0')}.png`);
}

// `--only <slug>` renders one ad. A bare `--only` must not fall back to "every
// ad": that is a paid run nobody asked for.
export function onlyArg(args: string[]): string | undefined {
  const i = args.indexOf('--only');
  if (i < 0) return undefined;
  const slug = args[i + 1];
  if (!slug || slug.startsWith('--')) throw new Error('--only needs a slug');
  return slug;
}

// One request per call: with no httpOptions.retryOptions the SDK does not
// retry (pinned by preview.test.ts), so a run cannot exceed its call budget.
export function generator(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({ apiKey });
}

export async function regenerate(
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

  await regenAll(generator(apiKey), outDir, onlyArg(args));
}

// Split from main() so a test can pass a stub generator: no key, no paid call.
export async function regenAll(ai: GoogleGenAI, outDir: string, only?: string) {
  const segPath = join(outDir, 'raw', 'segments.json');
  const { ads: all } = JSON.parse(readFileSync(segPath, 'utf8')) as { ads: Ad[] };
  const ads = only ? all.filter((ad) => ad.slug === only) : all;
  // Exactly one: a slug that matches nothing would be a silent no-op, and a
  // duplicated slug would spend twice the calls `--only` was asked for.
  if (only && ads.length !== 1) {
    throw new Error(`--only "${only}": ${ads.length} ads have that slug, need exactly 1. Slugs: ${all.map((ad) => ad.slug).join(', ')}`);
  }
  console.log(`Regenerating ${ads.length} images...`);
  let calls = 0;

  await mkdir(outDir, { recursive: true });

  const langs: ('en' | 'ko')[] = ['en', 'ko'];

  for (const ad of ads) {
    const primary = pageFile(outDir, ad.page_indices[0]);
    const refs = ad.page_indices.slice(1).map((n) => pageFile(outDir, n));
    for (const lang of langs) {
      const out = join(outDir, `regen-${ad.slug}.${lang}.png`);
      const prompt = strictPrompt(ad.regen_prompt[lang], lang);
      process.stdout.write(`  [${ad.index}/${all.length}] ${ad.slug} (${lang})... `);
      calls++;
      try {
        const buf = await regenerate(ai, primary, refs, prompt);
        await writeFile(out, buf);
        console.log(`OK (${(buf.length / 1024).toFixed(0)} KB)`);
      } catch (err) {
        console.log(`FAIL: ${(err as Error).message}`);
      }
    }
  }

  console.log(`\nGenerator calls attempted: ${calls} (flyers only; regen-previews.ts renders the previews).`);
  console.log('\nDone.');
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
