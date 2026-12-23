# Mirasa listing reconstruction

The owner selected Claude Opus for the whole listing generation workflow on 2026-12-23. It replaces Codex Astra, which did the first home.
Use one Opus session for intake, research, media inspection, spatial interpretation, tracing, generation and visual verification. If coordinating from a different model in T3, use T3's catalogue and delegate this workflow to the latest Opus. Do not substitute a different model or a paid inference API. Deterministic tools for geometry, CV, export and tests run locally.

Start with pipeline/intake.py and the supplied media directory. Collect missing location fields in a single chat turn. Ask for the development or street address, city, tower, floor and unit including any letter suffix. Request an existing plan, usable area, renovation notes, room photos and a slow continuous walkthrough with doorway transitions. Use available material even if a requested asset is absent.

Search for a building plan using the building and development, without sending private media or the precise unit to a search engine. Prefer developer sheets. Check the floor range, stack identifier, orientation, service balcony, entry, and bathroom plumbing against the media. Do not infer a stack solely from the unit digits. Resolve mismatches with the owner before labeling a unit confirmed. Record source, page/crop, dimensions and assumptions in the trace. If no credible plan exists, label the reconstruction estimated and ask for review of the 2D layout.

Run pipeline/extract.py with --media, --listing and --out to prepare the evidence for that session. Add --colmap when available. Use --offline for a local replay. Supply coordinates and heading explicitly only after confirming the building. See docs/BLUEPRINT_PIPELINE.md.

Read the full walkthrough in sequence and inspect dense transitions, the reverse route and mirrors. A camera turn is not necessarily a doorway. A COLMAP cluster may cover several rooms.

The whole procedure, from intake to hand-off, is the skill in skills/mirasa-apartment-reconstruction/SKILL.md. Read it by that path if your tool does not list skills. It turns the evidence into data under units/<id>/, compiles, inspects the plan and every bathroom view, tests paths and validates the actual mobile export with one command, foundation/verify.py. This file decides who does the work, the skill how it is done. For the engine itself start with foundation/README.md.
