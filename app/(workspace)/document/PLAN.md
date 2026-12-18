# Document Editor Plan (`/document/[documentId]`)

Isolation-first plan for a browser-based PDF/document editor living under this directory tree, without touching the OpenReel video editor, content pipelines, or other product surfaces.

---

## 1. Goals

Ship a standalone online document editor at **`/document/[documentId]`** that supports:

| Capability | Requirement |
|---|---|
| Page sizing | Standard presets (Letter, A4, Legal, Tabloid, A3, A5) **and** fully custom width/height (pt/mm/in) |
| Open PDF | Local file picker **and** URL / online fetch (CORS-aware; optional server proxy later) |
| Canvas editing | Move/resize/rotate text, images, and extracted PDF elements on the page |
| OCR | Image → editable text **in the browser** (no AGPL/server OCR service required) |
| Flow lock | Lock/unlock elements from flowing across pages |
| Grouping | Group elements together; group pages together (treat as a unit for move/reorder/export) |
| Math / stacked text | Preserve question-number + stacked fraction layouts that are not baseline-aligned with surrounding text |
| Snapping | Align guides: edge/center snap between objects; optional page-margin / column guides |
| Licensing | Prefer **MIT / Apache-2.0 / BSD** only. Avoid AGPL and other copyleft “server must disclose” licenses |

Non-goals for v1: collaborative multiplayer, OnlyOffice-style Word fidelity, server-side LibreOffice conversion, embedding inside `/experiences/.../media/editor`.

---

## 2. Why not fork the suggested repos wholesale

