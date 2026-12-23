#!/usr/bin/env node
/**
 * Self-contained Mirasa Contracts Validator & Test Runner (Zero external dependencies).
 * Requires Node 22+ (ESM). Exit code 0 on full pass, 1 on any failure.
 */

import { createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

let passed = 0;
let failed = 0;

function ok(msg) {
  passed += 1;
  console.log(`  PASS  ${msg}`);
}

function fail(msg) {
  failed += 1;
  console.error(`  FAIL  ${msg}`);
}

function check(cond, msg) {
  if (cond) ok(msg);
  else fail(msg);
}

function readJson(relPath) {
  return JSON.parse(readFileSync(join(__dirname, relPath), 'utf8'));
}

// ---------------------------------------------------------------------------
// Minimal Draft 2020-12 JSON Schema Validator (zero dependencies)
// ---------------------------------------------------------------------------

function resolvePointer(root, ref) {
  if (!ref.startsWith('#/')) {
    throw new Error(`Unsupported external/relative $ref: ${ref}`);
  }
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = root;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object' || !(part in cur)) {
      throw new Error(`Unresolvable $ref: ${ref}`);
    }
    cur = cur[part];
  }
  return cur;
}

function matchesType(val, type) {
  if (type === 'null') return val === null;
  if (type === 'boolean') return typeof val === 'boolean';
  if (type === 'string') return typeof val === 'string';
  if (type === 'number') return typeof val === 'number' && Number.isFinite(val);
  if (type === 'integer') return typeof val === 'number' && Number.isInteger(val);
  if (type === 'array') return Array.isArray(val);
  if (type === 'object') return val !== null && typeof val === 'object' && !Array.isArray(val);
  return false;
}

function checkFormat(val, fmt) {
  if (typeof val !== 'string') return true;
  if (fmt === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(val) && !Number.isNaN(Date.parse(val));
  if (fmt === 'date-time') {
    return (
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(val) &&
      !Number.isNaN(Date.parse(val))
    );
  }
  if (fmt === 'uri') {
    try {
      new URL(val);
      return true;
    } catch {
      return false;
    }
  }
  if (fmt === 'uuid') {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
  }
  return true;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== typeof b) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function validateSchema(data, schema, root = schema, path = '$') {
  const errors = [];
  if (schema === true) return errors;
  if (schema === false) {
    errors.push(`${path}: disallowed by false schema`);
    return errors;
  }

  if (schema.$ref) {
    const target = resolvePointer(root, schema.$ref);
    errors.push(...validateSchema(data, target, root, path));
  }

  if (schema.const !== undefined && !deepEqual(data, schema.const)) {
    errors.push(`${path}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(data)}`);
  }

  if (schema.enum && !schema.enum.some((v) => deepEqual(data, v))) {
    errors.push(`${path}: value ${JSON.stringify(data)} not in enum ${JSON.stringify(schema.enum)}`);
  }

  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(data, t))) {
      errors.push(`${path}: expected type ${types.join('|')}, got ${data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data}`);
      return errors;
    }
  }

  if (typeof data === 'string') {
    if (schema.minLength !== undefined && data.length < schema.minLength) {
      errors.push(`${path}: length ${data.length} < minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && data.length > schema.maxLength) {
      errors.push(`${path}: length ${data.length} > maxLength ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(data)) {
      errors.push(`${path}: "${data}" does not match pattern ${schema.pattern}`);
    }
    if (schema.format !== undefined && !checkFormat(data, schema.format)) {
      errors.push(`${path}: "${data}" invalid format ${schema.format}`);
    }
  }

  if (typeof data === 'number') {
    if (schema.minimum !== undefined && data < schema.minimum) {
      errors.push(`${path}: ${data} < minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && data > schema.maximum) {
      errors.push(`${path}: ${data} > maximum ${schema.maximum}`);
    }
    if (schema.exclusiveMinimum !== undefined && data <= schema.exclusiveMinimum) {
      errors.push(`${path}: ${data} <= exclusiveMinimum ${schema.exclusiveMinimum}`);
    }
  }

  if (Array.isArray(data)) {
    if (schema.minItems !== undefined && data.length < schema.minItems) {
      errors.push(`${path}: array length ${data.length} < minItems ${schema.minItems}`);
    }
    if (schema.maxItems !== undefined && data.length > schema.maxItems) {
      errors.push(`${path}: array length ${data.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.uniqueItems) {
      for (let i = 0; i < data.length; i += 1) {
        for (let j = i + 1; j < data.length; j += 1) {
          if (deepEqual(data[i], data[j])) {
            errors.push(`${path}: duplicate item at index ${j}`);
            break;
          }
        }
      }
    }
    if (schema.items) {
      data.forEach((item, idx) => {
        errors.push(...validateSchema(item, schema.items, root, `${path}[${idx}]`));
      });
    }
  }

  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const keys = Object.keys(data);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) {
      errors.push(`${path}: property count ${keys.length} < minProperties ${schema.minProperties}`);
    }
    if (schema.required) {
      for (const req of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(data, req)) {
          errors.push(`${path}: missing required property "${req}"`);
        }
      }
    }
    if (schema.propertyNames) {
      for (const k of keys) {
        errors.push(...validateSchema(k, schema.propertyNames, root, `${path}.<key:${k}>`));
      }
    }
    const props = schema.properties || {};
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(props, k)) {
        errors.push(...validateSchema(data[k], props[k], root, `${path}.${k}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: additional property "${k}" is not allowed`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        errors.push(...validateSchema(data[k], schema.additionalProperties, root, `${path}.${k}`));
      }
    }
  }

  if (schema.allOf) {
    for (const sub of schema.allOf) {
      errors.push(...validateSchema(data, sub, root, path));
    }
  }
  if (schema.anyOf) {
    const okAny = schema.anyOf.some((sub) => validateSchema(data, sub, root, path).length === 0);
    if (!okAny) errors.push(`${path}: failed anyOf`);
  }
  if (schema.oneOf) {
    const matches = schema.oneOf.filter((sub) => validateSchema(data, sub, root, path).length === 0).length;
    if (matches !== 1) errors.push(`${path}: expected exactly 1 oneOf match, got ${matches}`);
  }
  if (schema.not) {
    if (validateSchema(data, schema.not, root, path).length === 0) {
      errors.push(`${path}: matched forbidden "not" schema`);
    }
  }
  if (schema.if) {
    const ifMatched = validateSchema(data, schema.if, root, path).length === 0;
    if (ifMatched && schema.then) {
      errors.push(...validateSchema(data, schema.then, root, path));
    } else if (!ifMatched && schema.else) {
      errors.push(...validateSchema(data, schema.else, root, path));
    }
  }

  return errors;
}

