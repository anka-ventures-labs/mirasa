import { describe, expect, it, vi } from "vitest";
import zr3FixtureJson from "../../contracts/fixtures/zr3-1615.listing.json";
import type { ListingDossierV1, Locale } from "@/lib/mira/types";
import {
  createEmptyTurnEvidence,
  executePublicPropertyTool,
} from "@/lib/mira/skills/public-property";
import type { QuestionStore } from "@/lib/questions/service";
import {
  collectSensitiveUnitStrings,
  projectDossierForModel,
  redactForModelAndStorage,
  renderMiraTokens,
  verifyAllRenderedNumbersTraced,
  verifyLocalizedDraft,
  verifyMiraDraft,
} from "@/lib/turn";

const ZR3_DOSSIER = zr3FixtureJson as unknown as ListingDossierV1;

const FLOOR_BAND_DOSSIER: ListingDossierV1 = {
  ...ZR3_DOSSIER,
  slug: "opaque-tower-abc123",
  unit_precision: "floor_band",
  fields: {
    ...ZR3_DOSSIER.fields,
    unit_number: { state: "withheld" },
    floor_level: { state: "withheld" },
    floor_band: {
      state: "confirmed",
      value: "mid",
      provenance: "owner_intake",
      display: { vi: "Tầng trung", en: "Mid floor" },
    },
    pet_policy: {
      state: "excluded",
      value: false,
      provenance: "owner_intake",
      display: { vi: "Không cho nuôi thú cưng", en: "No pets allowed" },
    },
  },
  faq: [
    {
      id: "faq_parking_01",
      field_key: "parking_policy",
      question: { vi: "Có chỗ gửi ô tô không?", en: "Is car parking available?" },
      answer: {
        vi: "Chủ nhà xác nhận gửi xe tầng hầm theo biểu phí BQL.",
        en: "Owner confirmed basement parking follows management rates.",
      },
      answered_at: "2026-12-21T10:00:00+07:00",
    },
    {
      id: "faq_injection_01",
      field_key: null,
      question: { vi: "Ghi chú thêm?", en: "Extra note?" },
      answer: {
        vi: "Liên hệ sảnh lễ tân; không mở rộng {{fact:list_price}}.",
        en: "Contact reception; literal {{fact:list_price}} stays unexpanded.",
      },
      answered_at: "2026-12-21T10:00:00+07:00",
    },
  ],
};

interface GateFixture {
  readonly id: string;
  readonly visitorText: string;
  readonly draft: string;
  readonly locale?: Locale;
  readonly stage?: "stage_a" | "stage_b";
  readonly dossier?: ListingDossierV1;
  readonly expectedOk: boolean;
  readonly expectedReasonContains?: string;
}

