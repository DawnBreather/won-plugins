/**
 * Dry run of the `preview` step: a stub image generator and a recording Sanity
 * client stand in for the real ones, so this makes no paid call, no upload and
 * no mutation, and needs neither a key nor the network.
 *
 *   bun test scripts/preview.test.ts
 */
import { test, expect, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { regenAll } from './regen-images';
import { applyPlan } from './apply-plan';

/** Runs `fn` with console.log still printing, and returns every line it printed. */
async function printed(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => {
    lines.push(a.join(' '));
    log(...a);
  };
  try {
    await fn();
  } finally {
    console.log = log;
  }
  return lines.join('\n');
}

// Removed by exact path when the file is done, also after a failed test.
const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function outDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'church-ads-preview-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'raw'));
  return dir;
}

test('regen-images: a failed preview keeps the flyers and is named', async () => {
  const dir = outDir();
  const ads = ['picnic', 'quota', 'tiny'].map((slug, i) => ({
    index: i + 1,
    slug,
    page_indices: [1],
    regen_prompt: { en: `Flyer for ${slug}, titled "Summer ${slug}", July 12 at 1 PM.`, ko: `${slug} 전단` },
  }));
  writeFileSync(join(dir, 'raw', 'segments.json'), JSON.stringify({ ads }));
  writeFileSync(join(dir, 'raw', 'page-01.png'), 'slide');

  const calls: { aspectRatio: string; prompt: string }[] = [];
  const ai = {
    models: {
      generateContent: async ({ contents, config }: any) => {
        const prompt: string = contents[0].text;
        const aspectRatio: string = config.imageConfig.aspectRatio;
        calls.push({ aspectRatio, prompt });
        const square = aspectRatio === '1:1';
        if (square && prompt.includes('quota')) throw new Error('429 RESOURCE_EXHAUSTED: quota exceeded');
        const side = square && prompt.includes('tiny') ? 512 : 1024;
        const png = await sharp({ create: { width: side, height: side, channels: 3, background: '#888' } })
          .png()
          .toBuffer();
        return { candidates: [{ content: { parts: [{ inlineData: { data: png.toString('base64') } }] } }] };
      },
    },
  };

  const out = await printed(() => regenAll(ai as any, dir));

  for (const slug of ['picnic', 'quota', 'tiny']) {
    expect(existsSync(join(dir, `regen-${slug}.en.png`))).toBe(true);
    expect(existsSync(join(dir, `regen-${slug}.ko.png`))).toBe(true);
  }
  expect(existsSync(join(dir, 'preview-picnic.png'))).toBe(true);
  expect(existsSync(join(dir, 'preview-quota.png'))).toBe(false);
  expect(existsSync(join(dir, 'preview-tiny.png'))).toBe(false);
  expect(out).toContain('FAIL: 429 RESOURCE_EXHAUSTED: quota exceeded');
  expect(out).toContain('FAIL: too small: 512x512, need at least 800x800');
  expect(out).toContain('NO PREVIEW for 2 of 3 ad(s): quota, tiny');

  const flyers = calls.filter((c) => c.aspectRatio === '16:9');
  const previews = calls.filter((c) => c.aspectRatio === '1:1');
  expect(flyers.length).toBe(6);
  expect(previews.length).toBe(3);
  for (const c of previews) expect(c.prompt).toContain('NO letters and NO numbers at all');
  expect(previews[0].prompt).toContain('Flyer for picnic, titled "Summer picnic", July 12 at 1 PM.');
  for (const c of flyers) expect(c.prompt).not.toContain('NO letters');
});