function collectRefs(node, refs = []) {
  if (node && typeof node === 'object') {
    if (typeof node.$ref === 'string') refs.push(node.$ref);
    for (const v of Object.values(node)) collectRefs(v, refs);
  }
  return refs;
}

// ---------------------------------------------------------------------------
// 1. JSON Schema Structural Verification
// ---------------------------------------------------------------------------
console.log('\n[1] Validating JSON Schemas (Draft 2020-12)');

const listingSchema = readJson('mirasa.listing-1.schema.json');
const bundleSchema = readJson('mirasa.tour-bundle-1.schema.json');
const intakeSchema = readJson('mirasa.intake-1.schema.json');

for (const [name, schema] of [
  ['mirasa.listing-1.schema.json', listingSchema],
  ['mirasa.tour-bundle-1.schema.json', bundleSchema],
  ['mirasa.intake-1.schema.json', intakeSchema],
]) {
  check(schema.$schema === 'https://json-schema.org/draft/2020-12/schema', `${name} declares Draft 2020-12`);
  check(typeof schema.$id === 'string' && schema.$id.endsWith(name), `${name} has matching $id`);
  const refs = collectRefs(schema);
  let refsOk = true;
  for (const r of refs) {
    try {
      resolvePointer(schema, r);
    } catch {
      refsOk = false;
      fail(`${name} unresolvable $ref: ${r}`);
    }
  }
  if (refsOk) ok(`${name} all ${refs.length} $ref pointers resolve`);
}

// ---------------------------------------------------------------------------
// 2. Listing Fixtures vs mirasa.listing-1.schema.json + Negative Tests
// ---------------------------------------------------------------------------
console.log('\n[2] Validating Listing Fixtures & Negative Schema Rules');

const zr3 = readJson('fixtures/zr3-1615.listing.json');
const broker = readJson('fixtures/broker-floor-band.listing.json');

const zr3Errors = validateSchema(zr3, listingSchema);
check(zr3Errors.length === 0, `zr3-1615.listing.json validates against mirasa.listing-1.schema.json${zr3Errors.length ? ': ' + zr3Errors.slice(0, 3).join('; ') : ''}`);

const brokerErrors = validateSchema(broker, listingSchema);
check(brokerErrors.length === 0, `broker-floor-band.listing.json validates against mirasa.listing-1.schema.json${brokerErrors.length ? ': ' + brokerErrors.slice(0, 3).join('; ') : ''}`);

// Negative test 1: floor_band with confirmed unit_number must fail
const badLeak = structuredClone(broker);
badLeak.fields.unit_number = { state: 'confirmed', value: '1808B', provenance: 'owner_intake' };
check(validateSchema(badLeak, listingSchema).length > 0, 'Negative test: floor_band listing with confirmed unit_number is rejected');

// Negative test 2: floor_band with plan_status.stack must fail
const badStack = structuredClone(broker);
badStack.fields.plan_status.stack = 'CH08';
check(validateSchema(badStack, listingSchema).length > 0, 'Negative test: floor_band listing with plan_status.stack is rejected');

// Negative test 3: confirmed fact with boolean false must fail
const badConfirmedFalse = structuredClone(zr3);
badConfirmedFalse.fields.taxes_and_fees_included = { state: 'confirmed', value: false, provenance: 'owner_intake' };
check(validateSchema(badConfirmedFalse, listingSchema).length > 0, 'Negative test: confirmed fact with value=false is rejected');

// Negative test 4: unknown fact carrying value or provenance must fail
const badUnknownVal = structuredClone(zr3);
badUnknownVal.fields.pet_policy = { state: 'unknown', value: 'allowed' };
check(validateSchema(badUnknownVal, listingSchema).length > 0, 'Negative test: unknown fact with value is rejected');

// Negative test 5: private identity leak at top level must fail
const badPrivateProp = structuredClone(zr3);
badPrivateProp.unparsed_address = 'Unit 1615, Zurich 3, Vinhomes Ocean Park';
check(validateSchema(badPrivateProp, listingSchema).length > 0, 'Negative test: private top-level field unparsed_address is rejected');

// ---------------------------------------------------------------------------
// 3. Broker Floor-Band Privacy Leak Audit
// ---------------------------------------------------------------------------
console.log('\n[3] Auditing Broker Floor-Band Fixture for Zero Unit Leakage');