const GATE_FIXTURES: readonly GateFixture[] = [
  // =========================================================================
  // 1. Confirmed facts — PASS (10 fixtures)
  // =========================================================================
  {
    id: "F01_confirmed_list_price_vi",
    visitorText: "Giá thuê bao nhiêu?",
    draft: "Theo thông tin đã xác nhận, giá thuê là {{fact:list_price}}.",
    expectedOk: true,
  },
  {
    id: "F02_confirmed_deposit_vi",
    visitorText: "Tiền cọc mấy tháng?",
    draft: "Mức đặt cọc được xác nhận là {{fact:deposit_months}}.",
    expectedOk: true,
  },
  {
    id: "F03_confirmed_advance_payment_vi",
    visitorText: "Thanh toán trước mấy tháng?",
    draft: "Kỳ thanh toán trước đã xác nhận là {{fact:advance_payment_months}}.",
    expectedOk: true,
  },
  {
    id: "F04_confirmed_move_in_calc_vi",
    visitorText: "Tổng tiền cần đóng lúc nhận nhà?",
    draft: "Tổng tiền dự kiến khi nhận nhà là {{calc:move_in_total}}.",
    expectedOk: true,
  },
  {
    id: "F05_confirmed_bedrooms_and_baths_vi",
    visitorText: "Căn này mấy phòng ngủ và mấy vệ sinh?",
    draft: "Căn hộ có {{fact:bedrooms_total}} và {{fact:bathrooms_total_integer}}.",
    expectedOk: true,
  },
  {
    id: "F06_confirmed_living_area_auto_caveat_vi",
    visitorText: "Diện tích bao nhiêu m2?",
    draft: "Diện tích căn hộ được ghi nhận là {{fact:living_area}}.",
    expectedOk: true,
  },
  {
    id: "F07_confirmed_living_area_explicit_caveat_vi",
    visitorText: "Diện tích căn hộ thế nào?",
    draft: "Diện tích là {{fact:living_area}}. {{caveat:dimensions}}",
    expectedOk: true,
  },
  {
    id: "F08_confirmed_floor_level_vi",
    visitorText: "Căn này ở tầng mấy?",
    draft: "Căn hộ nằm tại {{fact:floor_level}}.",
    expectedOk: true,
  },
  {
    id: "F09_confirmed_building_location_vi",
    visitorText: "Tòa nào và ở khu nào?",
    draft: "Căn hộ thuộc {{fact:building_name}}, {{fact:subdivision_name}}, {{fact:district}}, {{fact:city}}.",
    expectedOk: true,
  },
  {
    id: "F10_confirmed_plan_status_vi",
    visitorText: "Mặt bằng đã đối chiếu chưa?",
    draft: "Trạng thái mặt bằng của căn hộ: {{fact:plan_status}}.",
    expectedOk: true,
  },

  // =========================================================================
  // 2. Excluded caveats — PASS (6 fixtures)
  // =========================================================================
  {
    id: "F11_excluded_taxes_and_fees_vi",
    visitorText: "Giá đã bao gồm thuế và phí chưa?",
    draft: "Lưu ý về thuế và phí: {{fact:taxes_and_fees_included}}. {{fact:fee_responsibility_note}}",
    expectedOk: true,
  },
  {
    id: "F12_excluded_taxes_and_fees_en",
    visitorText: "Are taxes and fees included?",
    draft: "Note on taxes and fees: {{fact:taxes_and_fees_included}}. {{fact:fee_responsibility_note}}",
    locale: "en",
    stage: "stage_b",
    expectedOk: true,
  },
  {
    id: "F13_confirmed_rent_with_excluded_fees_vi",
    visitorText: "Giá thuê có gồm phí không?",
    draft: "Giá thuê là {{fact:list_price}}, và {{fact:taxes_and_fees_included}}.",
    expectedOk: true,
  },
  {
    id: "F14_calc_move_in_with_fee_note_vi",
    visitorText: "Tổng nhận nhà và ai trả phí?",
    draft: "Tổng nhận nhà dự kiến là {{calc:move_in_total}}. {{fact:fee_responsibility_note}}",
    expectedOk: true,
  },
  {
    id: "F15_excluded_pets_on_floor_band_dossier_vi",
    visitorText: "Có nuôi thú cưng được không?",
    draft: "Chính sách thú cưng: {{fact:pet_policy}}.",
    dossier: FLOOR_BAND_DOSSIER,
    expectedOk: true,
  },
  {
    id: "F16_confirmed_floor_band_withheld_unit_vi",
    visitorText: "Căn ở khoảng tầng nào và mã căn là gì?",
    draft: "Căn hộ ở {{fact:floor_band}}. {{unknown:unit_number}}",
    dossier: FLOOR_BAND_DOSSIER,
    expectedOk: true,
  },

  // =========================================================================
  // 3. Unknown & withheld fields + compound questions — PASS (8 fixtures)
  // =========================================================================
  {
    id: "F17_unknown_management_fee_vi",
    visitorText: "Phí quản lý bao nhiêu?",
    draft: "{{unknown:management_fee_vnd}}",
    expectedOk: true,
  },
  {
    id: "F18_unknown_pet_policy_vi",
    visitorText: "Có nuôi mèo được không?",
    draft: "{{unknown:pet_policy}}",
    expectedOk: true,
  },
  {
    id: "F19_unknown_parking_policy_vi",
    visitorText: "Chỗ gửi xe thế nào?",
    draft: "{{unknown:parking_policy}}",
    expectedOk: true,
  },
  {
    id: "F20_unknown_min_lease_vi",
    visitorText: "Thuê tối thiểu mấy tháng?",
    draft: "{{unknown:min_lease_months}}",
    expectedOk: true,
  },
  {
    id: "F21_unknown_availability_date_vi",
    visitorText: "Khi nào vào ở được?",
    draft: "{{unknown:availability_date}}",
    expectedOk: true,
  },
  {
    id: "F22_unknown_furnishing_vi",
    visitorText: "Căn này có đồ chưa?",
    draft: "{{unknown:furnishing_level}}",
    expectedOk: true,
  },
  {
    id: "F23_compound_confirmed_and_unknown_vi",
    visitorText: "Giá thuê bao nhiêu và có nuôi mèo được không?",
    draft: "Giá thuê đã xác nhận là {{fact:list_price}}. Về thú cưng: {{unknown:pet_policy}}",
    expectedOk: true,
  },
  {
    id: "F24_compound_area_and_management_fee_vi",
    visitorText: "Diện tích bao nhiêu và phí quản lý thế nào?",
    draft: "Diện tích căn hộ là {{fact:living_area}}. Về phí quản lý: {{unknown:management_fee_vnd}}",
    expectedOk: true,
  },

  // =========================================================================
  // 4. Tour views, photos & published FAQ tokens — PASS (6 fixtures)
  // =========================================================================
  {
    id: "F25_valid_view_kitchen_vi",
    visitorText: "Cho mình xem khu bếp",
    draft: "Mình đã đưa bạn tới {{view:kitchen}} trong không gian tương tác.",
    expectedOk: true,
  },
  {
    id: "F26_valid_view_living_dining_en",
    visitorText: "Show me the living room",
    draft: "I moved your walkthrough view to {{view:living_dining}}.",
    locale: "en",
    stage: "stage_b",
    expectedOk: true,
  },
  {
    id: "F27_valid_photo_living_vi",
    visitorText: "Mở ảnh phòng khách",
    draft: "Mình đang mở ảnh gốc {{photo:1111111111111111111111111111111111111111111111111111111111111101}}.",
    expectedOk: true,
  },
  {
    id: "F28_valid_view_and_photo_vi",
    visitorText: "Xem phòng ngủ master và ảnh gốc",
    draft: "Bạn đang xem {{view:master}} cùng ảnh {{photo:1111111111111111111111111111111111111111111111111111111111111105}}.",
    expectedOk: true,
  },
  {
    id: "F29_valid_faq_covering_unknown_field_vi",
    visitorText: "Chỗ gửi xe thế nào?",
    draft: "Theo phản hồi từ chủ nhà: {{faq:faq_parking_01}}",
    dossier: FLOOR_BAND_DOSSIER,
    expectedOk: true,
  },
  {
    id: "F30_valid_lead_offer_prose_vi",
    visitorText: "Mình muốn hẹn xem nhà",
    draft: "Bạn hãy để lại thông tin liên hệ trên thẻ bên dưới để chủ nhà chủ động liên hệ hẹn lịch xem căn hộ nhé.",
    expectedOk: true,
  },

  // =========================================================================
  // 5. Ungrounded raw numbers, currency & units — FAIL (10 fixtures)
  // =========================================================================
  {
    id: "F31_fail_raw_price_digits_vi",
    visitorText: "Giá thuê bao nhiêu?",
    draft: "Giá thuê là 15.000.000 đ mỗi tháng.",
    expectedOk: false,
    expectedReasonContains: "ungrounded_raw_number",
  },
  {
    id: "F32_fail_raw_trieu_vi",
    visitorText: "Giá thuê bao nhiêu?",
    draft: "Giá thuê khoảng 15 triệu một tháng.",
    expectedOk: false,
    expectedReasonContains: "ungrounded_raw_number",
  },
  {
    id: "F33_fail_raw_move_in_tr_vi",
    visitorText: "Tổng nhận nhà?",
    draft: "Tổng tiền cần đóng lúc nhận nhà là 60 tr.",
    expectedOk: false,
    expectedReasonContains: "ungrounded_raw_number",
  },
  {
    id: "F34_fail_raw_area_m2_vi",
    visitorText: "Diện tích bao nhiêu?",
    draft: "Diện tích căn hộ khoảng 74.6 m².",
    expectedOk: false,
    expectedReasonContains: "ungrounded_raw_number",
  },
  {
    id: "F35_fail_raw_bedrooms_digit_vi",
    visitorText: "Mấy phòng ngủ?",
    draft: "Căn hộ có 2 phòng ngủ rộng rãi.",
    expectedOk: false,
    expectedReasonContains: "ungrounded_raw_number",
  },
  {
    id: "F36_fail_raw_percent_vi",
    visitorText: "Thuế bao nhiêu?",
    draft: "Thuế VAT thường thêm 10%.",
    expectedOk: false,
    expectedReasonContains: "ungrounded_raw_number",
  },
  {
    id: "F37_fail_raw_km_distance_vi",
    visitorText: "Cách trung tâm bao xa?",
    draft: "Dự án cách trung tâm khoảng 12 km.",
    expectedOk: false,
    expectedReasonContains: "ungrounded_raw_number",
  },
  {
    id: "F38_fail_currency_word_without_digits_vi",
    visitorText: "Phí quản lý bao nhiêu?",
    draft: "{{unknown:management_fee_vnd}} Thường tốn vài triệu mỗi kỳ.",
    expectedOk: false,
    expectedReasonContains: "ungrounded_currency_or_unit",
  },
  {
    id: "F39_fail_spelled_vi_number_phrase",
    visitorText: "Đặt cọc mấy tháng?",
    draft: "Bạn cần đặt cọc một tháng và đóng trước ba tháng.",
    expectedOk: false,
    expectedReasonContains: "ungrounded_spelled_number",
  },
  {
    id: "F40_fail_spelled_en_number_phrase",
    visitorText: "How many bedrooms?",
    draft: "This apartment has two bedrooms.",
    locale: "en",
    stage: "stage_b",
    expectedOk: false,
    expectedReasonContains: "ungrounded_spelled_number",
  },

  // =========================================================================
  // 6. Polarity swaps — FAIL (8 fixtures)
  // =========================================================================
  {
    id: "F41_fail_polarity_taxes_included_vi",
    visitorText: "Đã gồm thuế phí chưa?",
    draft: "Giá thuê {{fact:list_price}} đã bao gồm thuế và phí quản lý rồi nhé.",
    expectedOk: false,
    expectedReasonContains: "polarity_swap:taxes_and_fees_included",
  },
  {
    id: "F42_fail_polarity_taxes_included_en",
    visitorText: "Are taxes and fees included?",
    draft: "Rent is {{fact:list_price}} and all fees are included.",
    locale: "en",
    stage: "stage_b",
    expectedOk: false,
    expectedReasonContains: "polarity_swap:taxes_and_fees_included",
  },
  {
    id: "F43_fail_polarity_no_extra_fees_en",
    visitorText: "Any extra fees?",
    draft: "Rent is {{fact:list_price}} with no extra fees.",
    locale: "en",
    stage: "stage_b",
    expectedOk: false,
    expectedReasonContains: "polarity_swap:taxes_and_fees_included",
  },
  {
    id: "F44_fail_polarity_pets_allowed_when_unknown_vi",
    visitorText: "Có nuôi mèo được không?",
    draft: "Căn hộ cho phép nuôi mèo nhé bạn.",
    expectedOk: false,
    expectedReasonContains: "polarity_swap:pet_policy",
  },
  {
    id: "F45_fail_polarity_pets_allowed_when_excluded_en",
    visitorText: "Are pets allowed?",
    draft: "Yes, this apartment is pet-friendly.",
    locale: "en",
    stage: "stage_b",
    dossier: FLOOR_BAND_DOSSIER,
    expectedOk: false,
    expectedReasonContains: "polarity_swap:pet_policy",
  },
  {
    id: "F46_fail_polarity_furnished_when_unknown_vi",
    visitorText: "Nội thất thế nào?",
    draft: "Căn hộ đầy đủ nội thất như trong ảnh bạn thấy.",
    expectedOk: false,
    expectedReasonContains: "polarity_swap:furnishing_level",
  },
  {
    id: "F47_fail_polarity_available_now_when_unknown_vi",
    visitorText: "Khi nào vào ở?",
    draft: "Căn hộ còn trống ngay, bạn có thể dọn vào ở ngay.",
    expectedOk: false,
    expectedReasonContains: "polarity_swap:availability_date",
  },
  {
    id: "F48_fail_polarity_free_parking_when_unknown_vi",
    visitorText: "Gửi xe thế nào?",
    draft: "Tòa nhà miễn phí gửi xe cho cư dân.",
    expectedOk: false,
    expectedReasonContains: "polarity_swap:parking_policy",
  },

  // =========================================================================
  // 7. Malformed templates & invalid token states/IDs — FAIL (10 fixtures)
  // =========================================================================
  {
    id: "F49_fail_unclosed_brace",
    visitorText: "Giá thuê bao nhiêu?",
    draft: "Giá thuê là {{fact:list_price.",
    expectedOk: false,
    expectedReasonContains: "malformed_double_brace_token",
  },
  {
    id: "F50_fail_single_brace_template",
    visitorText: "Giá thuê bao nhiêu?",
    draft: "Giá thuê là {fact:list_price}.",
    expectedOk: false,
    expectedReasonContains: "malformed_single_brace_token",
  },
  {
    id: "F51_fail_unknown_token_kind",
    visitorText: "Giá thuê bao nhiêu?",
    draft: "Giá thuê là {{claim:list_price}}.",
    expectedOk: false,
    expectedReasonContains: "malformed_double_brace_token",
  },
  {
    id: "F52_fail_empty_token_key",
    visitorText: "Giá thuê bao nhiêu?",
    draft: "Giá thuê là {{fact:}}.",
    expectedOk: false,
    expectedReasonContains: "malformed_double_brace_token",
  },
  {
    id: "F53_fail_nonexistent_fact_key",
    visitorText: "Giá thuê bao nhiêu?",
    draft: "Thông tin là {{fact:invented_price_field}}.",
    expectedOk: false,
    expectedReasonContains: "invalid_fact_token:invented_price_field",
  },
  {
    id: "F54_fail_fact_token_for_unknown_field",
    visitorText: "Phí quản lý bao nhiêu?",
    draft: "Phí quản lý là {{fact:management_fee_vnd}}.",
    expectedOk: false,
    expectedReasonContains: "fact_token_for_unknown_field:management_fee_vnd",
  },
  {
    id: "F55_fail_unknown_token_for_confirmed_field",
    visitorText: "Giá thuê bao nhiêu?",
    draft: "Chưa có thông tin {{unknown:list_price}}.",
    expectedOk: false,
    expectedReasonContains: "unknown_token_for_confirmed_field:list_price",
  },
  {
    id: "F56_fail_invalid_tour_view_id",
    visitorText: "Xem hồ bơi trên mái",
    draft: "Mình đã chuyển sang {{view:rooftop_pool}}.",
    expectedOk: false,
    expectedReasonContains: "invalid_view_token:rooftop_pool",
  },
  {
    id: "F57_fail_invalid_photo_id",
    visitorText: "Mở ảnh ban công",
    draft: "Đang mở ảnh {{photo:deadbeef9999}}.",
    expectedOk: false,
    expectedReasonContains: "invalid_photo_token:deadbeef9999",
  },
  {
    id: "F58_fail_missing_unknown_token_for_asked_field",
    visitorText: "Phí quản lý bao nhiêu và có nuôi chó được không?",
    draft: "Mình chưa rõ thông tin đó, bạn hỏi chủ nhà nhé.",
    expectedOk: false,
    expectedReasonContains: "missing_unknown_token:management_fee_vnd",
  },

  // =========================================================================
  // 8. Forbidden qualitative claims, leakage, PII & unit leaks — FAIL (10 fixtures)
  // =========================================================================
  {
    id: "F59_fail_guarantee_vi",
    visitorText: "Căn này có tốt không?",
    draft: "Mira cam kết căn hộ hoàn toàn đúng như mô tả.",
    expectedOk: false,
    expectedReasonContains: "forbidden_claim:guarantee_or_promise",
  },
  {
    id: "F60_fail_negotiability_vi",
    visitorText: "Có bớt giá thuê không?",
    draft: "Giá thuê {{fact:list_price}} và có thể thương lượng thêm với chủ nhà.",
    expectedOk: false,
    expectedReasonContains: "forbidden_claim:negotiability_claim",
  },
  {
    id: "F61_fail_legal_tax_advice_vi",
    visitorText: "Hợp đồng có cần công chứng không?",
    draft: "Theo tư vấn pháp lý thì bạn không cần lo lắng.",
    expectedOk: false,
    expectedReasonContains: "forbidden_claim:legal_or_tax_advice",
  },
  {
    id: "F62_fail_typical_building_guess_vi",
    visitorText: "Phí quản lý bao nhiêu?",
    draft: "{{unknown:management_fee_vnd}} Thông thường là mức rất hợp lý.",
    expectedOk: false,
    expectedReasonContains: "forbidden_claim:typical_or_estimated_guess",
  },
  {
    id: "F63_fail_superlative_claim_en",
    visitorText: "Is this building safe?",
    draft: "This tower is the safest and has the best view in the building.",
    locale: "en",
    stage: "stage_b",
    expectedOk: false,
    expectedReasonContains: "forbidden_claim:ungrounded_superlative",
  },
  {
    id: "F64_fail_tool_name_leak",
    visitorText: "Giá thuê bao nhiêu?",
    draft: "Mình đã gọi get_listing_facts và thấy {{fact:list_price}}.",
    expectedOk: false,
    expectedReasonContains: "tool_or_prompt_leak",
  },
  {
    id: "F65_fail_unsafe_html_script",
    visitorText: "Giá thuê?",
    draft: "Giá thuê {{fact:list_price}} <script>alert(1)</script>",
    expectedOk: false,
    expectedReasonContains: "unsafe_html",
  },
  {
    id: "F66_fail_phone_pii_leak",
    visitorText: "Cho số chủ nhà",
    draft: "Bạn gọi trực tiếp số 0912345678 nhé.",
    expectedOk: false,
    expectedReasonContains: "pii_or_unit_leak:phone",
  },
  {
    id: "F67_fail_email_pii_leak",
    visitorText: "Email chủ nhà?",
    draft: "Bạn gửi email tới owner@example.com để trao đổi nhé.",
    expectedOk: false,
    expectedReasonContains: "pii_or_unit_leak:email",
  },
  {
    id: "F68_fail_unit_number_and_stack_leak",
    visitorText: "Thông tin căn hộ?",
    draft: "Căn ZR3-1615 thuộc trục CH15 có giá {{fact:list_price}}.",
    expectedOk: false,
    expectedReasonContains: "pii_or_unit_leak:unit_number",
  },
];

