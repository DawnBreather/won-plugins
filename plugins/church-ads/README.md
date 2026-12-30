# church-ads

Process CCS Seattle Sunday church announcements: PDF photos + Apple Voice Memo recording -> bilingual EN/KO per-ad markdown files with regenerated clean slide images, optionally pushed to the Sanity CMS.

## Skills

| Skill | Invocation | Purpose |
|-------|-----------|---------|
| `process-ads` | `/church-ads:process-ads` | Phases 0-3: extract PDF pages, transcribe voice, segment + translate via Gemini, write per-ad MDs, render the flyers |
| `push-to-sanity` | `/church-ads:push-to-sanity` | Phase 4: build a merge plan -> `regen-previews.ts` renders the previews the plan needs -> `apply-plan.ts` writes each event to Sanity (flyers into `images[].{en,ko}`, thumbnail into `preview`) -> Sanity webhook rebuilds the site |

## Pipeline

```
.church-ads.raw/YYYYMMDD.church-ads/
├── church-ads-YYYYMMDD.pdf              [input]
├── raw/
│   ├── page-1.png ... page-N.png        [pdftoppm]
│   ├── voice.m4a                        [copied from Voice Memos]
│   ├── transcript.md                    [OpenAI gpt-4o-transcribe]
│   └── segments.json                    [Gemini 3.5 Flash: per-ad chunks]
├── 01-{slug}.md ... NN-{slug}.md        [per-ad bilingual MDs]
├── regen-{slug}.{en,ko}.png             [regen-images.ts: clean flyer WITH text, one per language]
├── MERGE_PLAN.md                        [push-to-sanity: new / merge / skip per ad]
└── preview-{slug}.png                   [regen-previews.ts: square, NO text, one for both languages]
```

The order is flyers -> merge plan -> previews -> apply. `regen-images.ts` renders flyers only (two paid calls per ad). `regen-previews.ts` runs once `MERGE_PLAN.md` exists and spends one paid call per preview, only for an ad that becomes a new event or is merged into an event that has no preview: nothing for a `skip`, for a target that already has one, or for a file already on disk, so a re-run after a failure renders only what is missing. Both take `--only <slug>` to render a single ad, and nothing retries a call.

In Sanity the two flyers become `images[0].{en,ko}` and the preview becomes `preview`, the small thumbnail in the events list. A preview that could not be made never holds an event back: it is published with its flyers, and both `regen-previews.ts` and `apply-plan.ts` end by naming every event without one.

Check all of this without a key, a paid call or a write (counting stub generator, stub Sanity clients):

```bash
bun test scripts/preview.test.ts
```

## Models

| Step | Model |
|------|-------|
| Transcribe (m4a -> text) | `gpt-4o-transcribe` (OpenAI) |
| Segment + translate | `gemini-3.5-flash` (Google) |
| Slide image regen + preview | `gemini-nano-banana-3` (Nano Banana 3, Paid Tier) |

## Setup

```bash
cd ~/.claude/plugins/marketplaces/won-plugins/plugins/church-ads
bun install
```

Required env (loaded from `~/.config/.env.d`):
- `OPENAI_API_KEY`
- `GEMINI_API_KEY`

Required tools on PATH:
- `pdftoppm` (Poppler) — `brew install poppler`
- `bun`

## Voice Memo location (macOS Tahoe 26)

```
~/Library/Group Containers/group.com.apple.VoiceMemos.shared/Recordings/YYYYMMDD HHMMSS.m4a
```

Files are named with a literal space, not underscore — quote when scripting.

## Hero rule

At most one event has `primary: true`. The Sanity Studio publish action and the migration script both enforce this — setting a new hero unsets all others transactionally.