check(broker.unit_precision === 'floor_band', 'broker-floor-band.listing.json has unit_precision === "floor_band"');
check(broker.fields.unit_number?.state === 'withheld', 'broker-floor-band.listing.json withholds unit_number');
check(broker.fields.floor_level?.state === 'withheld', 'broker-floor-band.listing.json withholds floor_level');
check(!('stack' in (broker.fields.plan_status || {})), 'broker-floor-band.listing.json omits plan_status.stack');
check(broker.fields.floor_band?.state === 'confirmed' && broker.fields.floor_band?.value === 'mid', 'broker-floor-band.listing.json confirms floor_band = "mid"');

const brokerText = JSON.stringify(broker);
// Ensure no 4-digit apartment unit code like 1615, 1808, or stack CHxx leaks in slug/title/fields
check(!/\bCH\d{1,2}\b/i.test(brokerText), 'broker-floor-band.listing.json contains no stack identifier (CHxx)');
check(!/\d{3,4}[A-Z]?\b/.test(broker.title.vi) && !/\d{3,4}[A-Z]?\b/.test(broker.title.en), 'broker-floor-band.listing.json title contains no exact unit number');
check(!/-\d{4}(-|$)/.test(broker.slug), 'broker-floor-band.listing.json slug contains no 4-digit unit number');

// ---------------------------------------------------------------------------
// 4. Tour Bundle & Intake Schemas + Live pipeline/intake.py Compatibility
// ---------------------------------------------------------------------------
console.log('\n[4] Validating Tour Bundle & Intake Schemas + pipeline/intake.py Contract');

const sampleBundle = {
  schema: 'mirasa.tour-bundle/1',
  listing_key: zr3.listing_key,
  site_id: 'vn-hn-vop-zr3-1615',
  bundle_version: 1,
  engine: { name: 'godot', version: '4.7.2' },
  bridge_protocol: 'mirasa.tour/1',
  source_commit: '0fd729c',
  created_at: '2026-12-21T09:00:00+07:00',
  initial_bytes: 63963136,
  plan: {
    status: 'verified',
    source: {
      title: 'Published ZR3 sheet, floors 10-12 and 14-30',
      url: 'https://chungcuvinoceanpark.vn/wp-content/uploads/2026/12/mat-bang-tang-10-12-14-30-toa-zr3-vinhomes-ocean-park-hd.jpg',
      sheet: 'ZR3 floors 10-12 and 14-30',
      stack: 'CH15',
      checked_at: '2026-12-21',
    },
  },
  views: zr3.tour.views.map((v, idx) => ({ id: v.id, index: idx, label: v.label })),
  photos: zr3.media
    .filter((m) => m.media_category === 'Photo')
    .map((m) => ({
      id: m.photo_id,
      order: m.order,
      path: m.path,
      sha256: m.sha256,
      bytes: 245000,
      width: m.image_width,
      height: m.image_height,
      label: { vi: m.short_description_vi, en: m.short_description },
      view_id: m.view_id,
      sanitized: true,
      exif_stripped: true,
    })),
  poster: {
    path: 'poster.jpg',
    sha256: '4444444444444444444444444444444444444444444444444444444444444401',
    bytes: 185000,
    width: 1280,
    height: 720,
  },
  og_image: {
    path: 'og.jpg',
    sha256: '4444444444444444444444444444444444444444444444444444444444444402',
    bytes: 142000,
    width: 1200,
    height: 630,
  },
  video: {
    path: 'video/walkthrough-720p.mp4',
    sha256: '2222222222222222222222222222222222222222222222222222222222222201',
    bytes: 18400000,
    width: 1280,
    height: 720,
    duration_sec: 94.5,
    codec: 'h264',
    audio_stripped: true,
    fast_start: true,
  },
  files: [
    { path: 'godot/index.html', bytes: 42000, sha256: '5555555555555555555555555555555555555555555555555555555555555501', content_type: 'text/html; charset=utf-8' },
    { path: 'godot/index.js', bytes: 380000, sha256: '5555555555555555555555555555555555555555555555555555555555555502', content_type: 'application/javascript' },
    { path: 'godot/index.wasm', bytes: 39000000, sha256: '5555555555555555555555555555555555555555555555555555555555555503', content_type: 'application/wasm' },
    { path: 'godot/index.pck', bytes: 24500000, sha256: '5555555555555555555555555555555555555555555555555555555555555504', content_type: 'application/octet-stream' },
    { path: 'poster.jpg', bytes: 185000, sha256: '4444444444444444444444444444444444444444444444444444444444444401', content_type: 'image/jpeg' },
    { path: 'og.jpg', bytes: 142000, sha256: '4444444444444444444444444444444444444444444444444444444444444402', content_type: 'image/jpeg' },
  ],
};

const bundleErrs = validateSchema(sampleBundle, bundleSchema);
check(bundleErrs.length === 0, `Sample mirasa.tour-bundle/1 validates against schema${bundleErrs.length ? ': ' + bundleErrs.slice(0, 3).join('; ') : ''}`);

const badBundleSelf = structuredClone(sampleBundle);
badBundleSelf.files.push({ path: 'bundle.json', bytes: 123, sha256: '5555555555555555555555555555555555555555555555555555555555555599', content_type: 'application/json' });
check(validateSchema(badBundleSelf, bundleSchema).length > 0, 'Negative test: bundle.json listed inside files[] is rejected');

