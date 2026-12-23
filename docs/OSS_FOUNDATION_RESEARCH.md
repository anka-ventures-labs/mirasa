# Mirasa — Open-Source Foundation & Architecture Research

**Date:** 2026-12-21  
**Status:** Discovery & Architectural Selection (Pre-Build)  
**Governing Policy:** T3 Code Playbook (`~/.config/t3-code/PLAYBOOK.md`) — *Adopt and reuse before building; permissive licenses only (MIT / Apache 2.0 / BSD; zero AGPL, GPL, or CC-BY-NC commercial blockers).*

---

## 1. Internal Ecosystem Audit (What We Already Own & Should Adopt First)

Before grafting external OSS, four internal repositories already solve major parts of Mirasa:

| Internal Repo | Path | What We Adopt for Mirasa |
|---|---|---|
| **`expert-app-sdk`** | `anka-ventures-labs/expert-app-sdk` (`/Users/nmmacmini/projects/expert-app-sdk`) | **Apache 2.0.** Core specialist chat runtime (`@anka-ventures/expert-runtime`), Atum Turn + Bot API + panel launches + native intake (`@anka-ventures/expert-atum`), Vietnam Law 91/2025/QH15 & Decree 356/2025/NĐ-CP consent ledger (`@anka-ventures/expert-consent`), consent-fenced local & Atum shared memory (`@anka-ventures/expert-memory`), headless chat UI + inline actions + nudges + Mission Control (`@anka-ventures/expert-react`), durable checkpointed multi-stage pipelines (`@anka-ventures/expert-workflows`), payment/entitlement settlement (`@anka-ventures/expert-commerce`), and admin P&L console (`@anka-ventures/expert-console`). |
| **`nobitax` & `moon2-app`** | `/Users/nmmacmini/.t3/projects/notax`, `/Users/nmmacmini/projects/moon2-app` | Proven production blueprint for chat-first apps on Next.js 15 + React 19 + Better Auth / Supabase + Postgres + Vercel AI SDK v6 (`ai`) + `@anka-ventures/expert-*`. Specifically: deterministic post-writer verification without slow LLM claim-checking, composer starter chips, inline rich cards, upload sheets, and Atum panel/resource handoffs. |
| **`atum-platform`** | `/Users/nmmacmini/projects/atum-platform` | Defines the **Atum App Integration Kernel** (`docs/APP-INTEGRATION-KERNEL.md`): **Resource Provider** with typed presentation intent (so Mira emits interactive 3D walkthroughs & contract drafts that open directly in Atum's Viewer) and **Conversation Provider** (the proven *Nhân Duyên* pattern where the specialist triggers an authenticated, idempotent P2P Atum chat room connecting two matched users with anonymity/reveal, safety, and realtime messaging). |
| **`wanderlust`** | `/Users/nmmacmini/wanderlust` | Establishes the visual & embodiment bar: cinematic natural light, credible physical scale at arm's length, smooth first-person walking with inertia/collision (`docs/beachfront-home.md`, `godot/README.md`). Also surfaces a **critical engineering constraint** (see §2 below) about Godot 4 web export vs. native Godot Forward+. |

---

## 2. Resolving the Core Twist: Godot Photorealism vs. Browser Walkthrough from Photos/Videos

### The Architectural Reality Check
In `wanderlust`, the project started in Three.js (browser) and moved to **native Godot 4.7.2 Forward+ (Metal)** for new development on 20 Dec 2026 because:
1. **Godot 4's Web Export is restricted to WebGL 2.0 Compatibility** (no WebGPU, no Forward+ SSIL/SSR, ~30–40 MB WASM payload, unreliable mobile Safari memory behavior).
2. **Godot 4 Gaussian Splatting compute shaders do not run cleanly in Godot's WebGL 2 export.**
3. **Different content origin:** Wanderlust's *Carbon Beach Studio* is hand-authored/procedural geometry + CC0 PBR textures. Mirasa's properties come from **user-uploaded real-world photos and walkthrough videos**.

### The Winning Resolution: Canonical 3D Property Bundle (Browser-Native 3DGS + Godot 4 Native Ready)
For real-world interiors captured via phone photos/videos, **3D Gaussian Splatting (3DGS / 2DGS)** actually achieves *higher* photorealism than procedural meshes (capturing real countertop marble, exact window view, natural light bounce, and surface wear) while running at **60 FPS directly in a browser URL** AND loading natively into **Godot 4 Forward+ (Desktop / Atum Desktop / XR)** from the **exact same canonical asset bundle**:

```text
Seller uploads photos + phone walkthrough video
        │
        ▼
[Async GPU Reconstruction Pipeline — @anka-ventures/expert-workflows]
  ├─ Dense walkthrough video / 20+ overlapping photos:
  │    MapAnything (Apache 2.0) / COLMAP+GLOMAP (BSD)  ──► camera poses + metric depth
  │    gsplat 3DGS/2DGS (Apache 2.0) or Brush (Apache 2.0) ──► radiance field (.ply)
  ├─ Sparse listing photos (5–15 non-overlapping photos):
  │    AnySplat (MIT) / DepthSplat (MIT) ──► feed-forward multi-view 3DGS rooms
  │    + optional Pascal (MIT) semantic floorplan/layout shell for room-to-room topology
  └─ Post-processing via PlayCanvas splat-transform (MIT):
       ├─ Clean floaters (--filter-cluster)
       ├─ Compress + multi-LOD streamable SOG (.sog, 10–20× smaller than .ply)
       └─ Voxelize walkable collision proxy (.collision.glb + .voxel.json)
        │
        ▼
[Canonical Property 3D Bundle in Object Storage (R2/S3)]
  ├── scene.sog            (photorealistic splat — WebP-compressed, streamable)
  ├── collision.glb        (watertight invisible walkable collider + nav floor)
  ├── voxels.voxel.json    (SVO raycast/measurement grid for tape-measure & clicks)
  ├── floorplan.json       (room graph, spawn points, camera bookmarks, m² estimates)
  └── visual_features.json (VLM-extracted tags + SigLIP embeddings for Mira search)
        │
        ├──────────────────────────────┐
        ▼                              ▼
[Browser First-Person Viewer]   [Native Godot 4 / Atum Desktop / XR]
 PlayCanvas SuperSplat (MIT)     GDGS / godot-gaussian-splatting (MIT)
  OR Three.js + Spark.js (MIT)    + Godot 4 Forward+ relighting & physics
  + Rapier WASM (Apache 2.0)      + Wanderlust-style FPS controller
  + Wanderlust walk feel          + Future "virtual re-staging" in Godot
```

**Why this beats forcing Godot Web Export:**
- **Instant browser walkthrough** inside Mira's chat (opens in <2s on desktop & mobile browsers via WebGPU with automatic WebGL2 fallback, zero 40 MB WASM stall).
- **True first-person walking with solid walls & floor** using Rapier physics against `collision.glb` (plus click-to-walk / room teleport / tape measure via `voxels.voxel.json`).
- **100% Godot-compatible forward path:** `.sog` + `.collision.glb` + `floorplan.json` are directly ingested by **GDGS (`godot-gaussian-splatting`, MIT)** in Godot 4.x when we want desktop/XR flagship fidelity or Godot Forward+ interactive lighting/staging (e.g., emptying furniture, changing time of day like Wanderlust's California Light).

---

## 3. Open-Source Foundation Matrix (All Commercial-Safe: MIT / Apache 2.0 / BSD)

### Pillar A — Photo/Video → Walkable 3D Pipeline

| Role | Recommended OSS | License | Why We Graft It |
|---|---|---|---|
| **Metric Pose & Depth Init** | **Meta MapAnything** (`facebookresearch/map-anything`) + **COLMAP / GLOMAP** | **Apache 2.0** / **New BSD** | MapAnything outputs metric 3D geometry & exports directly to COLMAP + `gsplat`; GLOMAP (now merged in COLMAP 4.0+) gives rock-solid global SfM for smartphone walkthrough videos. |
| **Dense Splat Trainer** | **`gsplat`** (Nerfstudio) *and/or* **`ArthurBrussee/brush`** | **Apache 2.0** / **Apache 2.0** | `gsplat` is the production CUDA rasterizer with native **2DGS** surface reconstruction (crisp flat walls/floors without floaters). `brush` is Rust/WGPU (runs on CUDA, Metal, Vulkan — great for local Mac mini tests!). |
| **Sparse-Photo Fallback** | **AnySplat** / **DepthSplat** | **MIT** / **MIT** | Feed-forward 3DGS from unconstrained/sparse photos when a seller only has 6–12 listing photos instead of a continuous walkthrough video. |
| **Compression & Collision** | **PlayCanvas `splat-transform`** (`playcanvas/splat-transform`) | **MIT** | One CLI/library handles cluster denoising, **SOG** compression (10–20× smaller + LOD streaming), and **`--voxelize --collision-mesh`** outputting `.collision.glb` + `.voxel.json` out of the box. |
| **Browser 3DGS Renderer** | **PlayCanvas Engine + SuperSplat Viewer** *(primary)* OR **Three.js + World Labs Spark.js (`@sparkjsdev/spark`)** | **MIT** / **MIT** | **PlayCanvas SuperSplat** has native WebGPU + Walk/Fly modes + SOG LOD streaming. **Three.js + Spark.js** is ideal if we also embed **Pascal** or share Wanderlust's Three.js/Rapier camera & physics code directly in React. *(Decision gate in §6.)* |
| **Browser Physics** | **Rapier (`@dimforge/rapier3d-compat`)** | **Apache 2.0** | Already proven in `wanderlust` (`ARCHITECTURE.md`), tiny WASM footprint, exact capsule-vs-trimesh collision on `collision.glb`. |
| **Native Godot 4 Renderer** | **GDGS (`ReconWorldLab/godot-gaussian-splatting`)** | **MIT** | Native Godot 4 `.sog` / `.ply` importer with Compute (Forward+ occlusion & relighting) + Raster backends and automatic `StaticBody3D` collision. |
| **Semantic Building / Staging Shell** | **Pascal (`pascalorg/editor`, `@pascal-app/core`, `@pascal-app/viewer`)** | **MIT** | Browser-first React Three Fiber + WebGPU architectural scene graph (walls, rooms, openings, furniture) with **MCP agent hooks** and GLB/PDF floorplan export. Ideal for sparse-photo floorplan reconstruction & AI-assisted room editing. |

#### License Traps Explicitly Rejected (Do Not Use)
- **MASt3R / DUSt3R** (`CC-BY-NC-SA 4.0`) — non-commercial only.
- **Original Inria 3DGS, 2DGS, SuGaR, MILo, PGSR** (`Inria Non-Commercial` / `CC-BY-NC-SA 4.0`) — blocked for commercial products; use **`gsplat` (Apache 2.0)** instead.
- **SpatialLM** — point-cloud encoders (`SceneScript` / `Sonata`) carry `CC-BY-NC-4.0` weights; avoid for commercial production.
- **OpenSplat** (`AGPL-3.0`) & **LichtFeld Studio** (`GPL-3.0`) — copyleft; forbidden by Playbook.
- **Apple `ml-sharp`** (Apple ML Research License) & **HunyuanWorld** (restricted Tencent Community License) — non-permissive.

---

### Pillar B — Chat-First Agentic Interface & Atum Ecosystem

| Role | Recommended OSS | License | Why We Graft It |
|---|---|---|---|
| **Agent Runtime, Consent, Memory, Workflows, Commerce, Atum Adapter** | **`@anka-ventures/expert-*`** (`expert-app-sdk`) | **Apache 2.0** (in-house) | Exact foundation built for Atum specialists. Handles streaming turns, deterministic post-writer verification, Vietnam PDP consent receipts, consent-fenced preference memory, durable async jobs (for 3D reconstruction & contracts), PayOS/commerce, and Atum Bot/Turn/Panel integration. |
| **LLM Tool Calling & Streaming** | **Vercel AI SDK v6 (`ai`)** | **Apache 2.0** | Already adopted in `moon2-app`; clean multi-provider model routing, structured `generateObject` extraction, and typed tool calls. |
| **Rich Chat UI** | **`@anka-ventures/expert-react`** + Tailwind + **MapLibre GL JS** | **Apache 2.0** / **BSD-3** | Reuse `expert-react`'s headless controller, inline actions, nudges, and visual-walkthrough primitives; add domain cards (Property Card with 3D launcher, Neighborhood Map Card via MapLibre, Media Upload Drawer, Contract Review Card). |
| **Web App Shell & Auth** | **Next.js 15 (App Router)** + **Better Auth** *(or Supabase Auth to align directly with Atum)* | **MIT** | Matches `nobitax` / `moon2-app` / `atum-platform` stack with zero new operational surface. |

---

### Pillar C — Data-rized Two-Sided Real Estate Marketplace

| Role | Recommended OSS | License | Why We Graft It |
|---|---|---|---|
| **Unified Data, Geo & Vector Store** | **PostgreSQL 17 + PostGIS + `pgvector` + `pg_trgm`** | **PostgreSQL / GPL-exempt server extension (BSD/MIT clients)** | Single transactional database handles: (1) RESO structured filters (price, buy/rent, beds, area, legal status), (2) PostGIS polygon/radius/commute queries ("around Thảo Điền / Malibu"), and (3) `pgvector` multimodal semantic search ("marble kitchen countertop + river view + bright morning light"). |
| **Schema Standard** | **RESO Data Dictionary** (adapted for Buy/Sell/Rent + VN/Global fields) | **Open Standard** | Industry-standard canonical property taxonomy (`listing_key`, `property_type`, `standard_status`, `list_price`, `bedrooms_total`, `living_area`, etc.) plus clean extensions for lease terms, deposit, legal deeds (*Sổ hồng/Sổ đỏ*), and 3D bundle pointers. |
| **ORM & Migrations** | **Drizzle ORM** *(or raw SQL migrations as in `nobitax`/`atum-platform`)* | **Apache 2.0** | Zero-magic TypeScript SQL + first-class PostGIS & `pgvector` support. |
| **Object Storage & Media** | **Cloudflare R2 / S3-compatible + FFmpeg (LGPL CLI)** | **S3 API** | Stores raw photos/videos, keyframes, `.sog` splats, `.collision.glb`, and generated contract PDFs behind signed short-lived URLs. |

*Note on monolithic OSS real estate apps:* We surveyed GitHub real estate CMS/portal repos (e.g., PropertyWebBuilder, Real Estate Management templates). Most are legacy form-and-search-bar CRUD apps (Rails/Mongo/MySQL) built around manual listing browsing — grafting a heavy legacy portal CMS would fight our chat-first, two-sided demand/supply order-book architecture. Using **Postgres + PostGIS + `pgvector` + RESO schema** gives us a lean, clean data core that Mira queries and mutates directly via typed tools.

---

### Pillar D — Multimodal Supply Ingestion & Visual Demand Matching

| Role | Recommended Approach / OSS | License | How It Works |
|---|---|---|---|
| **Photo/Video Listing Extractor** | **VLM (Gemini / Qwen2.5-VL — Apache 2.0)** + **SigLIP 2 (Apache 2.0)** | **Apache 2.0** / API | When a seller drops photos + a walkthrough video into Mira chat, a durable workflow extracts keyframes, detects rooms, architectural features (*"island kitchen countertop, floor-to-ceiling glass, balcony river view"*), condition, and furniture inventory, populates the structured RESO draft, and writes per-room visual embeddings into `pgvector`. |
| **Bidirectional Supply ↔ Demand Matching** | **Postgres PostGIS + `pgvector` + Deterministic Scoring** | **Native DB** | Demand isn't ephemeral search queries — Mira persists structured **`demand_intents`** (budget, area polygon, deal type, hard must-haves, visual feature vectors). Whenever new supply enters OR a buyer refines criteria, Mira matches both sides and proactively notifies via Atum Bot API / web chat. |

---

### Pillar E — Paperwork, Contract Drafting & E-Signature (Zero AGPL)

> **Critical License Finding:** Turnkey OSS e-sign apps (**Documenso**, **DocuSeal**, **OpenSign**, **LibreSign**) are all **AGPL-3.0**, which is prohibited by the Playbook.

| Role | Recommended OSS | License | Why We Graft It |
|---|---|---|---|
| **Structured Legal Templates** | **Accord Project (`Concerto` + `TemplateMark`)** *or* **Typst CLI** | **Apache 2.0** / **Apache 2.0** | Deterministic clause & variable assembly from verified deal terms (parties, property ID, price, deposit, term, handover checklist, jurisdiction). Mira *never* free-writes legally binding clauses from scratch — it selects jurisdiction-vetted templates and fills validated typed variables, explaining every clause in plain language. |
| **Visual PDF Layout & Signing UI** | **`pdfme`** (TS/React) + **Typst** (typeset PDF) | **MIT** / **Apache 2.0** | Crisp bilingual (VI/EN) lease, deposit (*hợp đồng đặt cọc*), and sale-intent PDFs generated deterministically. |
| **Cryptographic PDF Signing & Audit** | **`PyHanko`** (Python microservice/CLI, PAdES/LTV) *or* **`pdf-lib` + WebCrypto** | **MIT** / **MIT** | Stamps tamper-evident cryptographic signatures + immutable consent/signing receipts (stored via `@anka-ventures/expert-consent`), with an easy future plug-in adapter for local qualified CA/e-sign providers (e.g., VNPT/Viettel-CA in Vietnam, DocuSign/Dropbox Sign globally). |

---

### Pillar F — Atum Ecosystem Deal Handoff

| Capability | Atum Primitive Used | Flow |
|---|---|---|
| **Private Agent Advisory** | **Turn Provider** (`@anka-ventures/expert-atum`) | Buyer and Seller each talk to Mira privately inside Atum or Mirasa Web; private financial constraints (e.g., seller's floor price, buyer's max budget) stay strictly fenced per account. |
| **In-Chat 3D Walkthrough & Contract Preview** | **Resource Provider** (`presentation: { intent: "open" }`) | Mira emits URL-free resource IDs (`walkthrough:<id>`, `contract:<id>`) that Atum resolves into signed Viewer/panel launches. |
| **Connecting Both Ends of a Deal** | **Conversation Provider** (*Nhân Duyên* pattern) | Once both parties confirm mutual interest / agreed terms with Mira, Mira sends an authenticated, idempotent conversation-creation event to Atum → Atum creates a direct P2P chat room (optionally anonymous until mutual reveal, with the draft contract & 3D tour pinned as shared resources). |
| **Deposits / Escrows / Listing Boosts** | **`@anka-ventures/expert-commerce`** | Atomic entitlement/payment settlement (PayOS in VN, Stripe globally) with reconciliation and compensation. |

---

## 4. High-Level System Architecture

```mermaid
flowchart TB
    subgraph Surfaces["User Surfaces"]
        Web["Mirasa Web App (Next.js 15 + @anka-ventures/expert-react)"]
        Atum["Atum Chat Shell (Web / Desktop / Mobile)"]
        Viewer3D["In-Browser 3D Walkthrough (PlayCanvas SuperSplat OR Three.js+Spark + Rapier)"]
        GodotApp["Optional Native Godot 4 Viewer (GDGS + Forward+)"]
    end

    subgraph Core["Mirasa Specialist Backend (TypeScript)"]
        SDK["@anka-ventures/expert-runtime + expert-atum + expert-consent + expert-memory"]
        Mira["Mira Real Estate Agent (Supply Intake · Demand Discovery · Negotiation · Contract Prep)"]
        Matcher["Bidirectional Supply/Demand Matcher (PostGIS + pgvector + RESO)"]
        Docs["Contract Engine (Typst / Accord Project + PyHanko Signing)"]
        Workflows["@anka-ventures/expert-workflows (Durable Job Orchestrator)"]
    end

    subgraph Data["Storage & Compute"]
        PG[("PostgreSQL 17 + PostGIS + pgvector")]
        R2[("Object Storage (R2/S3): Photos, Videos, .sog, .collision.glb, PDFs")]
        GPU["GPU Reconstruction Worker (MapAnything / GLOMAP → gsplat/AnySplat → splat-transform)"]
    end

    Web <--> SDK
    Atum <-->|Atum Protocol Turn / Resource / Event| SDK
    SDK --> Mira
    Mira <--> Matcher
    Mira --> Docs
    Mira --> Workflows
    Matcher <--> PG
    Workflows --> GPU
    GPU <--> R2
    Viewer3D <--".sog + .collision.glb + floorplan.json"--> R2
    GodotApp <--".sog + .collision.glb"--> R2
    Mira -.->|Mutual Deal Agreed: Conversation Provider Event| Atum
```

---

## 5. The Thin Custom Seam (What We Actually Write)

Following the Playbook's **Adopt and Reuse** rule, our custom code is strictly confined to six lean, domain-specific seams:

1. **Mira Skill & Tool Suite (`packages/mira-agent`):** Real estate conversation state machine (supply onboarding, demand qualification, visual Q&A, counter-offer mediation, paperwork walkthrough) with deterministic fact-verification against database/contract records (never hallucinating prices, square footage, or legal clauses).
2. **RESO + PostGIS + `pgvector` Marketplace Schema & Matcher (`packages/marketplace-core`):** Clean SQL schema for `listings`, `listing_media`, `listing_3d_bundles`, `demand_intents`, `matches`, and `deals`, plus hybrid geospatial + structured + visual-embedding ranking.
3. **3D Reconstruction Worker Adapter (`services/recon-worker`):** Thin Python/Node wrapper chaining `MapAnything`/`COLMAP-GLOMAP` → `gsplat`/`AnySplat` → `splat-transform --filter-cluster --voxelize --collision-mesh` + VLM room/feature tagger, driven by `@anka-ventures/expert-workflows` checkpoints.
4. **First-Person Property Walkthrough Component (`packages/walkthrough-viewer`):** Thin React wrapper around PlayCanvas SuperSplat (or Three.js + Spark.js) + Rapier capsule controller implementing Wanderlust-grade smooth walking, room-jump minimap, day/info HUD, and "Ask Mira about this room" deep-link button.
5. **Jurisdiction Contract Templates (`packages/contracts`):** Versioned Typst / TemplateMark templates (VN & EN lease, deposit, purchase offer) + deterministic data-binding + PyHanko signing service + consent audit receipts.
6. **Atum Integration Adapter (`src/lib/atum`):** Thin host ports wiring `@anka-ventures/expert-atum` for Turn streaming, 3D/contract Resource launches, and P2P deal-room handoff via Atum's Conversation Provider.

---

## 6. Recommended Phased Roadmap & Key Decisions to Lock

### Proposed Vertical-Slice Build Order
- **Phase 0 — 3D Reconstruction & Browser Walkthrough Spike (Proving the Hardest Twist First):**
  Take 1 real apartment walkthrough video + 1 sparse 10-photo listing set → run `MapAnything/GLOMAP` → `gsplat` (and `AnySplat` for sparse) → `splat-transform` (`.sog` + `.collision.glb`) → verify smooth 60 FPS first-person walking in browser (and optional load test in Godot 4 via GDGS). Measure GPU time, cost per property, and visual quality against the Wanderlust bar.
- **Phase 1 — Mirasa Chat-First Core + Data-rized Marketplace:**
  Bootstrap Next.js 15 + `@anka-ventures/expert-*` (mirroring `nobitax`) + Postgres/PostGIS/`pgvector` RESO schema. Build Mira's Supply Intake (photos/video/text → structured listing + visual tags + async 3D build trigger) and Demand Discovery (natural chat → hybrid geo + visual match → inline property cards + in-browser 3D walkthrough).
- **Phase 2 — Paperwork & Contract Automation:**
  Add Typst/TemplateMark bilingual lease & deposit templates, Mira-guided clause negotiation, immutable consent/signing receipts, and PyHanko cryptographic PDF signing.
- **Phase 3 — Full Atum Ecosystem Integration:**
  Wire `@anka-ventures/expert-atum` Turn/Resource/Intake endpoints and Atum's Conversation Provider so matched buyer/seller or tenant/landlord pairs smoothly graduate from Mira into a direct P2P Atum chat room.

### Four Decisions Needed Before Phase 0/1
1. **Launch market & legal jurisdiction first:** Vietnam (VN bilingual VI/EN, VND, *hợp đồng thuê nhà / đặt cọc*, PayOS, Sổ hồng/Sổ đỏ) or US/Global (English, USD, RESO MLS, Stripe) — or Vietnam-first with RESO-compatible schema?
2. **Browser 3D viewer preference:**
   - **Option A — Three.js + Spark.js (MIT) + Rapier (Apache 2.0):** Directly shares code/muscle memory with Wanderlust's web renderer & Rapier physics, and composes cleanly with Pascal (`@pascal-app/viewer`, React Three Fiber) for sparse-photo/floorplan editing.
   - **Option B — PlayCanvas Engine + SuperSplat Viewer (MIT):** Best-in-class native WebGPU splat performance & multi-LOD SOG streaming out of the box.
3. **3D reconstruction compute target for Phase 0 spike:** Do we run the first local benchmark on this Mac (via `ArthurBrussee/brush` on Metal + `splat-transform`) or on an on-demand cloud CUDA GPU (for `MapAnything` + `gsplat` 2DGS)?
4. **Target scope for MVP supply inputs:** Require a short 30–60s smartphone walkthrough video (highest photorealism via `gsplat`), or support sparse listing photos (5–15 photos via `AnySplat` / `Pascal`) from Day 1?