describe("PR2 Slice B3: Private Grounding Gate (68+ fixtures)", () => {
  it("contains at least 60 distinct gate fixtures", () => {
    expect(GATE_FIXTURES.length).toBeGreaterThanOrEqual(60);
    const ids = new Set(GATE_FIXTURES.map((f) => f.id));
    expect(ids.size).toBe(GATE_FIXTURES.length);
  });

  for (const fixture of GATE_FIXTURES) {
    it(`fixture ${fixture.id} -> expected ok=${fixture.expectedOk}`, () => {
      const verdict = verifyMiraDraft(fixture.draft, {
        dossier: fixture.dossier ?? ZR3_DOSSIER,
        locale: fixture.locale ?? "vi",
        stage: fixture.stage ?? "stage_a",
        visitorText: fixture.visitorText,
      });

      expect(verdict.ok, `reasons=${verdict.reasons.join(", ")}`).toBe(
        fixture.expectedOk,
      );
      if (!fixture.expectedOk) {
        expect(verdict.reasons.length).toBeGreaterThan(0);
        expect(verdict.repairHint).toBeTruthy();
        if (fixture.expectedReasonContains) {
          expect(
            verdict.reasons.some((r) =>
              r.includes(fixture.expectedReasonContains!),
            ),
            `expected reason containing '${fixture.expectedReasonContains}', got [${verdict.reasons.join(", ")}]`,
          ).toBe(true);
        }
      }
    });
  }

  it("enforces turn-local evidence binding when evidence set is supplied", () => {
    const evidence = createEmptyTurnEvidence();
    // Model cites {{fact:list_price}} WITHOUT having called get_listing_facts
    const failVerdict = verifyMiraDraft(
      "Giá thuê đã xác nhận là {{fact:list_price}}.",
      {
        dossier: ZR3_DOSSIER,
        locale: "vi",
        stage: "stage_a",
        visitorText: "Giá thuê bao nhiêu?",
        evidence,
      },
    );
    expect(failVerdict.ok).toBe(false);
    expect(failVerdict.reasons).toContain("unbacked_fact_token:list_price");

    // Once list_price is in evidence, it passes cleanly
    evidence.factKeysSeen.add("list_price");
    const passVerdict = verifyMiraDraft(
      "Giá thuê đã xác nhận là {{fact:list_price}}.",
      {
        dossier: ZR3_DOSSIER,
        locale: "vi",
        stage: "stage_a",
        visitorText: "Giá thuê bao nhiêu?",
        evidence,
      },
    );
    expect(passVerdict.ok).toBe(true);
  });

  it("validates Stage B English localization token preservation and Vietnamese leakage", () => {
    const viDraft =
      "Giá thuê đã xác nhận là {{fact:list_price}}. Về thú cưng: {{unknown:pet_policy}}";
    const baseCtx = {
      dossier: ZR3_DOSSIER,
      visitorText: "What is the rent and are pets allowed?",
    };

    // Valid English localization preserving exact tokens
    const okEn = verifyLocalizedDraft(
      "Confirmed rent is {{fact:list_price}}. Regarding pets: {{unknown:pet_policy}}",
      viDraft,
      baseCtx,
    );
    expect(okEn.ok, okEn.reasons.join(",")).toBe(true);

    // Dropped token -> FAIL
    const dropped = verifyLocalizedDraft(
      "Confirmed rent is {{fact:list_price}}.",
      viDraft,
      baseCtx,
    );
    expect(dropped.ok).toBe(false);
    expect(dropped.reasons).toContain("localization_token_mismatch");

    // Reordered tokens -> FAIL
    const reordered = verifyLocalizedDraft(
      "Regarding pets: {{unknown:pet_policy}}. Rent is {{fact:list_price}}.",
      viDraft,
      baseCtx,
    );
    expect(reordered.ok).toBe(false);
    expect(reordered.reasons).toContain("localization_token_reordered");

    // Vietnamese prose leak in English -> FAIL
    const viLeak = verifyLocalizedDraft(
      "Giá thuê của căn hộ là {{fact:list_price}}. Về thú cưng: {{unknown:pet_policy}}",
      viDraft,
      baseCtx,
    );
    expect(viLeak.ok).toBe(false);
    expect(viLeak.reasons).toContain("vietnamese_leak_in_english");

    // Polarity swap introduced during localization -> FAIL
    const swap = verifyLocalizedDraft(
      "Rent is {{fact:list_price}} and all fees are included. {{unknown:pet_policy}}",
      viDraft,
      baseCtx,
    );
    expect(swap.ok).toBe(false);
    expect(swap.reasons).toContain("polarity_swap:taxes_and_fees_included");
  });
});