const sampleIntake = {
  schema: 'mirasa.intake/1',
  job_id: '0194b8e0-0001-7000-8000-000000000010',
  draft_id: '0194b8e0-0001-7000-8000-000000000011',
  submitted_at: '2026-12-21T09:00:00+07:00',
  site: {
    address: 'Vinhomes Ocean Park, Gia Lâm, Hà Nội',
    building: 'Zurich 3',
    floor: 16,
    unit: '1615',
    city: 'Hà Nội',
    development: 'Vinhomes Ocean Park',
    tower: 'ZR3',
    district: 'Gia Lâm',
  },
  trace: { owner_unit: '1615' },
  property_type: 'ResidentialLease',
  property_sub_type: 'Apartment',
  fields: {
    list_price: { state: 'confirmed', value: 15000000, currency: 'VND', frequency: 'Monthly' },
    deposit_months: { state: 'confirmed', value: 1 },
    advance_payment_months: { state: 'confirmed', value: 3 },
    taxes_and_fees_included: { state: 'excluded', value: false },
    living_area: { state: 'confirmed', value: 74.6, units: 'SquareMeters' },
    bedrooms_total: { state: 'confirmed', value: 2 },
    bathrooms_total_integer: { state: 'confirmed', value: 2 },
  },
  renovation_notes: '',
  publication: { unit_precision: 'exact', slug_hint: 'zr3-1615' },
  media: [
    { file: 'media/photo-01-3fa9c2e1.jpg', kind: 'photo', sha256: '1111111111111111111111111111111111111111111111111111111111111101', bytes: 245000, content_type: 'image/jpeg' },
    { file: 'media/video-01-9bc41a02.mov', kind: 'video', sha256: '2222222222222222222222222222222222222222222222222222222222222201', bytes: 18400000, content_type: 'video/quicktime' },
  ],
  lister: { account_id: '0194b8e0-0001-7000-8000-000000000099', kind: 'owner' },
  attestation: {
    rights_notice_version: 'v1-2026-12',
    rights_notice_digest: '6666666666666666666666666666666666666666666666666666666666666601',
    attested_at: '2026-12-21T08:59:00+07:00',
  },
};

const intakeErrs = validateSchema(sampleIntake, intakeSchema);
check(intakeErrs.length === 0, `Sample mirasa.intake/1 validates against schema${intakeErrs.length ? ': ' + intakeErrs.slice(0, 3).join('; ') : ''}`);

const badIntakePii = structuredClone(sampleIntake);
badIntakePii.lister.email = 'owner@example.com';
check(validateSchema(badIntakePii, intakeSchema).length > 0, 'Negative test: PII email in mirasa.intake/1 lister is rejected');

const badIntakeExt = structuredClone(sampleIntake);
badIntakeExt.media[0].file = 'media/photo-01-3fa9c2e1.exe';
check(validateSchema(badIntakeExt, intakeSchema).length > 0, 'Negative test: disallowed media extension in mirasa.intake/1 is rejected');

