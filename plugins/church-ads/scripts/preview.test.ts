/**
 * Dry run of the flyer run, the preview step and the `preview` write: a counting
 * stub generator and stub Sanity clients stand in for the real ones, so this
 * makes no paid call, no upload and no mutation, and needs neither a key nor
 * the network.
 *
 *   bun test scripts/preview.test.ts
 */
import { test, expect, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { regenAll, regenerate, generator } from './regen-images';
import { regenPreviews } from './regen-previews';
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

/** A made-up out dir: segments.json, one slide photo and MERGE_PLAN.md. */
function fixture(cases: [slug: string, action: string][]): string {
  const dir = mkdtempSync(join(tmpdir(), 'church-ads-preview-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'raw'));
  const text = { en: 'x', ko: 'x' };
  const ads = cases.map(([slug], i) => ({
    index: i + 1,
    slug,
    page_indices: [1],
    regen_prompt: { en: `Flyer for <<${slug}>>, titled "Summer", July 12 at 1 PM.`, ko: `<<${slug}>> 전단` },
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
  writeFileSync(join(dir, 'raw', 'page-01.png'), 'slide');
  writeFileSync(
    join(dir, 'MERGE_PLAN.md'),
    cases.map(([slug, action], i) => `\`\`\`yaml\nad_index: ${i + 1}\nslug: ${slug}\naction: ${action}\n\`\`\`\n`).join('\n'),
  );
  return dir;
}

/**
 * The stub generator. It counts every call by ad and by kind (16:9 = flyer,
 * 1:1 = preview), so a test asserts the NUMBER of calls. It fails for the slugs
 * in `failFor` and answers 512x512 for those in `smallFor`.
 */
function countingGenerator(opts: { failFor?: string[]; smallFor?: string[]; colour?: string } = {}) {
  const calls: Record<string, { flyer: number; preview: number }> = {};
  const prompts: { kind: 'flyer' | 'preview'; prompt: string }[] = [];
  const of = (slug: string) => (calls[slug] ??= { flyer: 0, preview: 0 });
  const ai = {
    models: {
      generateContent: async ({ contents, config }: any) => {
        const prompt: string = contents[0].text;
        const slug = prompt.match(/<<(.+?)>>/)![1];
        const kind = config.imageConfig.aspectRatio === '1:1' ? 'preview' : 'flyer';
        of(slug)[kind]++;
        prompts.push({ kind, prompt });
        if (opts.failFor?.includes(slug)) throw new Error('429 RESOURCE_EXHAUSTED: quota exceeded');
        const side = opts.smallFor?.includes(slug) ? 512 : 1024;
        const png = await sharp({ create: { width: side, height: side, channels: 3, background: opts.colour ?? '#888' } })
          .png()
          .toBuffer();
        return { candidates: [{ content: { parts: [{ inlineData: { data: png.toString('base64') } }] } }] };
      },
    },
  };
  const total = (kind: 'flyer' | 'preview') => Object.values(calls).reduce((n, c) => n + c[kind], 0);
  const show = (label: string, slugs: string[]) => {
    console.log(`  DRY generator calls [${label}]: flyer=${total('flyer')} preview=${total('preview')}`);
    for (const slug of slugs) console.log(`      ${slug}: flyer=${of(slug).flyer} preview=${of(slug).preview}`);
  };
  return { ai: ai as any, of, total, show, prompts };
}

/** The stub reader of Sanity: which targets have a preview, which cannot be read. */
function reader(docs: Record<string, { hasPreview: boolean } | Error> = {}) {
  const reads: string[] = [];
  const client = {
    fetch: async (query: string, { id }: { id: string }) => {
      if (!query.includes('defined(preview.asset._ref)')) throw new Error(`unexpected query: ${query}`);
      reads.push(id);
      const doc = docs[id];
      if (doc instanceof Error) throw doc;
      return doc ?? null;
    },
  };
  return { client: client as any, reads };
}

test('flyer run: two calls per ad, never a preview', async () => {
  const slugs = ['picnic', 'retreat', 'choir'];
  const dir = fixture(slugs.map((slug) => [slug, 'new']));
  const gen = countingGenerator();

  const out = await printed(() => regenAll(gen.ai, dir));
  gen.show('flyer run, 3 ads', slugs);

  expect(gen.total('flyer')).toBe(6);
  expect(gen.total('preview')).toBe(0);
  for (const slug of slugs) {
    expect(gen.of(slug)).toEqual({ flyer: 2, preview: 0 });
    expect(existsSync(join(dir, `regen-${slug}.en.png`))).toBe(true);
    expect(existsSync(join(dir, `regen-${slug}.ko.png`))).toBe(true);
    expect(existsSync(join(dir, `preview-${slug}.png`))).toBe(false);
  }
  for (const p of gen.prompts) expect(p.prompt).not.toContain('NO letters');
  expect(out).toContain('Generator calls attempted: 6 (flyers only');
});

test('flyer run --only: exactly two calls for that ad, also when both fail', async () => {
  const slugs = ['picnic', 'retreat', 'choir'];
  const dir = fixture(slugs.map((slug) => [slug, 'new']));

  const gen = countingGenerator();
  const out = await printed(() => regenAll(gen.ai, dir, 'retreat'));
  gen.show('flyer run --only retreat', slugs);
  expect(gen.of('retreat')).toEqual({ flyer: 2, preview: 0 });
  expect(gen.total('flyer')).toBe(2);
  expect(gen.total('preview')).toBe(0);
  expect(existsSync(join(dir, 'regen-retreat.en.png'))).toBe(true);
  expect(existsSync(join(dir, 'regen-retreat.ko.png'))).toBe(true);
  expect(existsSync(join(dir, 'regen-picnic.en.png'))).toBe(false);
  expect(existsSync(join(dir, 'regen-choir.ko.png'))).toBe(false);
  expect(out).toContain('Generator calls attempted: 2 (flyers only');

  // No retry in this code: two failing calls stay two calls.
  const failing = countingGenerator({ failFor: ['choir'] });
  await printed(() => regenAll(failing.ai, dir, 'choir'));
  failing.show('flyer run --only choir, both calls fail', slugs);
  expect(failing.total('flyer')).toBe(2);
  expect(failing.total('preview')).toBe(0);
  expect(existsSync(join(dir, 'regen-choir.en.png'))).toBe(false);

  // A slug that matches nothing is refused, not a silent run of zero calls.
  const none = countingGenerator();
  await expect(regenAll(none.ai, dir, 'nope')).rejects.toThrow('--only "nope": 0 ads have that slug');
  expect(none.total('flyer') + none.total('preview')).toBe(0);

  // A duplicated slug would spend four calls where two were asked for.
  const twice = fixture([
    ['dup', 'new'],
    ['dup', 'new'],
  ]);
  await expect(regenAll(none.ai, twice, 'dup')).rejects.toThrow('--only "dup": 2 ads have that slug, need exactly 1');
  expect(none.total('flyer') + none.total('preview')).toBe(0);
});

test('preview step: one call where a preview is needed, none anywhere else', async () => {
  const cases: [string, string][] = [
    ['a-new', 'new'],
    ['b-skip', 'skip'],
    ['c-merge-doc-has-preview', 'merge: existing-c'],
    ['d-merge-doc-has-none', 'merge: existing-d'],
    ['e-new-doc-has-preview', 'new'],
    ['f-read-fails', 'merge: existing-f'],
    ['g-file-on-disk', 'new'],
    ['h-merge-target-missing', 'merge: gone-h'],
    ['i-new-too-small', 'new'],
  ];
  const slugs = cases.map(([slug]) => slug);
  const dir = fixture(cases);
  writeFileSync(join(dir, 'preview-g-file-on-disk.png'), 'left by an earlier run');
  const sanity = reader({
    'existing-c': { hasPreview: true },
    'existing-d': { hasPreview: false },
    'event-e-new-doc-has-preview': { hasPreview: true },
    'existing-f': new Error('connect ECONNREFUSED'),
  });
  const gen = countingGenerator({ smallFor: ['i-new-too-small'] });

  const out = await printed(() => regenPreviews(gen.ai, sanity.client, dir));
  gen.show('preview step, 9 plan entries', slugs);

  expect(gen.of('a-new')).toEqual({ flyer: 0, preview: 1 });
  expect(gen.of('b-skip')).toEqual({ flyer: 0, preview: 0 });
  expect(gen.of('c-merge-doc-has-preview')).toEqual({ flyer: 0, preview: 0 });
  expect(gen.of('d-merge-doc-has-none')).toEqual({ flyer: 0, preview: 1 });
  expect(gen.of('e-new-doc-has-preview')).toEqual({ flyer: 0, preview: 0 });
  expect(gen.of('f-read-fails')).toEqual({ flyer: 0, preview: 0 });
  expect(gen.of('g-file-on-disk')).toEqual({ flyer: 0, preview: 0 });
  expect(gen.of('h-merge-target-missing')).toEqual({ flyer: 0, preview: 0 });
  expect(gen.of('i-new-too-small')).toEqual({ flyer: 0, preview: 1 });
  expect(gen.total('preview')).toBe(3);
  expect(gen.total('flyer')).toBe(0);

  // A skip and a file on disk are decided without asking Sanity.
  expect(sanity.reads).toEqual([
    'event-a-new',
    'existing-c',
    'existing-d',
    'event-e-new-doc-has-preview',
    'existing-f',
    'gone-h',
    'event-i-new-too-small',
  ]);
  expect(existsSync(join(dir, 'preview-a-new.png'))).toBe(true);
  expect(existsSync(join(dir, 'preview-d-merge-doc-has-none.png'))).toBe(true);
  for (const slug of ['b-skip', 'c-merge-doc-has-preview', 'e-new-doc-has-preview', 'f-read-fails', 'h-merge-target-missing', 'i-new-too-small']) {
    expect(existsSync(join(dir, `preview-${slug}.png`))).toBe(false);
  }
  expect(readFileSync(join(dir, 'preview-g-file-on-disk.png'), 'utf8')).toBe('left by an earlier run');
  expect(gen.prompts.length).toBe(3);
  expect(gen.prompts[0].prompt).toContain('NO letters and NO numbers at all');
  expect(gen.prompts[0].prompt).toContain('Flyer for <<a-new>>, titled "Summer", July 12 at 1 PM.');

  expect(out).toContain('Previews: 9 plan entries looked at, 3 generator call(s) attempted.');
  expect(out).toContain('  rendered (2): a-new; d-merge-doc-has-none');
  expect(out).toContain(
    '  not needed (4): b-skip (skip); c-merge-doc-has-preview (target existing-c has one); ' +
      'e-new-doc-has-preview (target event-e-new-doc-has-preview has one); g-file-on-disk (file already there)',
  );
  expect(out).toContain('  FAILED (1): i-new-too-small (too small: 512x512, need at least 800x800)');
  expect(out).toContain(
    '  UNDECIDED, not rendered (2): f-read-fails (target existing-f could not be read: connect ECONNREFUSED); ' +
      'h-merge-target-missing (merge target gone-h not found by the read)',
  );
});

test('preview step: a retry renders only the one that failed, and no flyer', async () => {
  const slugs = ['x-ok', 'y-quota', 'z-ok'];
  const dir = fixture(slugs.map((slug) => [slug, 'new']));
  for (const slug of slugs) {
    writeFileSync(join(dir, `regen-${slug}.en.png`), `ready flyer ${slug} en`);
    writeFileSync(join(dir, `regen-${slug}.ko.png`), `ready flyer ${slug} ko`);
  }

  const first = countingGenerator({ failFor: ['y-quota'] });
  const out1 = await printed(() => regenPreviews(first.ai, reader().client, dir));
  first.show('preview step, first run, y-quota fails', slugs);
  expect(first.total('preview')).toBe(3);
  expect(first.total('flyer')).toBe(0);
  expect(out1).toContain('  rendered (2): x-ok; z-ok');
  expect(out1).toContain('  FAILED (1): y-quota (429 RESOURCE_EXHAUSTED: quota exceeded)');
  expect(existsSync(join(dir, 'preview-y-quota.png'))).toBe(false);

  const snapshot = (slug: string) => {
    const file = join(dir, `preview-${slug}.png`);
    return { bytes: readFileSync(file).toString('base64'), mtimeMs: statSync(file).mtimeMs };
  };
  const before = { x: snapshot('x-ok'), z: snapshot('z-ok') };

  // Another colour, so a re-render of x or z would change their bytes.
  const retry = countingGenerator({ colour: '#c00' });
  const out2 = await printed(() => regenPreviews(retry.ai, reader().client, dir));
  retry.show('preview step, retry', slugs);
  expect(retry.of('y-quota')).toEqual({ flyer: 0, preview: 1 });
  expect(retry.of('x-ok')).toEqual({ flyer: 0, preview: 0 });
  expect(retry.of('z-ok')).toEqual({ flyer: 0, preview: 0 });
  expect(retry.total('preview')).toBe(1);
  expect(retry.total('flyer')).toBe(0);
  expect(existsSync(join(dir, 'preview-y-quota.png'))).toBe(true);
  expect({ x: snapshot('x-ok'), z: snapshot('z-ok') }).toEqual(before);
  for (const slug of slugs) {
    expect(readFileSync(join(dir, `regen-${slug}.en.png`), 'utf8')).toBe(`ready flyer ${slug} en`);
    expect(readFileSync(join(dir, `regen-${slug}.ko.png`), 'utf8')).toBe(`ready flyer ${slug} ko`);
  }
  expect(out2).toContain('Previews: 3 plan entries looked at, 1 generator call(s) attempted.');
  expect(out2).toContain('  rendered (1): y-quota');
  expect(out2).toContain('  not needed (2): x-ok (file already there); z-ok (file already there)');
});

test('preview step --only: exactly one call for that ad, also when it fails', async () => {
  const slugs = ['picnic', 'retreat', 'choir'];
  const dir = fixture(slugs.map((slug) => [slug, 'new']));

  const gen = countingGenerator();
  const sanity = reader();
  const out = await printed(() => regenPreviews(gen.ai, sanity.client, dir, 'retreat'));
  gen.show('preview step --only retreat', slugs);
  expect(gen.of('retreat')).toEqual({ flyer: 0, preview: 1 });
  expect(gen.total('preview')).toBe(1);
  expect(gen.total('flyer')).toBe(0);
  expect(sanity.reads).toEqual(['event-retreat']);
  expect(existsSync(join(dir, 'preview-retreat.png'))).toBe(true);
  expect(existsSync(join(dir, 'preview-picnic.png'))).toBe(false);
  expect(existsSync(join(dir, 'preview-choir.png'))).toBe(false);
  expect(out).toContain('Previews: 1 plan entry looked at, 1 generator call(s) attempted.');

  // No retry in this code: one failing call stays one call.
  const failing = countingGenerator({ failFor: ['choir'] });
  await printed(() => regenPreviews(failing.ai, reader().client, dir, 'choir'));
  failing.show('preview step --only choir, the call fails', slugs);
  expect(failing.total('preview')).toBe(1);
  expect(failing.total('flyer')).toBe(0);
  expect(existsSync(join(dir, 'preview-choir.png'))).toBe(false);

  const none = countingGenerator();
  const unread = reader();
  await expect(regenPreviews(none.ai, unread.client, dir, 'nope')).rejects.toThrow(
    '--only "nope": 0 plan entries have that slug',
  );
  const twice = fixture([
    ['dup', 'new'],
    ['dup', 'new'],
  ]);
  await expect(regenPreviews(none.ai, unread.client, twice, 'dup')).rejects.toThrow(
    '--only "dup": 2 plan entries have that slug, need exactly 1',
  );
  expect(none.total('flyer') + none.total('preview')).toBe(0);
  expect(unread.reads).toEqual([]);
});

test('command line: --only reaches both scripts, and a bare --only is refused', () => {
  // Every entry is a skip and the slide photo is gone, so even a script that
  // ignored --only could reach neither Sanity nor the generator from here.
  const dir = fixture([
    ['picnic', 'skip'],
    ['retreat', 'skip'],
  ]);
  rmSync(join(dir, 'raw', 'page-01.png'));
  const run = (script: string, ...args: string[]) => {
    const r = Bun.spawnSync({
      cmd: [process.execPath, 'run', join(import.meta.dir, script), ...args],
      // Its own HOME: no ~/.config/.env.d, so no real key is ever loaded.
      env: { PATH: process.env.PATH ?? '', HOME: dir, GEMINI_API_KEY: 'not-a-key', SANITY_STUDIO_PROJECT_ID: 'notaproj' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const text = r.stdout.toString() + r.stderr.toString();
    const error = text.split('\n').find((l) => l.startsWith('error: ')) ?? '(no error line)';
    console.log(`  DRY ${script} ${args.join(' ').replace(dir, '<tmp>')} -> exit ${r.exitCode}, ${error}`);
    return { exitCode: r.exitCode, text };
  };

  for (const [script, noun] of [
    ['regen-images.ts', 'ads'],
    ['regen-previews.ts', 'plan entries'],
  ]) {
    const unknown = run(script, '--out', dir, '--only', 'nope');
    expect(unknown.exitCode).toBe(1);
    expect(unknown.text).toContain(`--only "nope": 0 ${noun} have that slug, need exactly 1. Slugs: picnic, retreat`);

    const bare = run(script, '--out', dir, '--only');
    expect(bare.exitCode).toBe(1);
    expect(bare.text).toContain('--only needs a slug');

    const flag = run(script, '--only', '--out', dir);
    expect(flag.exitCode).toBe(1);
    expect(flag.text).toContain('--only needs a slug');
  }
  // Six short processes: on a loaded machine they outlast bun's default 5 s.
}, 60_000);

test('generator: one HTTP request per call, also on 429, 503 and a network error', async () => {
  const dir = fixture([['picnic', 'new']]);
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const answers: [label: string, expected: string, respond: () => Response][] = [
    ['200', 'an image', () => json(200, { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] } }] })],
    ['429', 'an error', () => json(429, { error: { code: 429, message: 'quota exceeded', status: 'RESOURCE_EXHAUSTED' } })],
    ['503', 'an error', () => json(503, { error: { code: 503, message: 'overloaded', status: 'UNAVAILABLE' } })],
    ['network error', 'an error', () => { throw new TypeError('fetch failed'); }],
  ];
  // The real SDK client, built the way both scripts build it; only fetch is replaced.
  const ai = generator('not-a-key');
  const realFetch = globalThis.fetch;
  try {
    for (const [label, expected, respond] of answers) {
      let requests = 0;
      globalThis.fetch = (async () => {
        requests++;
        return respond();
      }) as unknown as typeof fetch;
      const got = await regenerate(ai, join(dir, 'raw', 'page-01.png'), [], 'a prompt', '1:1').then(
        () => 'an image',
        () => 'an error',
      );
      console.log(`  DRY SDK answer ${label}: HTTP requests=${requests}, the call returned ${got}`);
      expect(got).toBe(expected);
      expect(requests).toBe(1);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('apply-plan: what is uploaded and written to `preview`, case by case', async () => {
  const cases: [slug: string, action: string, hasPreviewFile: boolean][] = [
    ['a-new-with-preview', 'new', true],
    ['b-new-preview-missing', 'new', false],
    ['c-merge-doc-has-preview', 'merge: existing-c', true],
    ['d-merge-doc-has-none', 'merge: existing-d', true],
    ['e-skip', 'skip', true],
    ['f-new-again-doc-has-preview', 'new', true],
    ['g-new-upload-refused', 'new', true],
  ];
  const dir = fixture(cases.map(([slug, action]) => [slug, action]));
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