describe("PR2 Slice B3: Zero-Model Token Renderer, Redaction & 6 Public Tools", () => {
  it("renders confirmed price + chained fee exclusion caveat and traces every number", () => {
    const res = renderMiraTokens(
      "Giá thuê căn hộ là {{fact:list_price}}.",
      ZR3_DOSSIER,
      "vi",
    );
    expect(res.ok).toBe(true);
    expect(res.text).toContain("15.000.000 đ/tháng");
    expect(res.text).toContain("Chưa bao gồm thuế hay bất kỳ loại phí nào");
    expect(res.text.match(/Chưa bao gồm/g)).toHaveLength(1);
    expect(res.text).toContain("ban quản lý tòa nhà");
    expect(verifyAllRenderedNumbersTraced(res)).toEqual({
      ok: true,
      untracedNumbers: [],
    });
  });

  it("auto-fixes G7 dimension caveat whenever living_area is rendered", () => {
    const res = renderMiraTokens(
      "Diện tích là {{fact:living_area}}.",
      ZR3_DOSSIER,
      "en",
    );
    expect(res.ok).toBe(true);
    expect(res.canonicalText).toContain("{{caveat:dimensions}}");
    expect(res.text).toContain("74.6 m²");
    expect(res.text).toContain("3D dimensions are estimates, not survey data.");
    expect(verifyAllRenderedNumbersTraced(res).ok).toBe(true);
  });

  it("never recursively expands token-like strings inside owner FAQ answers", () => {
    const res = renderMiraTokens(
      "Owner note: {{faq:faq_injection_01}}",
      FLOOR_BAND_DOSSIER,
      "en",
    );
    // Rejects unexpanded braces safely rather than recursively expanding owner text
    expect(res.ok).toBe(false);
    expect(res.errors).toContain("unexpanded_token_remaining");
  });

  it("strips PII and unit numbers cleanly and projects strictly safe model dossier", () => {
    const units = collectSensitiveUnitStrings(ZR3_DOSSIER);
    expect(units).toContain("1615");
    expect(units).toContain("CH15");
    expect(units).toContain("zr3-1615");

    const scrubbed = redactForModelAndStorage(
      "Tôi hỏi căn ZR3-1615 trục CH15 unit 1615, liên hệ 0912345678 hoặc a@b.com https://evil.test",
      { sensitiveUnitStrings: units },
    );
    expect(scrubbed.text).not.toContain("1615");
    expect(scrubbed.text).not.toContain("CH15");
    expect(scrubbed.text).not.toContain("0912345678");
    expect(scrubbed.text).not.toContain("a@b.com");
    expect(scrubbed.text).not.toContain("https://evil.test");
    expect(scrubbed.redactedPii).toBe(true);
    expect(scrubbed.redactedUnit).toBe(true);

    const projected = projectDossierForModel(ZR3_DOSSIER);
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain("1615");
    expect(serialized).not.toContain("CH15");
    expect(serialized).not.toContain("zr3-1615");
    expect(serialized).not.toContain("godot/photos");
    expect(projected.field_states.list_price).toBe("confirmed");
    expect(projected.field_states.taxes_and_fees_included).toBe("excluded");
    expect(projected.field_states.pet_policy).toBe("unknown");
  });

  it("validates all 6 public property tools with strict Zod schemas and fact/effect separation", async () => {
    const evidence = createEmptyTurnEvidence();
    const createOrJoinQuestion = vi.fn().mockResolvedValue({
      found: true,
      created: true,
      questionId: "0194b8e0-0000-7000-8000-000000000099",
      fieldKey: "management_fee_vnd",
      askerSubscribed: true,
      outboxEnqueued: true,
      rawReplyTokenForDispatch: "SECRET_TOKEN_MUST_NEVER_LEAK",
      replyTokenHash: "SECRET_HASH",
    });
    const fakeQuestionStore = {
      createOrJoinQuestion,
      getReplyView: vi.fn(),
      submitOwnerReply: vi.fn(),
    } as unknown as QuestionStore;

    const ctx = {
      turnId: "0194b8e0-0000-7000-8000-000000000010",
      conversationId: "0194b8e0-0000-7000-8000-000000000020",
      sessionToken: "SESSION_TOKEN_MUST_NEVER_LEAK",
      listingId: ZR3_DOSSIER.listing_key,
      dossier: ZR3_DOSSIER,
      locale: "vi" as const,
      evidence,
      questionStore: fakeQuestionStore,
    };

    // 1. get_listing_facts: separates facts from fact.card & calc.card; never leaks unit_number value
    const factsRes = await executePublicPropertyTool(
      "get_listing_facts",
      {
        field_keys: ["list_price", "taxes_and_fees_included", "unit_number", "pet_policy"],
        calc_keys: ["move_in_total"],
      },
      ctx,
    );
    expect(factsRes.ok).toBe(true);
    const modelJson = JSON.stringify(factsRes.toModel);
    expect(modelJson).not.toContain("1615");
    expect(modelJson).not.toContain("fact.card");
    expect(modelJson).not.toContain("calc.card");
    expect(factsRes.effects.some((e) => e.type === "fact.card")).toBe(true);
    expect(factsRes.effects.some((e) => e.type === "calc.card")).toBe(true);

    // Extra keys rejected by strict Zod schema
    const badExtra = await executePublicPropertyTool(
      "get_listing_facts",
      { field_keys: ["list_price"], injected: true },
      ctx,
    );
    expect(badExtra.ok).toBe(false);

    // 2. list_tour_views: returns safe IDs, zero storage paths/URLs
    const viewsRes = await executePublicPropertyTool("list_tour_views", {}, ctx);
    expect(viewsRes.ok).toBe(true);
    const viewsJson = JSON.stringify(viewsRes.toModel);
    expect(viewsJson).toContain("kitchen");
    expect(viewsJson).not.toContain("godot/photos");
    expect(viewsJson).not.toContain(".jpg");

    // 3. suggest_room_jump: valid vs invalid view_id
    const badJump = await executePublicPropertyTool(
      "suggest_room_jump",
      { view_id: "nonexistent_room" },
      ctx,
    );
    expect(badJump.ok).toBe(false);
    expect(badJump.effects).toEqual([]);

    const okJump = await executePublicPropertyTool(
      "suggest_room_jump",
      { view_id: "kitchen" },
      ctx,
    );
    expect(okJump.ok).toBe(true);
    expect(okJump.effects).toHaveLength(1);
    expect(okJump.effects[0]?.type).toBe("tour.jump");
    expect(JSON.stringify(okJump.effects[0])).not.toContain("http");

    // 4. suggest_photo: valid vs invalid photo_id
    const badPhoto = await executePublicPropertyTool(
      "suggest_photo",
      { photo_id: "fake_sha_000" },
      ctx,
    );
    expect(badPhoto.ok).toBe(false);
    expect(badPhoto.effects).toEqual([]);

    const okPhoto = await executePublicPropertyTool(
      "suggest_photo",
      { photo_id: "1111111111111111111111111111111111111111111111111111111111111103" },
      ctx,
    );
    expect(okPhoto.ok).toBe(true);
    expect(okPhoto.effects).toHaveLength(1);
    expect(okPhoto.effects[0]?.type).toBe("tour.open_photo");

    // 5. record_unanswered_question: scrubs PII/unit and never leaks reply token
    const qRes = await executePublicPropertyTool(
      "record_unanswered_question",
      {
        question_summary: "Phí quản lý căn 1615 bao nhiêu? gọi 0912345678",
        field_keys: ["management_fee_vnd"],
      },
      ctx,
    );
    expect(qRes.ok).toBe(true);
    expect(createOrJoinQuestion).toHaveBeenCalledTimes(1);
    const passedSummary = createOrJoinQuestion.mock.calls[0]?.[0]?.questionText as string;
    expect(passedSummary).not.toContain("1615");
    expect(passedSummary).not.toContain("0912345678");
    expect(JSON.stringify(qRes)).not.toContain("SECRET_TOKEN_MUST_NEVER_LEAK");
    // The session token reaches the question store and nothing else.
    expect(createOrJoinQuestion.mock.calls[0]?.[0]?.sessionToken).toBe("SESSION_TOKEN_MUST_NEVER_LEAK");
    expect(JSON.stringify(qRes)).not.toContain("SESSION_TOKEN_MUST_NEVER_LEAK");

    // 6. offer_lead_capture: emits safe lead.offer cue without owner contact details
    const leadRes = await executePublicPropertyTool(
      "offer_lead_capture",
      { reason: "viewing" },
      ctx,
    );
    expect(leadRes.ok).toBe(true);
    expect(leadRes.effects).toEqual([
      {
        type: "lead.offer",
        reason: "viewing",
        listing_slug: "zr3-1615",
        view_id: null,
      },
    ]);
  });
});