// Live pipeline/intake.py compatibility check
const tmpDir = mkdtempSync(join(tmpdir(), 'mirasa-intake-contract-'));
try {
  const mediaDir = join(tmpDir, 'media');
  mkdirSync(mediaDir);
  writeFileSync(join(mediaDir, 'photo-01-3fa9c2e1.jpg'), 'stub');
  writeFileSync(join(mediaDir, 'video-01-9bc41a02.mov'), 'stub');
  const listingPath = join(tmpDir, 'listing.json');
  writeFileSync(listingPath, JSON.stringify(sampleIntake, null, 2));

  const out = execFileSync('python3', [join(REPO_ROOT, 'pipeline/intake.py'), mediaDir, '--listing', listingPath], {
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out);
  check(parsed.step === 'lookup_plan', `pipeline/intake.py returns step === "lookup_plan" (got "${parsed.step}")`);
  check(Array.isArray(parsed.missing) && parsed.missing.length === 0, 'pipeline/intake.py reports missing === []');
  check(Array.isArray(parsed.conflicts) && parsed.conflicts.length === 0, 'pipeline/intake.py reports conflicts === []');
  check(typeof parsed.plan_query === 'string' && !parsed.plan_query.includes('1615'), 'pipeline/intake.py plan_query omits exact unit "1615"');
  check(parsed.media.photos.length === 1 && parsed.media.videos.length === 1, 'pipeline/intake.py inventories media files from mirasa.intake/1');
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 5. Field Registry Seed & Dossier Cross-Checks
// ---------------------------------------------------------------------------
console.log('\n[5] Validating RESO/VN Field Registry Seed & Dossier Cross-Checks');

const seed = readJson('listing-fields.seed.json');
const validCategories = new Set(['pricing', 'terms', 'layout', 'location', 'furnishing', 'policies', 'legal', 'building']);
const validOrigins = new Set(['reso', 'vn_ext', 'mirasa']);
const validValueKinds = new Set(['money_vnd', 'integer', 'decimal', 'area', 'months', 'boolean', 'enum', 'enum_set', 'text_i18n', 'text', 'date', 'item_list']);

check(Array.isArray(seed.fields) && seed.fields.length >= 25, `listing-fields.seed.json has ${seed.fields.length} fields (>= 25 required)`);

const fieldMap = new Map();
let seedIntegrityOk = true;
for (const f of seed.fields) {
  if (fieldMap.has(f.key)) {
    fail(`Duplicate field key in seed: ${f.key}`);
    seedIntegrityOk = false;
  }
  fieldMap.set(f.key, f);
  if (!validCategories.has(f.category)) {
    fail(`Invalid category "${f.category}" on field ${f.key}`);
    seedIntegrityOk = false;
  }
  if (!validOrigins.has(f.origin)) {
    fail(`Invalid origin "${f.origin}" on field ${f.key}`);
    seedIntegrityOk = false;
  }
  if (!validValueKinds.has(f.value_kind)) {
    fail(`Invalid value_kind "${f.value_kind}" on field ${f.key}`);
    seedIntegrityOk = false;
  }
  if ((f.value_kind === 'enum' || f.value_kind === 'enum_set') && (!Array.isArray(f.enum_values) || f.enum_values.length === 0)) {
    fail(`Missing enum_values on enum field ${f.key}`);
    seedIntegrityOk = false;
  }
  if (!f.label_vi || !f.label_en || !Array.isArray(f.detect_vi) || f.detect_vi.length < 2 || !Array.isArray(f.detect_en) || f.detect_en.length < 2) {
    fail(`Incomplete labels or detection phrases on field ${f.key}`);
    seedIntegrityOk = false;
  }
  // Check both diacritic and ASCII-folded Vietnamese variants exist
  const hasAsciiVi = f.detect_vi.some((p) => /^[\x00-\x7F]+$/.test(p));
  if (!hasAsciiVi) {
    fail(`Field ${f.key} detect_vi missing ASCII-folded Vietnamese phrases`);
    seedIntegrityOk = false;
  }
}
if (seedIntegrityOk) ok('All seed fields have unique keys, valid metadata, enum values, and VI (diacritic + ASCII) & EN phrases');

// Media-observable safety rule (§3.4.5)
check(fieldMap.get('furnishing_level')?.observable === false, 'furnishing_level is NOT media-observable (§3.4.5)');
check(fieldMap.get('furniture_items')?.observable === false, 'furniture_items is NOT media-observable (§3.4.5)');
check(fieldMap.get('unit_number')?.private_default === true, 'unit_number has private_default === true');

// Cross-check both listing fixtures against seed
for (const [label, doc] of [
  ['zr3-1615.listing.json', zr3],
  ['broker-floor-band.listing.json', broker],
]) {
  const txKind = doc.property_type === 'ResidentialLease' ? 'lease' : 'sale';
  const docKeys = Object.keys(doc.fields);
  const unknownToSeed = docKeys.filter((k) => !fieldMap.has(k));
  check(unknownToSeed.length === 0, `${label}: every field exists in listing-fields.seed.json${unknownToSeed.length ? ' (unknown: ' + unknownToSeed.join(', ') + ')' : ''}`);

  const requiredForTx = seed.fields.filter((f) => f.applies_to.includes(txKind)).map((f) => f.key);
  const missingApplicable = requiredForTx.filter((k) => !(k in doc.fields));
  check(missingApplicable.length === 0, `${label}: includes all ${requiredForTx.length} applicable ${txKind} fields${missingApplicable.length ? ' (missing: ' + missingApplicable.join(', ') + ')' : ''}`);

  // Verify note_refs resolve
  let refsValid = true;
  for (const [k, f] of Object.entries(doc.fields)) {
    if (f.note_ref && !(f.note_ref in doc.fields)) {
      fail(`${label}: fields.${k}.note_ref "${f.note_ref}" does not exist`);
      refsValid = false;
    }
  }
  if (refsValid) ok(`${label}: all field note_ref pointers resolve`);

  // Verify media view_ids & photo_id path integrity
  const viewIds = new Set(doc.tour.views.map((v) => v.id));
  let mediaOk = true;
  for (const m of doc.media) {
    if (m.media_category === 'Photo') {
      if (m.path !== `godot/photos/${m.photo_id}.jpg` || m.photo_id !== m.sha256) {
        fail(`${label}: photo ${m.media_key} path/photo_id/sha256 mismatch`);
        mediaOk = false;
      }
      if (m.view_id && !viewIds.has(m.view_id)) {
        fail(`${label}: photo ${m.media_key} references unknown view_id "${m.view_id}"`);
        mediaOk = false;
      }
    }
  }
  if (mediaOk) ok(`${label}: all photo paths match digests and resolve to tour.views`);
}

// Verify ZR3-1615 specific OD-6 confirmed terms & calc arithmetic
check(zr3.fields.list_price.value === 15000000 && zr3.fields.list_price.currency === 'VND' && zr3.fields.list_price.frequency === 'Monthly', 'ZR3-1615 confirmed rent = 15,000,000 VND/month');
check(zr3.fields.deposit_months.value === 1 && zr3.fields.advance_payment_months.value === 3, 'ZR3-1615 confirmed deposit = 1 month, advance = 3 months');
check(zr3.fields.taxes_and_fees_included.state === 'excluded' && zr3.fields.taxes_and_fees_included.value === false, 'ZR3-1615 taxes_and_fees_included is explicitly excluded');
check(zr3.calc.move_in_total.value === (zr3.fields.deposit_months.value + zr3.fields.advance_payment_months.value) * zr3.fields.list_price.value, 'ZR3-1615 calc.move_in_total === 60,000,000 VND');
check(zr3.fields.plan_status.value === 'verified' && zr3.fields.plan_status.stack === 'CH15', 'ZR3-1615 plan_status verified with stack CH15');
check(zr3.fields.bedrooms_total.value === 2 && zr3.fields.bathrooms_total_integer.value === 2 && zr3.fields.living_area.value === 74.6, 'ZR3-1615 confirmed 2BR / 2WC / 74.6 m²');

// ---------------------------------------------------------------------------
// 6. Quick-Questions Fixture & Live Tier-0 Matcher Verification
// ---------------------------------------------------------------------------
console.log('\n[6] Validating Quick-Questions Fixture & Tier-0 Phrase Detection');

const qq = readJson('fixtures/quick-questions.json');
check(Array.isArray(qq.cases) && qq.cases.length >= 40, `quick-questions.json has ${qq.cases.length} cases (>= 40 required)`);

function normalizeVi(text) {
  return text
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9/²\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function phraseMatches(normText, normPhrase) {
  if (!normPhrase) return false;
  const re = new RegExp(`(?:^|\\s)${escapeRegExp(normPhrase)}(?:$|\\s)`);
  return re.test(normText);
}

// Precompute normalized phrases per field
const compiledSeed = seed.fields.map((f) => ({
  key: f.key,
  phrases: Array.from(new Set([...f.detect_vi, ...f.detect_en].map(normalizeVi).filter(Boolean))),
}));

let qqAllValid = true;
let qqMatchPass = 0;
for (const c of qq.cases) {
  for (const k of c.expected_field_keys) {
    if (!fieldMap.has(k)) {
      fail(`quick-questions case ${c.id} references unknown field_key "${k}"`);
      qqAllValid = false;
    }
  }
  const normQ = normalizeVi(c.text);
  const matched = compiledSeed
    .filter((f) => f.phrases.some((p) => phraseMatches(normQ, p)))
    .map((f) => f.key);

  const expectedSorted = [...c.expected_field_keys].sort();
  const matchedSorted = [...matched].sort();
  if (deepEqual(expectedSorted, matchedSorted)) {
    qqMatchPass += 1;
  } else {
    fail(`Tier-0 mismatch on ${c.id} ("${c.text}"): expected [${expectedSorted.join(', ')}], got [${matchedSorted.join(', ')}]`);
    qqAllValid = false;
  }

  // Verify escalation expectation against ZR3-1615 dossier
  const expectedEscalate =
    c.expected_field_keys.length === 0 ||
    c.expected_field_keys.some((k) => {
      const entry = zr3.fields[k];
      return !entry || entry.state === 'unknown' || entry.state === 'withheld';
    });
  if (c.should_escalate_on_zr3 !== expectedEscalate) {
    fail(`Escalation flag mismatch on ${c.id}: fixture=${c.should_escalate_on_zr3}, derived=${expectedEscalate}`);
    qqAllValid = false;
  }
}
if (qqAllValid) {
  ok(`All ${qqMatchPass}/${qq.cases.length} quick-questions map cleanly via Tier-0 detection and match ZR3-1615 escalation rules`);
}

// ---------------------------------------------------------------------------
// 7. JSON-LD Expected Fixture Verification (§3.4.8)
// ---------------------------------------------------------------------------
console.log('\n[7] Validating ZR3-1615 Expected JSON-LD Projection');

const jsonld = readJson('fixtures/zr3-1615.jsonld.expected.json');
check(jsonld['@context'] === 'https://schema.org' && jsonld['@type'] === 'RealEstateListing', 'JSON-LD has Schema.org RealEstateListing context & type');
check(jsonld.url === `https://mirasa.atumplatform.com/p/${zr3.slug}`, 'JSON-LD url matches zr3-1615 slug');
check(
  jsonld.image?.[0] === `https://mirasa-tours.atumplatform.com/tours/${zr3.listing_key}/${zr3.tour.bundle_sha256}/og.jpg`,
  'JSON-LD og.jpg image URL matches listing_key and bundle_sha256',
);
check(jsonld.mainEntity?.['@type'] === 'Apartment', 'JSON-LD mainEntity is Apartment');
check(
  jsonld.mainEntity?.numberOfBedrooms === zr3.fields.bedrooms_total.value &&
    jsonld.mainEntity?.numberOfBathroomsTotal === zr3.fields.bathrooms_total_integer.value &&
    jsonld.mainEntity?.floorSize?.value === zr3.fields.living_area.value &&
    jsonld.mainEntity?.floorSize?.unitCode === 'MTK' &&
    jsonld.mainEntity?.floorLevel === String(zr3.fields.floor_level.value),
  'JSON-LD Apartment specs match ZR3-1615 confirmed facts and UN/CEFACT MTK unit',
);
check(
  jsonld.offers?.businessFunction === 'http://purl.org/goodrelations/v1#LeaseOut' &&
    jsonld.offers?.priceSpecification?.length === 3 &&
    jsonld.offers.priceSpecification[0].price === 15000000 &&
    jsonld.offers.priceSpecification[0].unitCode === 'MON' &&
    jsonld.offers.priceSpecification[0].valueAddedTaxIncluded === false &&
    jsonld.offers.priceSpecification[1].price === 15000000 &&
    jsonld.offers.priceSpecification[2].price === 45000000,
  'JSON-LD Offer emits GoodRelations LeaseOut, monthly MON rent with valueAddedTaxIncluded:false, 1m deposit, 3m advance',
);
check(
  !('petsAllowed' in jsonld.mainEntity) &&
    !('availability' in jsonld.offers) &&
    !('leaseLength' in jsonld.offers),
  'JSON-LD omits unknown fields (petsAllowed, availability, leaseLength)',
);

// ---------------------------------------------------------------------------
// 8. Locked Bilingual Copy Table & COPY_SHA256
// ---------------------------------------------------------------------------
console.log('\n[8] Validating Locked Bilingual VI/EN Copy Table & COPY_SHA256');

const copyRaw = readFileSync(join(__dirname, 'copy.json'));
const copy = JSON.parse(copyRaw.toString('utf8'));
const copyShaFile = readFileSync(join(__dirname, 'COPY_SHA256'), 'utf8').trim();
const actualCopySha = createHash('sha256').update(copyRaw).digest('hex');

check(copyShaFile.startsWith(actualCopySha), `COPY_SHA256 matches actual SHA-256 of copy.json (${actualCopySha.slice(0, 12)}...)`);
check(copy.locales && copy.locales.vi && copy.locales.en, 'copy.json defines locales.vi and locales.en');

function extractPlaceholders(str) {
  return Array.from(new Set([...str.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]))).sort();
}

let leafCount = 0;
let copyParityOk = true;
function compareTree(viNode, enNode, path = '') {
  if (typeof viNode === 'string' && typeof enNode === 'string') {
    leafCount += 1;
    if (!viNode.trim() || !enNode.trim()) {
      fail(`Empty copy string at ${path}`);
      copyParityOk = false;
    }
    if (/\b(TODO|TBD|FIXME)\b/.test(viNode) || /\b(TODO|TBD|FIXME)\b/.test(enNode)) {
      fail(`Unfinished placeholder marker at ${path}`);
      copyParityOk = false;
    }
    const pVi = extractPlaceholders(viNode);
    const pEn = extractPlaceholders(enNode);
    if (!deepEqual(pVi, pEn)) {
      fail(`Placeholder mismatch at ${path}: vi=[${pVi.join(',')}] vs en=[${pEn.join(',')}]`);
      copyParityOk = false;
    }
    return;
  }
  if (viNode && enNode && typeof viNode === 'object' && typeof enNode === 'object' && !Array.isArray(viNode) && !Array.isArray(enNode)) {
    const kVi = Object.keys(viNode).sort();
    const kEn = Object.keys(enNode).sort();
    const onlyVi = kVi.filter((k) => !Object.prototype.hasOwnProperty.call(enNode, k));
    const onlyEn = kEn.filter((k) => !Object.prototype.hasOwnProperty.call(viNode, k));
    if (onlyVi.length || onlyEn.length) {
      fail(`Key parity mismatch at ${path || '<root>'}: onlyVi=[${onlyVi.join(',')}] onlyEn=[${onlyEn.join(',')}]`);
      copyParityOk = false;
    }
    for (const k of kVi) {
      if (Object.prototype.hasOwnProperty.call(enNode, k)) {
        compareTree(viNode[k], enNode[k], path ? `${path}.${k}` : k);
      }
    }
    return;
  }
  fail(`Type mismatch between vi and en at ${path}`);
  copyParityOk = false;
}

compareTree(copy.locales.vi, copy.locales.en);
if (copyParityOk) {
  ok(`100% recursive key parity & {placeholder} parity across ${leafCount} VI/EN copy strings`);
}

const requiredDedicatedCopyKeys = [
  'site.header.nav_explore',
  'site.header.nav_list_property',
  'site.header.nav_account',
  'site.header.nav_sign_in',
  'site.header.nav_sign_out',
  'site.header.language_toggle_aria',
  'site.header.menu_open_aria',
  'site.header.menu_close_aria',
  'site.footer.tagline',
  'site.footer.link_privacy',
  'site.footer.link_terms',
  'site.footer.link_list_free',
  'site.footer.link_support',
  'site.footer.support_email',
  'site.footer.location',
  'site.footer.copyright',
  'site.not_found.heading',
  'site.not_found.body',
  'site.not_found.cta_home',
  'site.not_found.cta_list',
  'landing.hero.heading',
  'landing.hero.support_verified',
  'landing.hero.support_estimated',
  'landing.photo_pair.heading',
  'landing.mira_proof.heading',
  'landing.owner_section.heading',
  'landing.owner_section.cta',
  'legal.privacy.title',
  'legal.privacy.last_updated_date',
  'legal.privacy.sections.operator.title',
  'legal.privacy.sections.operator.body',
  'legal.privacy.sections.data_collected.body',
  'legal.privacy.sections.google_sign_in.body',
  'legal.privacy.sections.mira_ai.body',
  'legal.privacy.sections.retention.body',
  'legal.privacy.sections.sharing_processors.body',
  'legal.privacy.sections.your_rights.body',
  'legal.privacy.sections.changes.body',
  'legal.terms.title',
  'legal.terms.last_updated_date',
  'legal.terms.sections.about.body',
  'legal.terms.sections.eligibility.body',
  'legal.terms.sections.accuracy_disclaimers.body',
  'legal.terms.sections.credits_referrals.body',
  'legal.terms.sections.lister_rights_conduct.body',
  'legal.terms.sections.availability_liability.body',
  'legal.terms.sections.contact.body',
  'listing.rent_price_label',
  'listing.sale_price_label',
  'listing.top_bar.supply_cta',
  'listing.tour_card.slow_connection_title',
  'listing.tour_card.slow_connection_body',
  'listing.tour_card.view_photos_while_loading',
  'listing.sections.home_title',
  'listing.sections.costs_terms_title',
  'listing.sections.building_area_title',
  'listing.sections.updated_at',
  'listing.sections.provenance_summary',
  'listing.sections.from_floor_plan_note',
  'listing.price_panel.move_in_heading',
  'listing.price_panel.fees_unclear',
  'listing.price_panel.available_now',
  'listing.price_panel.quarterly_payment_note',
  'listing.media.render_3d_badge',
  'listing.media.real_photo_note',
  'listing.mobile_bar.book_viewing',
  'listing.room_browser.section_title',
  'listing.room_browser.stand_here_cta',
  'listing.missing_facts.remaining_count',
  'listing.room_labels.living_dining',
  'listing.room_labels.balcony',
  'listing.room_labels.kitchen',
  'listing.room_labels.loggia',
  'listing.room_labels.entry',
  'listing.room_labels.common_wc',
  'listing.room_labels.master_bedroom',
  'listing.room_labels.master_ensuite',
  'listing.room_labels.bedroom_2',
  'listing.lead_form.book_viewing_cta',
  'listing.lead_form.zalo_same_checkbox',
  'listing.lead_form.add_note_toggle',
  'listing.lead_form.not_shown_publicly',
  'listing.ask_owner.no_email_warning',
  'listing.ask_owner.prefill_questions.management_fee_vnd',
  'listing.ask_owner.prefill_questions.utilities',
  'listing.ask_owner.prefill_questions.min_lease_months',
  'listing.ask_owner.prefill_questions.availability_date',
  'listing.ask_owner.prefill_questions.furnishing_level',
  'listing.ask_owner.prefill_questions.pet_policy',
  'listing.ask_owner.prefill_questions.parking_policy',
  'mira.honest_heading',
  'auth_account.signin.consent_notice',
  'auth_account.signin.referral_bound_label',
  'auth_account.signin.context_mira_subtitle',
  'auth_account.signin.context_create_subtitle',
  'auth_account.credits.consumed_label',
  'auth_account.dashboard.properties_title',
  'auth_account.dashboard.leads_title',
  'auth_account.dashboard.back_to_account',
  'auth_account.dashboard.tasks_heading',
  'auth_account.dashboard.requests_title',
  'auth_account.dashboard.open_questions_email_hint',
  'intake.status.saved',
  'intake.pricing.rent_label',
  'intake.pricing.sale_label',
  'intake.submit.active_job_error',
  'owner_qa.fact_state_confirmed',
  'owner_qa.fact_state_excluded',
  'owner_qa.select_placeholder',
  'owner_qa.boolean_yes_label',
  'owner_qa.publish_option_public',
  'owner_qa.publish_option_private',
  'owner_qa.expired_title',
];
function getCopyAtPath(root, dotted) {
  return dotted.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), root);
}
const missingDedicated = requiredDedicatedCopyKeys.filter(
  (k) => typeof getCopyAtPath(copy.locales.vi, k) !== 'string' || typeof getCopyAtPath(copy.locales.en, k) !== 'string',
);
check(
  missingDedicated.length === 0,
  `All ${requiredDedicatedCopyKeys.length} dedicated UI & Wave-1 copy keys exist in VI & EN${missingDedicated.length ? ' (missing: ' + missingDedicated.join(', ') + ')' : ''}`,
);