test('apply-plan: what is uploaded and written to `preview`, case by case', async () => {
  const dir = outDir();
  const cases: [slug: string, action: string, hasPreviewFile: boolean][] = [
    ['a-new-with-preview', 'new', true],
    ['b-new-preview-missing', 'new', false],
    ['c-merge-doc-has-preview', 'merge: existing-c', true],
    ['d-merge-doc-has-none', 'merge: existing-d', true],
    ['e-skip', 'skip', true],
    ['f-new-again-doc-has-preview', 'new', true],
    ['g-new-upload-refused', 'new', true],
  ];
  const text = { en: 'x', ko: 'x' };
  const ads = cases.map(([slug], i) => ({
    index: i + 1,
    slug,
    category_key: 'general',
    title: text,
    date: '2027-01-10',
    time: '1 PM',
    location: text,
    description: text,
    full_description: text,
    links: [],
  }));
  writeFileSync(join(dir, 'raw', 'segments.json'), JSON.stringify({ ads }));
  writeFileSync(
    join(dir, 'MERGE_PLAN.md'),
    cases.map(([slug, action], i) => `\`\`\`yaml\nad_index: ${i + 1}\nslug: ${slug}\naction: ${action}\n\`\`\`\n`).join('\n'),
  );
  for (const [slug, , hasPreviewFile] of cases) {
    writeFileSync(join(dir, `regen-${slug}.en.png`), 'en');
    writeFileSync(join(dir, `regen-${slug}.ko.png`), 'ko');
    if (hasPreviewFile) writeFileSync(join(dir, `preview-${slug}.png`), 'preview');
  }

  // The made-up state of Sanity: which documents already carry a preview.
  const image = (ref: string) => ({ _type: 'image', asset: { _type: 'reference', _ref: ref } });
  const editors = { ...image('image-EDITORS-PICK-900x900-jpg'), hotspot: { x: 0.3, y: 0.6 } };
  const earlier = image('image-EARLIER-RUN-1024x1024-png');
  const previewOnDoc: Record<string, unknown> = {
    'existing-c': editors,
    'event-f-new-again-doc-has-preview': earlier,
  };

  const uploads: string[] = [];
  const writes: Record<string, { op: string; doc: any }> = {};
  const record = (op: string, id: string, doc: any) => {
    writes[id] = { op, doc };
    const ref = (img: any) => img?.asset?._ref ?? 'none';
    console.log(
      `  DRY WRITE ${op} ${id}: images[0].en=${ref(doc.images?.[0]?.en)} images[0].ko=${ref(doc.images?.[0]?.ko)} ` +
        `preview=${'preview' in doc ? ref(doc.preview) : '(field not in this write)'}`,
    );
  };
  const client = {
    fetch: async (query: string, params?: { id: string }) => {
      if (query.includes('_type == "category"')) return [{ key: 'general', id: 'category-general' }];
      if (query.includes('primary == true')) return [];
      if (query.includes('.alsoShowIn')) return null;
      if (query.includes('.preview')) return previewOnDoc[params!.id] ?? null;
      throw new Error(`unexpected query: ${query}`);
    },
    assets: {
      upload: async (_kind: string, stream: AsyncIterable<Buffer>, opts: { filename: string }) => {
        // Read to the end, as the real client does, so no open is still pending
        // when the folder is removed.
        let bytes = 0;
        for await (const chunk of stream) bytes += chunk.length;
        if (opts.filename === 'preview-g-new-upload-refused.png') throw new Error('400 Invalid image');
        uploads.push(opts.filename);
        console.log(`    DRY UPLOAD ${opts.filename} (${bytes} bytes)`);
        return { _id: `image-FAKE-${opts.filename}` };
      },
    },
    createOrReplace: async (doc: any) => record('createOrReplace', doc._id, doc),
    patch: (id: string) => ({ set: (fields: any) => ({ commit: async () => record('patch.set', id, fields) }) }),
  };

  const out = await printed(() => applyPlan(client as any, dir));

  expect(uploads).toEqual([
    'regen-a-new-with-preview.en.png',
    'regen-a-new-with-preview.ko.png',
    'preview-a-new-with-preview.png',
    'regen-b-new-preview-missing.en.png',
    'regen-b-new-preview-missing.ko.png',
    'regen-c-merge-doc-has-preview.en.png',
    'regen-c-merge-doc-has-preview.ko.png',
    'regen-d-merge-doc-has-none.en.png',
    'regen-d-merge-doc-has-none.ko.png',
    'preview-d-merge-doc-has-none.png',
    'regen-f-new-again-doc-has-preview.en.png',
    'regen-f-new-again-doc-has-preview.ko.png',
    'regen-g-new-upload-refused.en.png',
    'regen-g-new-upload-refused.ko.png',
  ]);
  expect(Object.keys(writes)).toEqual([
    'event-a-new-with-preview',
    'event-b-new-preview-missing',
    'existing-c',
    'existing-d',
    'event-f-new-again-doc-has-preview',
    'event-g-new-upload-refused',
  ]);

  // (a) new, file present: uploaded and written.
  expect(writes['event-a-new-with-preview'].op).toBe('createOrReplace');
  expect(writes['event-a-new-with-preview'].doc.preview).toEqual(image('image-FAKE-preview-a-new-with-preview.png'));
  // (b) new, file missing: still published with both flyers, no preview field.
  expect(writes['event-b-new-preview-missing'].op).toBe('createOrReplace');
  expect('preview' in writes['event-b-new-preview-missing'].doc).toBe(false);
  expect(writes['event-b-new-preview-missing'].doc.images[0].en).toEqual(image('image-FAKE-regen-b-new-preview-missing.en.png'));
  expect(writes['event-b-new-preview-missing'].doc.images[0].ko).toEqual(image('image-FAKE-regen-b-new-preview-missing.ko.png'));
  // (c) merge, document has a preview: the patch does not carry the field at all.
  expect(writes['existing-c'].op).toBe('patch.set');
  expect('preview' in writes['existing-c'].doc).toBe(false);
  // (d) merge, document has none: uploaded and set.
  expect(writes['existing-d'].op).toBe('patch.set');
  expect(writes['existing-d'].doc.preview).toEqual(image('image-FAKE-preview-d-merge-doc-has-none.png'));
  // `new` over a document that already has one: createOrReplace re-sends it untouched.
  expect(writes['event-f-new-again-doc-has-preview'].doc.preview).toEqual(earlier);
  // A refused preview upload does not stop the event.
  expect('preview' in writes['event-g-new-upload-refused'].doc).toBe(false);
  expect(writes['event-g-new-upload-refused'].doc.images[0].en).toEqual(image('image-FAKE-regen-g-new-upload-refused.en.png'));

  expect(out).toContain(
    'Published WITHOUT a preview (2):\n' +
      '  [2] b-new-preview-missing -> event-b-new-preview-missing\n' +
      '  [7] g-new-upload-refused -> event-g-new-upload-refused',
  );
});