| Reference | Fit | License / risk | Verdict |
|---|---|---|---|
| [Stirling-PDF](https://github.com/Stirling-Tools/Stirling-PDF) | Mature PDF toolkit; Spring + React SPA, Docker-heavy | Open-core MIT core + proprietary dirs; architecture is a separate product | **Do not vendor.** Steal ideas (tool list, client-side PDF.js + pdf-lib patterns), not the Java stack |
| [local-llm-pdf-ocr](https://github.com/ahnafnafee/local-llm-pdf-ocr) | Strong OCR UX; VLM-based searchable PDF | MIT, but needs a **local LLM server** (Ollama/LM Studio) — not pure browser | **Do not depend on.** Optional future “advanced OCR” hook; v1 uses WASM OCR in-tab |
| [DocType](https://github.com/DivyaKumarBaid/DocType) | Closest UX match: Next + `react-pdf` + **Fabric.js** overlays | Small demo, outdated Next 13 / Fabric 5, no clear license file in tree — treat as inspiration only | **Inspiration only.** Reimplement under our App Router + modern Fabric |

This repo already has `pdfjs-dist` for video-slide RAG (`lib/video-template/pdf-rag.ts`). **Do not extend that module** into the document editor; keep a fresh client stack under `app/(workspace)/document/` (+ thin helpers only if absolutely needed).

---

## 3. Recommended stack (license-safe)

All primary libraries are MIT or Apache-2.0:

| Layer | Library | License | Role |
|---|---|---|---|
| Canvas object model | **Fabric.js** (`fabric` / `@fabricjs/browser` v6+) | MIT | Selection, transform, groups, text, images, snap guides |
| PDF render (import) | **`pdfjs-dist`** (already in root `package.json`) | Apache-2.0 | Rasterize pages + extract text/image positions for editable overlays |
| PDF write (export) | **`pdf-lib`** | MIT | Rebuild multi-page PDF with custom page sizes, embedded fonts/images |
| In-browser OCR | **`tesseract.js`** | Apache-2.0 | Image/region → text boxes with bboxes; runs in Web Worker |
| Math render (optional overlay) | **KaTeX** → SVG/Canvas | MIT | Fractions / stacked math as grouped objects (not reflowing HTML) |
| State | Zustand (already in app) or colocated React state | — | Document model, undo stack, selection |
| Persistence (phase 2) | Supabase Storage + new `documents` table | — | Optional save of document JSON + assets; IndexedDB for offline drafts |

### Explicitly avoid

- **ONLYOFFICE / Collabora** (AGPL / server disclosure)
- **Stirling server OCR / Tesseract server bindings** as a required dependency
- Forking Stirling’s Java backend into this Next app
- Putting editor UI under `packages/actioneditor-editor/editor/` (name/collision with video editor)

### Fabric vs Konva

- **Fabric.js** matches DocType and has first-class IText, grouping, and aligning-guidelines extensions — preferred for this product.
- Konva + `react-konva` is a fine MIT alternative if Fabric SSR/bundle friction becomes painful; keep the **document model** canvas-agnostic so a swap is possible.

---

## 4. Directory isolation (do not conflict)

Mirror the standalone `/plan/[planId]` pattern. Keep **almost everything** under document-scoped paths:

```text
app/(workspace)/document/
  PLAN.md                          ← this file
  page.tsx                         ← index: recent / open / new
  document.css                     ← editor-only styles (no globals pollution)
  [documentId]/
    page.tsx                       ← RSC shell + dynamic client import (ssr: false)
    document-editor-client.tsx     ← client entry
  components/                      ← UI chrome only (toolbar, pages rail, inspector)
  lib/                             ← document model, pdf io, ocr, snap, flow
    model/
    pdf/
    ocr/
    canvas/
    math/
  workers/                         ← tesseract / pdf parse workers (client bundles)
  fixtures/                        ← sample PDFs for math/fraction tests
  __tests__/                       ← unit tests colocated

# Allowed thin seams outside (only when unavoidable):
app/api/document/                  ← optional: URL fetch proxy, save/load metadata
# Prefer NOT creating lib/document/ at repo root unless shared by API routes.
# If API needs shared types, colocate types under app/(workspace)/document/lib/ and import from API.
```

**Hard rules**

1. No imports from `packages/actioneditor-editor/editor/**`.
2. Do not modify `lib/video-template/pdf-rag.ts` for editor features.
3. Do not change global `proxy.ts` matchers unless a document auth gate is explicitly required later.
4. CSS lives in `document.css` / CSS modules under `app/(workspace)/document/` — avoid leaking into `globals.css`.
5. Dynamic import the canvas client with `{ ssr: false }` so Fabric never runs on the server.

---

## 5. Product architecture

```text
┌─────────────────────────────────────────────────────────────┐
│  /document/[documentId]  (Next App Router page)              │
│  ┌───────────┐  ┌────────────────────┐  ┌────────────────┐  │
│  │ Pages rail│  │ Fabric stage       │  │ Inspector      │  │
│  │ + sizes   │  │ (one page active)  │  │ lock / group   │  │
│  └───────────┘  └─────────┬──────────┘  └────────────────┘  │
│                           │                                 │
│              DocumentModel (JSON, versioned)                │
│         pages[] → elements[] → groups / pageGroups          │
└───────────────────────────┬─────────────────────────────────┘
                            │
        ┌───────────────────┼───────────────────┐
        ▼                   ▼                   ▼
   pdf.js import      tesseract OCR        pdf-lib export
   (local / URL)      (worker)             (download / save)
```

### 5.1 Document model (source of truth)

Canvas is a **view**; serialize everything to a versioned JSON document:

```ts
type DocumentPageSize =
  | { kind: "preset"; name: "letter" | "a4" | "legal" | "tabloid" | "a3" | "a5"; orientation: "portrait" | "landscape" }
  | { kind: "custom"; widthPt: number; heightPt: number };

type FlowMode = "locked" | "flow"; // locked = fixed page + xy; flow = may reflow across pages when unlocked

type DocElement =
  | { type: "text"; id: string; pageId: string; x; y; w; h; text; font; size; lineHeight; align; flow: FlowMode; groupId?: string }
  | { type: "image"; id: string; pageId: string; x; y; w; h; srcAssetId; flow: FlowMode; groupId?: string }
  | { type: "pdf-vector"; /* optional later: paths retained from import */ }
  | { type: "math"; id: string; pageId: string; x; y; w; h; latex: string; flow: "locked"; groupId?: string };

type DocumentModel = {
  id: string;
  version: 1;
  pageSize: DocumentPageSize;
  pages: { id: string; order: number; pageGroupId?: string }[];
  elements: DocElement[];
  groups: { id: string; elementIds: string[] }[];
  pageGroups: { id: string; pageIds: string[] }[];
  assets: { id: string; mime: string; /* blob ref / opfs key */ }[];
};
```

**Page size** applies document-wide by default; per-page overrides can be a later enhancement (mixed sizes) without changing the route.

### 5.2 Import pipeline

1. User picks local `File` **or** pastes HTTPS URL.
2. `pdfjs.getDocument(...)` → for each page:
   - Render to canvas at device pixel ratio for background (non-selectable underlay) **or** keep as image object.
   - Extract text items with transforms → create Fabric `IText` / custom text objects at absolute positions (not HTML reflow).
   - Extract embedded images where feasible → image elements.
3. Store underlay + overlays in `DocumentModel`.
4. URL open: try client `fetch`; if CORS blocks, call optional `GET/POST /api/document/fetch` proxy (phase 2). Local files never leave the browser unless the user saves.

### 5.3 OCR pipeline (in-browser)

1. User selects a page region or “OCR page/image”.
2. Worker runs `tesseract.js` (lang packs cached in Cache Storage / IndexedDB).
3. Word/line bboxes → `text` elements placed on that page with `flow: "locked"`.
4. Optional: “replace image with text” vs “text layer over image” (searchable PDF export later).

Repo already runs heavy WASM AI in-tab (see `docs/mcp/local-ai-inventory.md`); OCR should follow the same **worker + cache** pattern, scoped under `app/(workspace)/document/workers/`.

### 5.4 Editing interactions

- Move / scale / rotate via Fabric controls.
- **Snap**: Fabric aligning guidelines (or custom): object edges/centers, page margins, optional baseline grid.
- **Lock flow**: `flow: "locked"` pins element to page coordinates; unlock allows a simple “push to next page if overflowing” pass (v1 can be conservative — only vertical overflow).
- **Group elements**: Fabric `Group` synced to `groups[]`.
- **Group pages**: `pageGroups[]` — reorder/export/delete as a block; UI shows bracket in pages rail.

### 5.5 Math / fraction test case (acceptance)

Fixture: a worksheet-like PDF page containing:

```text
3.   1
    ---
     2     +   other inline text on the same visual line
```

Acceptance criteria:

1. Import (or OCR) yields **separate objects**: question number `"3."`, numerator, vinculum/fraction bar, denominator — not one flattened baseline string that destroys layout.
2. Those objects can be **grouped** and moved while preserving relative offsets.
3. Snapping can align the fraction group’s vertical center (or baseline of the number) with neighboring text.
4. Export round-trip keeps the stacked geometry (vector/text positions), not a single line of Unicode approximation unless the user converts to LaTeX math object.

Implementation approach:

- Prefer geometry-preserving import (pdf.js text + positioned runs).
- Provide “Convert selection → Math” that wraps KaTeX SVG as a locked `math` element for clean fractions.
- Fixture file: `app/(workspace)/document/fixtures/math-fraction-q3.pdf` (generate in implementation phase).

### 5.6 Export

- `pdf-lib`: create pages at chosen size; draw text (embedded font), images, and rasterized math SVG.
- Download `.pdf`; optional later: save model JSON + assets to Supabase for `/document/[id]` reload.

---

## 6. Phased delivery

### Phase 0 — Scaffold (isolation) ✅

- Routes: `app/(workspace)/document/page.tsx`, `app/(workspace)/document/[documentId]/page.tsx`
- Client shell with dynamic import (`ssr: false`), Fabric canvas, page size selector (presets + custom)
- DocumentModel types + Zustand store
- **Local-first wired in Phase 0:** open local PDF via pdf.js, on-device IndexedDB drafts (`idb-keyval`), in-browser OCR via `tesseract.js`
- No changes outside `app/(workspace)/document/**` except root deps (`fabric`, `pdf-lib`, `tesseract.js`) and lockfile

### Phase 1 — Open + edit

- Local PDF open via pdf.js
- Page thumbnails rail
- Select/move/resize text & images
- Undo/redo
- Snap guides
- Export PDF via pdf-lib

### Phase 2 — OCR + online open

- Region/page OCR worker
- URL open + optional fetch proxy under `app/api/document/`
- IndexedDB draft autosave

### Phase 3 — Flow, groups, math

- Element flow lock/unlock
- Element groups + page groups
- Math object + fraction fixture test
- Persist document id to Supabase (optional)

### Phase 4 — Hardening

- Large PDF performance (page virtualization: only active page on Fabric)
- Font embedding / Unicode
- Playwright smoke: open fixture → move fraction group → export
- License audit script listing third-party licenses under `app/(workspace)/document/`

---

## 7. UI shape (first viewport of editor)

Keep chrome functional and dense (tool surface, not a marketing landing page):

- Top: document title, Open (local/URL), OCR, Export, page size control
- Left: page list + page-group brackets
- Center: Fabric stage (active page)
- Right: selection inspector (position, lock flow, group, typography)

Do not reuse OpenReel timeline/inspector patterns.

---

## 8. Testing plan

| Test | How |
|---|---|
| Custom page size | Set 200×200 mm → export → pdf.js reports MediaBox matches |
| Presets | Letter/A4 round-trip |
| Local open | Fixture PDF loads N pages |
| OCR | PNG with printed text → editable text element within bbox tolerance |
| Snap | Two boxes; drag until guide engages; x/y equal within 1pt |
| Fraction fixture | Objects remain stacked after move/group/export |
| Isolation | Grep CI: document editor must not import `packages/actioneditor-editor/editor` |

Colocate unit tests under `app/(workspace)/document/__tests__/`; Playwright under `test/document/` only if e2e helpers must live with other Playwright specs (prefer `app/(workspace)/document` when possible).

---

## 9. Dependency add list (implementation phase)

```bash
pnpm add fabric pdf-lib tesseract.js
# optional math:
pnpm add katex
# types as needed
```

Reuse existing `pdfjs-dist`. Pin versions and record SPDX licenses in this folder’s README when implementing.

---

## 10. Risks & mitigations

| Risk | Mitigation |
|---|---|
| pdf.js text extraction loses fraction structure | Manual grouping tools + KaTeX math objects; fixture-driven tests |
| Fabric + Next SSR | `dynamic(..., { ssr: false })`; all canvas code under client components |
| Bundle size (tesseract + fabric) | Lazy-load OCR worker and Fabric only on `/document/*` |
| CORS for remote PDFs | Document the limitation; optional same-origin proxy later |
| Accidental coupling to video PDF RAG | Codeowners / review checklist; keep paths under `app/(workspace)/document/` |
| License creep | Reject AGPL deps; prefer Apache/MIT; document audit in Phase 4 |

---

## 11. Success criteria (v1)

1. Visiting `/document/new` (or generated id) opens an isolated editor.
2. User can set Letter/A4 **or** arbitrary page size.
3. User can open a local PDF, move text/images, snap-align, export PDF.
4. User can OCR an image region in-browser and edit the resulting text.
5. Fraction/question fixture can be grouped and moved without collapsing to one baseline.
6. No regressions to OpenReel, `/plan`, or video PDF ingestion paths.

---

## 12. Implementation order (when coding starts)

1. Scaffold routes + `DocumentModel` + page size UI  
2. Fabric stage + snap  
3. pdf.js import + pdf-lib export  
4. OCR worker  
5. Groups / flow lock  
6. Math fixture + Playwright  
7. Optional persist/API  

Until implementation is requested, this plan is the sole deliverable under `app/(workspace)/document/`.

---

## 13. Office + Spreadsheet expansion (implemented)

Built on Phase 0. All processing remains browser-local under `app/(workspace)/document/**`.

### Pages mode

- Open: `.pdf`, `.doc`, `.docx`, `.ppt`, `.pptx` (legacy OLE is lossy text import)
- Edit: page add/delete/reorder; page size/orientation; text typography; images; checkboxes/fields/hlines; SVG shapes (rect/ellipse/line/path); OCR
- Export: `.pdf`, `.docx`, `.pptx`

### Workbook mode (`kind: "workbook"`)

- Open: `.xls`, `.xlsx`, `.csv`, `.tsv`
- Sheets-like grid + formula bar (MIT-safe engine + `@formulajs/formulajs`; **not** HyperFormula)
- Row/column insert/delete; multi-sheet tabs
- Export full `.xlsx`; range export to PDF/DOCX/PPTX with column/row pick + rows-per-page

### Added deps (MIT/Apache)

`jszip`, `docx`, `pptxgenjs`, `exceljs`, `papaparse`, `@formulajs/formulajs`, `cfb`, `xlsx` (legacy .xls read)

### Hardening

- Virtualized sheet grid (`lib/sheet/virtual-window.ts`) for 10k+ row mounts
- Soft warning when importing CSV/TSV with ≥100k rows
- Sheet range export includes page size + orientation (Letter/A4/Legal/Widescreen)
- Persistable column width / row height resize (drag handles on headers)
- Freeze first row (pinned under column headers while scrolling; persisted per sheet)
- Row/col insert best-effort formula A1 rewrite (`lib/sheet/sheet-ops.ts`)
- Unit tests: formula, detect, CSV/TSV parse, virtual window, export chunking, export magic headers, XLSX round-trip, .xls OLE shape, sheet ops, freeze, page CRUD
- Lockfile audit: no HyperFormula/Handsontable