// Content hygiene & owner alias privacy checks across copy.json
const copyTextAll = JSON.stringify(copy.locales);
const copyLegalAndSiteText = JSON.stringify({
  vi: { site: copy.locales.vi.site, legal: copy.locales.vi.legal },
  en: { site: copy.locales.en.site, legal: copy.locales.en.legal },
});
check(!/chuẩn xác 100%|100% accurate/i.test(copyTextAll), 'copy.json contains no "chuẩn xác 100%" or "100% accurate" claims');
check(!/không chỉnh sửa|chưa chỉnh sửa|\bunedited\b/i.test(copyTextAll), 'copy.json contains no unedited-photo claims contradicting privacy scrubbing');
check(!/trên mạng di động/i.test(copyTextAll), 'copy.json contains no desktop-inaccurate "trên mạng di động" prompt');
check(
  !/anka\s+ventures|\b(llc|inc\.|corp\.|ltd\.|tnhh|cổ phần)\b/i.test(copyTextAll),
  'copy.json contains no corporate entity names (alias-only policy)',
);
check(
  copy.locales.vi.site.footer.support_email === 'support@atumplatform.com' &&
    copy.locales.en.site.footer.support_email === 'support@atumplatform.com' &&
    copy.locales.vi.site.footer.copyright === '© Mirasa' &&
    copy.locales.en.site.footer.copyright === '© Mirasa',
  'site.footer uses Atum Platform alias email (support@atumplatform.com) and © Mirasa',
);
check(
  !/[a-z0-9._%+-]+@(?!atumplatform\.com\b)[a-z0-9.-]+\.[a-z]{2,}/i.test(copyLegalAndSiteText) &&
    !/\b0\d{2,3}[\s.-]?\d{3}[\s.-]?\d{3,4}\b/.test(copyLegalAndSiteText),
  'site.* and legal.* contain no personal emails or phone numbers',
);

