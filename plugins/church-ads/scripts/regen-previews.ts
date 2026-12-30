#!/usr/bin/env bun
/**
 * Render the square text-free preview (preview-{slug}.png) for the ads of a
 * merge plan that need one. Runs AFTER MERGE_PLAN.md exists and BEFORE
 * apply-plan.ts, which uploads the file into the event's `preview` field.
 *
 * One generator call per preview, and only where one is needed:
 *   new or merge, target has no preview, no file yet -> render
 *   skip                                             -> nothing
 *   target document already has a preview            -> nothing
 *   preview-{slug}.png already on disk               -> nothing
 *   target document could not be read                -> nothing, named as undecided
 * So a re-run after a failure renders only what is still missing, and this
 * script never renders a flyer.
 *
 * It only READS Sanity (the published document, no token). A failure here
 * blocks nothing: apply-plan.ts publishes such an event without a preview.
 *
 * Usage:
 *   bun run regen-previews.ts --out <YYYYMMDD.church-ads dir> --studio-env <path to studio/.env> [--only <slug>]
 */
import { readFileSync, existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { GoogleGenAI } from '@google/genai';
import { createClient } from '@sanity/client';
import sharp from 'sharp';
import { generator, regenerate, pageFile, onlyArg } from './regen-images';
import { loadEnv, parsePlan, targetIdOf, previewFile, type PlanEntry } from './apply-plan';

interface Ad {
  index: number;
  slug: string;
  page_indices: number[];
  regen_prompt: { en: string; ko: string };
}

type Reader = Pick<ReturnType<typeof createClient>, 'fetch'>;

// Split from main() so a test can pass a counting generator and a stub reader.
export async function regenPreviews(ai: GoogleGenAI, client: Reader, outDir: string, only?: string) {
  const planPath = join(outDir, 'MERGE_PLAN.md');
  if (!existsSync(planPath)) {
    throw new Error(`MERGE_PLAN.md not found at ${planPath}: previews are rendered after the merge plan exists`);
  }
  const plan = parsePlan(readFileSync(planPath, 'utf8'));
  const { ads } = JSON.parse(readFileSync(join(outDir, 'raw', 'segments.json'), 'utf8')) as { ads: Ad[] };
  const adByIndex = new Map(ads.map((a) => [a.index, a]));
  // apply-plan.ts names files and targets by the AD's slug; the plan's is a label.
  const slugOf = (e: PlanEntry) => adByIndex.get(e.ad_index)?.slug ?? e.slug;
  const entries = only ? plan.filter((e) => slugOf(e) === only) : plan;
  // Exactly one, as in regen-images.ts: no silent no-op, no doubled spend.
  if (only && entries.length !== 1) {
    throw new Error(`--only "${only}": ${entries.length} plan entries have that slug, need exactly 1. Slugs: ${plan.map(slugOf).join(', ')}`);
  }

  const rendered: string[] = [];
  const notNeeded: string[] = [];
  const failed: string[] = [];
  const undecided: string[] = [];
  let calls = 0;

  for (const entry of entries) {
    const ad = adByIndex.get(entry.ad_index);
    const slug = slugOf(entry);
    const note = (list: string[], verdict: string, why: string) => {
      list.push(`${slug} (${why})`);
      console.log(`[${entry.ad_index}] ${slug} — ${verdict}: ${why}`);
    };

    if (entry.action === 'skip') {
      note(notNeeded, 'not needed', 'skip');
      continue;
    }
    if (!ad) {
      note(notNeeded, 'not needed', 'ad not in segments.json, apply-plan.ts skips it');
      continue;
    }
    const file = previewFile(outDir, ad.slug);
    if (existsSync(file)) {
      note(notNeeded, 'not needed', 'file already there');
      continue;
    }

    const targetId = targetIdOf(entry, ad);
    let target: { hasPreview: boolean } | null;
    try {
      target = await client.fetch<{ hasPreview: boolean } | null>(
        `*[_id == $id][0]{ "hasPreview": defined(preview.asset._ref) }`,
        { id: targetId },
      );
    } catch (err) {
      note(undecided, 'UNDECIDED, not rendered', `target ${targetId} could not be read: ${(err as Error).message}`);
      continue;
    }
    // A merge target must exist. "Not found" by a read without a token may
    // also mean "not visible", and neither is "has no preview".
    if (!target && entry.action !== 'new') {
      note(undecided, 'UNDECIDED, not rendered', `merge target ${targetId} not found by the read`);
      continue;
    }
    if (target?.hasPreview) {
      note(notNeeded, 'not needed', `target ${targetId} has one`);
      continue;
    }

    process.stdout.write(`[${entry.ad_index}] ${slug} — rendering... `);
    calls++;
    try {
      const buf = await regenerate(
        ai,
        pageFile(outDir, ad.page_indices[0]),
        ad.page_indices.slice(1).map((n) => pageFile(outDir, n)),
        previewPrompt(ad.regen_prompt.en),
        '1:1',
      );
      const { width = 0, height = 0 } = await sharp(buf).metadata();
      if (Math.min(width, height) < 800) throw new Error(`too small: ${width}x${height}, need at least 800x800`);
      await writeFile(file, buf);
      rendered.push(slug);
      console.log(`OK (${(buf.length / 1024).toFixed(0)} KB, ${width}x${height})`);
    } catch (err) {
      failed.push(`${slug} (${(err as Error).message})`);
      console.log(`FAIL: ${(err as Error).message}`);
    }
  }

  const line = (label: string, list: string[]) => console.log(`  ${label} (${list.length}): ${list.join('; ') || '-'}`);
  console.log(`\nPreviews: ${entries.length} plan entr${entries.length === 1 ? 'y' : 'ies'} looked at, ${calls} generator call(s) attempted.`);
  line('rendered', rendered);
  line('not needed', notNeeded);
  line('FAILED', failed);
  line('UNDECIDED, not rendered', undecided);
  if (failed.length || undecided.length) {
    console.log('  FAILED and UNDECIDED events are published without a preview unless this step is run again first; a re-run renders only what is still missing.');
  }
  console.log('\nDone.');
}

function previewPrompt(base: string): string {
  return `Create ONE square (1:1) picture that shows the SUBJECT of the church event described below. It is the small thumbnail of this event in a list.

CRITICAL: the picture carries NO letters and NO numbers at all, in any language or script. No words, no title, no caption, no date, no time, no price, no logo, no watermark, no name badge or name tag on any person, no QR code or barcode. Anything that would normally carry writing (a sign, banner, poster, book cover, screen, T-shirt) is left blank.

The slide photo and the description below are a reference for the subject, the mood and the colours ONLY. The description was written for a flyer and asks for text: ignore every request to render text, and copy no text from the photo.

One clear subject in the centre, simple composition that still reads at a small size.

Event description:
${base}`;
}

async function main() {
  loadEnv(join(homedir(), '.config', '.env.d'));
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  if (outIdx < 0) throw new Error('Missing --out');
  const outDir = resolve(args[outIdx + 1]);
  const seIdx = args.indexOf('--studio-env');
  if (seIdx >= 0) loadEnv(resolve(args[seIdx + 1]));
  const only = onlyArg(args);

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY not set');
  const projectId = process.env.SANITY_STUDIO_PROJECT_ID;
  if (!projectId) throw new Error('SANITY_STUDIO_PROJECT_ID not set (pass --studio-env)');

  // No token on purpose: this step only reads the published document, the
  // dataset is public, and a client without a token cannot write.
  const client = createClient({ projectId, dataset: 'production', apiVersion: '2025-01-01', useCdn: false });

  await regenPreviews(generator(apiKey), client, outDir, only);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
