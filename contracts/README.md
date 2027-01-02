# Mirasa Contracts (`contracts/`)

Language-neutral schemas, RESO DD 2.0 + Vietnam field registry, locked bilingual VI/EN copy table, and canonical fixtures for PR1–PR3 (`docs/APP_ARCHITECTURE_PLAN.md` §§3.4, 4.3, 4.8, 5.3, 5.5, 8.2).

## Contents

| File | Purpose |
| --- | --- |
| `mirasa.listing-1.schema.json` | Draft 2020-12 JSON Schema for canonical public listing dossiers (`mirasa.listing/1`), fact states (`confirmed` / `excluded` / `unknown` / `withheld`), provenance, and unit-precision privacy rules. |
| `mirasa.tour-bundle-1.schema.json` | Draft 2020-12 JSON Schema for published Godot Web tour manifests (`mirasa.tour-bundle/1`). |
| `mirasa.intake-1.schema.json` | Draft 2020-12 JSON Schema for frozen broker/landlord submission bundles (`mirasa.intake/1`), compatible with `pipeline/intake.py`. |
| `mirasa.tour-bridge-1.md` | Normative `mirasa.tour/1` `postMessage` bridge specification between the Next.js host and the framed Godot Web tour. |
| `listing-fields.seed.json` | 37 RESO DD 2.0 + Vietnam portal fields with bilingual labels and VI (diacritic + ASCII-folded) & EN Tier-0 detection phrases. |
| `copy.json` & `COPY_SHA256` | Authoritative locked VI/EN user-facing copy table (876 strings per locale, including `auth_account.atum`, `portal.*`, Wave-1 `site.*`, `landing.*`, `legal.privacy.*`, `legal.terms.*`, property room browser, 3-tier missing facts, account requests, and owner reply copy) and its SHA-256 digest. |
| `fixtures/zr3-1615.listing.json` | Canonical `mirasa.listing/1` dossier for Zurich 3 · 1615 (`unit_precision: "exact"`). |
| `fixtures/broker-floor-band.listing.json` | Broker listing fixture (`unit_precision: "floor_band"`) proving zero exact unit or stack leakage. |
| `fixtures/quick-questions.json` | 48 bilingual VI/EN visitor questions for Slice A5 Tier-0 matcher and escalation tests. |
| `fixtures/zr3-1615.jsonld.expected.json` | Deterministic Schema.org `RealEstateListing` + `Apartment` + `Offer` JSON-LD expectation for ZR3-1615. |
| `validate.mjs` | Zero-dependency Node 22+ ESM validator and contract test runner. |

## Verification

```bash
node contracts/validate.mjs
```