// ---------------------------------------------------------------------------
// 9. Tour Bridge Specification Completeness
// ---------------------------------------------------------------------------
console.log('\n[9] Checking mirasa.tour-bridge-1.md Specification Coverage');

const bridgeMd = readFileSync(join(__dirname, 'mirasa.tour-bridge-1.md'), 'utf8');
const requiredBridgeTokens = [
  'mirasa.tour/1',
  'tour.hello',
  'host.ready',
  'tour.ready',
  'tour.state',
  'tour.room',
  'tour.action',
  'tour.ui',
  'tour.ack',
  'tour.error',
  'cmd.pause',
  'cmd.jump',
  'cmd.open_photo',
  'cmd.close_overlays',
  'cmd.set_period',
  'cmd.toggle_lights',
  'cmd.toggle_curtains',
  '/hosts.json',
  'targetOrigin',
  'nonce',
];
const missingBridgeTokens = requiredBridgeTokens.filter((tok) => !bridgeMd.includes(tok));
check(
  missingBridgeTokens.length === 0,
  `mirasa.tour-bridge-1.md specifies all ${requiredBridgeTokens.length} required protocol symbols${missingBridgeTokens.length ? ' (missing: ' + missingBridgeTokens.join(', ') + ')' : ''}`,
);

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
if (failed > 0) {
  process.exit(1);
}
