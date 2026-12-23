# Mirasa UI/UX audit and redesign blueprint

22 December 2026. For owner approval. No app code changed.

**What was checked**

- **Live site:** `/`, `/p/zr3-1615` (VI and EN), `/signin`, `/create` and a 404, at 1440×900 and 390×844, plus the Mira drawer, ask-owner dialog, lightbox and 3D tour.
- **Signed-in screens:** not opened with a real account. `/account`, signed-in `/create`, `/intake/[draftId]` and `/reply/[token]` were rendered from the repository's components with invented data and the live stylesheet. `/account/leads/[id]` was reviewed in code only.
- **Other portals:** OneHousing, Rightmove and Compass were opened directly. Batdongsan, Chợ Tốt, Zillow, Redfin and StreetEasy refused automated access, so points about them come from published material or general product knowledge, and are marked as such.

Screenshots are in `/Volumes/AtumRelease57/mirasa-work/ui-audit-shots/`. File names below refer to that folder. `authed-mock-*` files are the invented-data renders.

**Contents:** [1 Critique](#1-executive-critique) · [2 Navigation and states](#2-navigation-footer-and-signed-in-states) · [3 Landing](#3-landing-page-) · [4 Property page](#4-property-page-pslug) · [5 Account and broker flows](#5-auth-account-and-broker-flows) · [6 Plan](#6-implementation-plan) · [7 Decisions](#7-decisions-for-the-owner) · [Sources](#sources)

---

## 1. Executive critique

Mirasa has an unusually honest product inside an unfinished shell. The facts model, plan verification and refusal to guess are better than what the large portals offer. The page hides that strength by repeating what it knows three times, listing what it does not know 18 times, and covering its best image with a dark overlay.

**Design grade: C. Generic-look grade: C+.** The structure is sound. Typography, density and trust cues hold it back.

### 1.1 Strengths to protect

| Strength | Evidence | Rule for the redesign |
| --- | --- | --- |
| Four fact states: confirmed, excluded, unknown, withheld | `FactsPanel.tsx` | Keep the model. Change only how it is displayed. |
| The fee exclusion sits next to the price | `p-vi-desktop-fold.png` | Never move it into small print. |
| Move-in total is calculated and explained | Price card | Make it a proper breakdown. |
| Plan verification names its source | `PlanBadge` | Keep the source. Translate it. |
| Real photos linked to rooms in the 3D tour | Lightbox "Xem … trong 3D" | Promote this to the page's signature (§4.4). |
| 80 MB tour loads only on request, with its size stated | `TourStage.tsx` | Keep. No autoplay. |
| Calm palette with one green accent and no ads | All pages | Keep the green and the restraint. |
| Page works without JavaScript | `/p/[slug]` is server-rendered | Keep for every new section. |

### 1.2 The sharpest gaps

Ordered by impact.

| # | Finding | Evidence | Fix |
| --- | --- | --- | --- |
| 1 | **The landing page asks owners to list and gives them no button.** The CTA only renders when `MIRASA_SUPPLY_CONTACT_URL` is set, and it is not. There is no link to `/create` or `/signin` anywhere on `/`. | `landing-desktop-full.png`, `app/page.tsx` | Link to `/create` unconditionally (§3) |
| 2 | **The "real walkthrough video" shows a 3D render as its thumbnail.** The section promises real space, then displays computer graphics. This directly undercuts the honesty claim. | `state-desktop-video.png`; `VideoSection` receives `view.tour.poster` | Use a frame from the video |
| 3 | **Vietnamese headings are visibly broken** in Chrome on a Mac: "tế´ căn", "Đê ̉ lại". The font stack falls through to Iowan Old Style, which lacks the composed glyphs. Android has none of the named fonts, so its users see a different face again. | `detail-heading-diacritics-1.png` | Self-host one display face (§1.4) |
| 4 | **The 3D tour opens on a Godot logo** and a stock blue bar. It took 27 seconds to become ready on desktop. The tour controls are then in English on the Vietnamese page. | `state-mobile-tour-entered.png`, `state-desktop-tour-entered.png` | Branded loader with real photos; translate controls |
| 5 | **All 12 confirmed facts repeat information already shown above them.** The facts section is 1,790 px on desktop and about 2,700 px on mobile, roughly 30% of each page. | `p-vi-desktop-full.png` | One home per fact (§4.5) |
| 6 | **18 unknown facts produce 18 dashed cards and 18 "Hỏi chủ nhà" buttons, but a visitor may send only 5 questions a day.** Each button also opens an empty text box, so nothing is one-tap. | `state-desktop-unknown.png`, `ratelimit/index.ts` | Three tiers, prefilled questions (§4.6) |
| 7 | **On mobile the contact form starts 7,070 px down** an 8,812 px page. There is no persistent price or contact button, and the Mira button covers content. | `state-mobile-unknown.png` | Sticky action bar (§4.3) |
| 8 | **No navigation, footer or signed-in state.** The site never says who runs it. `/privacy`, `/terms`, `/favicon.ico` and `/sitemap.xml` all return 404. | `404-privacy-desktop-fold.png` | Shared header and footer (§2) |
| 9 | **A submitted request disappears.** The success screen sends the lister to `/account`, but build requests are listed only on `/create`. The needs-info reply and cancel actions have copy and no interface. | `authed-mock-intake-submitted-desktop-fold.png`; `fetchJobs` has one caller | Show requests on `/account` (§5.2) |
| 10 | **The owner's reply page is off-brand and partly in English:** "Confirmed", "Excluded", "-- Select --" and raw database values. This page is what turns unknown facts into known ones. | `authed-mock-reply-mobile-fold.png` | Rebuild on the shared shell (§5.4) |

### 1.3 Smaller issues found on the way

- Photo and room labels are in English on the Vietnamese page ("Living room", "Xem Living Dining trong 3D"). The contract has Vietnamese labels; the published listing data carries English in their place.
- The plan source reads "Published ZR3 sheet, floors 10–12 and 14–30" in both languages.
- Two photos are served at 3000×4000 (1.8 MB and 2.3 MB) into 170 px thumbnails. They were still blank after half a second of scrolling (`state-desktop-gallery.png`).
- The portrait video is stretched to column width and takes 1,540 px, 24% of the desktop page.
- 44 controls on the mobile listing are under 44 px tall, and 45 text elements are under 12 px.
- The rent label reads "Giá thuê / giá bán" (rent / sale price) on a rental.
- Vietnamese copy promises Mira answers "chuẩn xác 100%" (100% accurate). The English does not. Remove the claim.
- The gallery says photos are unedited ("không chỉnh sửa"), while step 2 says Mirasa removes private data from photos. Use wording that is true in both cases.
- Every page declares `lang="vi"` on the root element, including English pages.
- A desktop on a slow connection is asked whether to load the tour "trên mạng di động" (on mobile data).
- The page never says when the listing was updated, or whether the lister is the owner or a broker.
- `listing.report.*` copy exists. The report link was never built.

### 1.4 Visual direction

The current look (cream page, high-contrast serif, spaced capitals above headings, everything in a rounded card) is the default style of generated sites. The green, the ink and the calm belong to Mirasa. The rest should come from the subject: rooms, plans and real photographs.

**The one bold element is the room.** Everything else stays quiet. Rooms are how people think about a home, and only Mirasa can show each one as a real photo, a position on a checked plan and a place to stand in 3D.

| Token | Now | Proposed | Why |
| --- | --- | --- | --- |
| Page | `#F6F3ED` | `#FFFFFF` | Cream tints interior photos yellow |
| Quiet surface | `#EBE5DA` | `#F0F4F1` | Related to the green accent |
| Line | `#DDD5C8` | `#D5DDD8` | |
| Ink | `#1C1B19` | `#17211D` | 16.5:1 on white |
| Secondary text | `#4B473F` | `#435049` | 8.5:1 |
| Small text | `#6F695F` | `#5C6963` | 5.7:1 on white, 5.2:1 on the quiet surface |
| Accent | `#2C5A4E` | unchanged | 7.8:1. Used for actions and links only |
| Not included | `#9A4F12` | unchanged | 6.0:1 |

- **Display type:** Source Serif 4 semibold, self-hosted, for titles and prices. It renders Vietnamese correctly (`detail-font-candidates.png`), stays close to the current voice, is narrower on phones, and costs about 28 KB for one weight in the Latin and Vietnamese subsets.
- **Interface type:** keep the system font. It supports Vietnamese everywhere and costs nothing on mobile data.
- **Scale:** 12, 14, 16, 20, 26, 34, 48. Body 16. Nothing below 12.
- **Labels:** sentence case. Remove the spaced capitals and the small labels above headings.
- **Shape:** media 12 px, inputs and buttons 10 px, pills only for filters and status. Cards only for the price panel and dialogs. Other sections use space and a single rule.
- **Motion:** one moment, the media area expanding into the 3D stage. Respect reduced motion, as now.

This should be reconciled with the separate logo work before the colours are locked (decision 3).

### 1.5 What mature portals agree on

| Convention | Seen where | Mirasa |
| --- | --- | --- |
| Large media first, with other formats one tap away | Zillow's 2023 redesign put photos and 3D tours in one top section. Its Showcase listings keep tabs for photos, 3D, floor plan and video visible while scrolling [1][2]. OneHousing and Rightmove use one large photo and two small ones. | **Adopt** |
| Price, beds, baths and area directly under the media | OneHousing, Rightmove, Compass | **Adopt** |
| All rental costs grouped, required ones first | StreetEasy splits monthly, move-in and other fees [3] | **Adopt.** Mirasa already has the data |
| An unknown value stays in its normal place with a way to ask | Rightmove prints "Deposit: Ask agent" and "Council Tax: Ask agent" in the lettings table | **Adopt.** This solves the sparse-page problem |
| Visible date | Rightmove "Added on 14/12/2026" | **Adopt** |
| The project is part of a home's identity | OneHousing puts the project logo and name on each card. StreetEasy has building pages (general knowledge) | **Adopt.** Context now, building pages in Wave 2 |
| Zalo and call buttons on every listing | OneHousing: "Nhắn Zalo" and a masked phone number | **Adapt.** Ask for a Zalo number; do not publish the owner's |
| Verification badge based on documents, address and market price | Batdongsan "Tin xác thực" [4] | **Adapt.** Say exactly what Mirasa checked: the floor plan |
| Search box as the hero | All large portals | **Break for now.** Search over one listing exposes an empty shop |
| Sign-in before details | Compass withheld details on the listing opened, citing local rules | **Break.** Every confirmed fact stays public |
| Ads, mortgage offers, partner cookies | Rightmove's cookie dialog names 212 partners | **Break** |

---

## 2. Navigation, footer and signed-in states

### 2.1 Header

One `SiteHeader` replaces the three versions in use today (`page.tsx`, `ListingTopBar`, `AccountShell`). It is 64 px on desktop and 56 px on mobile, on the same 1,200 px grid as the content. It sticks on `/` and `/p`, and is static on forms.

```text
Desktop, signed out
┌──────────────────────────────────────────────────────────────────────────────┐
│ Mirasa    Căn đang cho thuê   Dành cho chủ nhà       VI/EN  Đăng nhập [Đăng căn miễn phí] │
└──────────────────────────────────────────────────────────────────────────────┘
Desktop, signed in
│ Mirasa    Căn đang cho thuê   Dành cho chủ nhà       VI/EN  [Đăng căn]  (M ▾ •3) │
                                                    ┌────────────────────────┐
                                                    │ m•••@gmail.com         │
                                                    │ 1 lượt tour · 8 hỏi Mira│
                                                    │ Bất động sản của tôi  1│
                                                    │ Câu hỏi chờ trả lời   3│
                                                    │ Khách quan tâm        2│
                                                    │ Mời bạn bè             │
                                                    │ Đăng xuất              │
                                                    └────────────────────────┘
Mobile
│ Mirasa                 [Đăng căn] [☰]   │  signed in: the avatar replaces ☰
```

- "Căn đang cho thuê" links to `/#homes` until a catalog exists.
- "Dành cho chủ nhà" links to `/create`.
- On mobile, language and all links move into the menu sheet. Share moves out of the header to the media area.
- The dot counts unanswered questions only. Leads do not add to it.
- Signing out returns to the same public page, or to `/` from a private one.

**How to build it.** Resolve the session on the server with `resolveAuthUserFromHeaders`. Skip the lookup when no session cookie is present, so anonymous visits cost no extra query. Load menu counts from `/api/account/summary` only when the menu opens. The dot therefore needs a small count from the server; until that exists, show it after the first open.

### 2.2 Footer

On every page. Compact on `/signin` and `/intake`.

```text
Mirasa                       Xem nhà               Chủ nhà               Mirasa
Đi thử từng phòng            Căn đang cho thuê     Đăng căn miễn phí     Quyền riêng tư
trước khi đến xem.           Cách Mira trả lời     Cách hoạt động        Điều khoản
                                                   Tài khoản             <contact email>
──────────────────────────────────────────────────────────────────────────────
© 2026 <legal entity> · <registered address>                          VI | EN
Kích thước trong tour 3D là ước lượng, không thay thế đo đạc thực tế.
```

Google requires a homepage that identifies the app, describes what it does and is more than a sign-in page. The privacy policy should be on the same domain, and the link on the homepage must match the one on the consent screen [5]. The current homepage has no policy link, so it is not ready to submit.

### 2.3 What changes by visitor

| Surface | Signed out | Signed-in renter or buyer | Owner viewing their own listing |
| --- | --- | --- | --- |
| Header | Đăng nhập, Đăng căn miễn phí | Avatar menu | Avatar menu with question count |
| `/` | Homes, proof, owner section | Same. No sign-up prompts | Same, plus one line: "3 câu hỏi đang chờ bạn" |
| `/p` top | Listing | Listing | **Owner bar:** status, leads, open questions, "Xem như khách" |
| `/p` price panel | Hẹn xem nhà, Hỏi Mira | Same, with email prefilled | Quản lý tin, Trả lời câu hỏi, Sao chép liên kết. No contact form |
| `/p` unknown facts | "Hỏi chủ nhà" | Same, reply email prefilled | "Bổ sung" (add). Wave 1 opens the open question if there is one |
| `/p` Mira | Quick answers free; typed questions prompt sign-in | Remaining questions shown inside the drawer | Same as a visitor, to preview answers |
| `/p` owner promotion | Banner near the footer | Banner near the footer | Hidden |
| `/create` | Offer and start button | Start or resume, requests, credits | Same |
| `/account` | Redirect to sign-in, then back | Homes and Mira balance. No empty lead lists | Tasks first, then homes, leads, referral |
| `/account/leads/[id]` | Redirect to sign-in | 404 | Full lead |
| `/intake/[id]` | Redirect to sign-in | Own draft only | Own draft only |
| `/signin` | Form | Goes straight to the requested page | Same |
| `/reply/[token]` | Works from the emailed link, no sign-in | Same | Same, plus a link to all questions |

Ownership can use the existing `account_list_owned_listings` function by matching the slug. Compute it on the server and never include it in the public listing data.

---

## 3. Landing page `/`

**Job:** a first-time visitor should understand in five seconds that they can walk through real homes for rent, and that owners can list one. Today the main heading is "Zurich 3 · 1615", which means nothing to a stranger.

### 3.1 Layout now, with 1 to 5 homes

```text
Desktop 1440
┌ SiteHeader ──────────────────────────────────────────────────────────────────┐
│ Đi thử từng phòng trước khi đến xem                                          │
│ Căn hộ thật, dựng 3D theo mặt bằng tòa nhà. Điều gì chưa rõ, Mirasa nói rõ.  │
│                                                                              │
│ ┌──────────────────────────────────────────────────────────────────────────┐ │
│ │               bright 3D still, 1200×520, no dark overlay                 │ │
│ │ [Vào xem 3D]                                                             │ │
│ └──────────────────────────────────────────────────────────────────────────┘ │
│ Phòng khách | Bếp | Phòng ngủ Master | Phòng ngủ 2 | Ban công                │
│ Căn hộ 2PN tại Zurich 3, Vinhomes Ocean Park   15 triệu/tháng · chưa gồm phí │
├──────────────────────────────────────────────────────────────────────────────┤
│ Ảnh thật và tour 3D của cùng một phòng                                       │
│ ┌ real photo ─────────────────┐  ┌ 3D still ─────────────────────┐          │
│ └ Ảnh chụp tại căn hộ ────────┘  └ Dựng 3D theo mặt bằng ────────┘          │
├──────────────────────────────────────────────────────────────────────────────┤
│ Mira không đoán                                                              │
│ Đã gồm thuế, phí chưa?      Chưa. Người thuê làm việc với ban quản lý.       │
│ Phí quản lý bao nhiêu?      Chủ nhà chưa cung cấp. [Hỏi chủ nhà]            │
├──────────────────────────────────────────────────────────────────────────────┤
│ Bạn có căn hộ cho thuê hoặc cần bán?                                         │
│ 1 Gửi ảnh và video   2 Mirasa đối chiếu và dựng 3D   3 Nhận trang riêng      │
│ [Đăng căn miễn phí]   Căn đầu tiên miễn phí. Trong vòng 3 ngày làm việc.     │
└ SiteFooter ──────────────────────────────────────────────────────────────────┘
```

On mobile the order is the same. The image is full width at 4:3, the room links scroll sideways, and the photo pair stacks. The title, image and main button must fit in 844 px.

### 3.2 Section decisions

| Section | Decision | Reason |
| --- | --- | --- |
| Hero | One plain sentence, then the home itself at full brightness | The current 50% opacity and gradient hide the product |
| Room links | Open `/p/zr3-1615?view=<id>`, which already works | An interactive proof without an 80 MB download on the homepage |
| Photo and 3D pair | One room, clearly labelled | The strongest evidence that the 3D is honest |
| Mira | Two real answers from the live listing, one of them "not provided" | Shows the behaviour instead of claiming it. Not a live chat box |
| Owners | Three steps, one button, all copy already approved | Step numbers are justified because this is a sequence |
| Renter and owner paths | Header link, plus the hero for renters and the section for owners | No "I am a…" chooser. It adds a decision before any value |

**Leave out:** customer counts, testimonials, partner logos and press mentions until they are real; a search box; a homes counter while the number is small.

### 3.3 How it grows

| Published homes | `/` behaviour |
| --- | --- |
| 1 | Hero home only |
| 2–5 | Hero home plus one row: photo, price, beds, area, project, "3D" label |
| 6–11 | Three-column grid with project filter chips above it |
| 12 or more, across 2 or more projects | Search moves into the hero. `/thue` and `/ban` open as catalogs |

Card order: photo, price, then "2PN · 74,6 m² · Tầng 16", then project. Show the "chưa gồm phí" note on every card where it applies. Do not reveal an exact floor or unit when the listing hides it.

---

## 4. Property page `/p/[slug]`

### 4.1 Desktop, first screen

```text
1440×900, content 1200
┌ SiteHeader 64 ───────────────────────────────────────────────────────────────┐
│ Hà Nội › Gia Lâm › Vinhomes Ocean Park › Zurich 3              Chia sẻ  Lưu* │
│ Căn hộ 2 phòng ngủ tại Zurich 3                                              │
│ Đang cho thuê · Căn 1615, tầng 16 · ✓ Mặt bằng đã đối chiếu · Cập nhật 21/12 │
│ ┌─────────────────────────────────────┬─────────────────┬──────────────────┐ │
│ │                                     │ 3D still        │ Kitchen          │ │
│ │ Living room, real photo             │ "Dựng 3D"       │                  │ │
│ │                                     ├─────────────────┼──────────────────┤ │
│ │ [Vào xem 3D] [Xem video]            │ Floor plan or   │ Master bedroom   │ │
│ │                                     │ balcony photo   │ [Xem 12 ảnh]     │ │
│ └─────────────────────────────────────┴─────────────────┴──────────────────┘ │
│   height 430                                                                 │
│ 2 phòng ngủ | 2 vệ sinh | 74,6 m² | Tầng 16      ┌ price panel, 360 wide ──┐ │
│ ──────────────────────────────────────────────── │ 15 triệu/tháng          │ │
│ Đi theo phòng                                    │ Chưa gồm thuế và phí    │ │
└──────────────────────────────────────────────────┴─────────────────────────┴─┘
* Lưu (save) arrives in Wave 2 and is not shown before it works.
```

**Media decisions**

- **A real photo leads. 3D is the main action.** Renters expect photographs, and opening on a render invites the wrong comparison. The 3D button sits on the photo and a labelled 3D still sits beside it.
- **The 3D stage opens in place at the full 1,200 px width.** It currently runs in a 704 px column.
- **Every generated image carries the label "Dựng 3D"** and never appears under a heading that says real, original or video.
- **Video opens in the lightbox** at its natural portrait shape. Its thumbnail is a frame from the video.
- **Fewer than five images:** use one plus two, or a single image. Never repeat a photo or show a grey tile.
- **Title:** describe the home, as the share title already does. The unit appears on the second line only when the listing is public at that precision.

### 4.2 Price panel

It sticks on desktop. On mobile it sits in the page after the key facts.

```text
┌──────────────────────────────────────┐
│ 15 triệu/tháng                       │
│ Chưa gồm thuế và phí                 │
│ ──────────────────────────────────── │
│ Cần có khi nhận nhà                  │
│ Đặt cọc, 1 tháng          15.000.000 │
│ Trả trước, 3 tháng        45.000.000 │
│ Tổng                    60.000.000 đ │
│ ──────────────────────────────────── │
│ Phí quản lý               Hỏi chủ nhà│
│ Điện, nước, internet      Hỏi chủ nhà│
│ Thuê tối thiểu            Hỏi chủ nhà│
│ Ngày nhận nhà             Hỏi chủ nhà│
│ [        Hẹn xem nhà         ]       │
│ [          Hỏi Mira          ]       │
│ Gửi tới chủ nhà. Số của bạn không    │
│ hiển thị công khai.                  │
└──────────────────────────────────────┘
```

- Price first, exclusion second, total third. The panel no longer prints both "15 triệu" and "15.000.000 đ/tháng".
- "Hẹn xem nhà" (book a viewing) replaces "Liên hệ về căn hộ này". It names the outcome.
- One main button per area. 3D belongs to the media, so it is not repeated here.
- **For sale:** price, then price per m² only when both price and area are confirmed, then legal status, fees and handover date. No deposit or advance lines.
- **Before launch, confirm the payment wording.** In Vietnam "cọc 1 đóng 3" usually means paying every three months. The data field records only an advance of three months. If rent is paid quarterly, say so.

### 4.3 Mobile, first screen and action bar

```text
390×844
┌──────────────────────────────────────┐
│ Mirasa                [Đăng căn] [☰] │ 56
├──────────────────────────────────────┤
│                                      │
│   real photo, full width, swipe      │ 292
│   [Vào xem 3D]                1/12   │
├──────────────────────────────────────┤
│ Ảnh 12 | 3D | Video | Mặt bằng       │ 48
├──────────────────────────────────────┤
│ Vinhomes Ocean Park › Zurich 3       │
│ Căn hộ 2 phòng ngủ tại Zurich 3      │
│ 15 triệu/tháng                       │
│ Chưa gồm thuế và phí                 │
│ 2 PN · 2 WC · 74,6 m² · Tầng 16      │
│ ✓ Mặt bằng đã đối chiếu              │
│ Cần có khi nhận nhà: 60.000.000 đ    │
├──────────────────────────────────────┤
│ 15 triệu/tháng    (Mira) [Hẹn xem nhà]│ 64 + safe area
└──────────────────────────────────────┘
```

- The bar replaces the floating Mira button on mobile. Mira keeps a 48 px labelled icon button.
- Hide the bar while the 3D tour, a dialog, the keyboard or the contact form is on screen.
- "Hẹn xem nhà" opens the form as a bottom sheet. The form also stays in the page for visitors without JavaScript.
- The "Mặt bằng" (floor plan) tab appears only when a public plan image exists.

### 4.4 Page order

| # | Section | Contents | Replaces |
| --- | --- | --- | --- |
| 1 | Media and title | §4.1 | Heading, badges, dark poster |
| 2 | Key facts | Beds, baths, area, floor or band | Stat grid in the rail |
| 3 | **Đi theo phòng** (room by room) | One row per room: name, its real photos, "Đứng ở đây trong 3D" | Photo grid, ten 3D chips, video section |
| 4 | Chi phí và điều kiện thuê | Full costs, term, pets, parking | Half of the facts list |
| 5 | Căn hộ và nội thất | Furnishing, directions, plan and its source | Rest of the facts list, plan card |
| 6 | Hỏi Mira | Four questions chosen for this listing, one input | Eight chips and a duplicate drawer list |
| 7 | Tòa nhà và khu vực | Project, building, amenities, link to a building-level map | Nothing exists today |
| 8 | Hỏi đáp từ chủ nhà | Published answers, newest first | FAQ, unchanged |
| 9 | Hẹn xem nhà | Short form | Seven-field form |
| 10 | Report link and owner banner | "Báo cáo tin đăng", one supply banner | Footer note |

**Length targets:** 3,400 px on desktop (from 6,377) and 4,800 px on mobile (from 8,812), for the current listing.

**Mira question chips.** Show questions that have confirmed answers first, and at most one that does not. Five of today's eight chips (management fee, minimum term, pets, parking, furnishing) lead to "not provided".

**Contact form.** Name, phone, and a "Số này dùng Zalo" (this number uses Zalo) checkbox. Email appears when there is no phone. Preferred time and message sit behind "Thêm lời nhắn". The consent box, notice and spam check stay.

### 4.5 Where every field goes

Each fact has **one home**. The key facts bar and mobile action bar may repeat price, beds, baths, area and floor. Nothing else repeats.

"Unknown" tiers: **A** stays in place with "Hỏi chủ nhà". **B** goes in one collapsed list. **C** is not shown to visitors and becomes a Mirasa task (§4.6). Withheld values always read "Không hiển thị công khai" with a contact link, unless noted.

| Field (`contracts/listing-fields.seed.json`) | Home on the page | If unknown | Notes |
| --- | --- | --- | --- |
| `property_type` | Status line: "Đang cho thuê" or "Đang bán" | Cannot publish | Controls which fields apply |
| `property_sub_type` | Title: "Căn hộ" | Generic "Nhà" | |
| `list_price` | Price panel, mobile bar, card | "Giá: Hỏi chủ nhà" | Label "Giá thuê" or "Giá bán", never both |
| `deposit_months` | Price panel, move-in block | A | Show amount and months. Rental only |
| `advance_payment_months` | Price panel, move-in block | A | See the wording note in §4.2. Rental only |
| move-in total (calculated) | Price panel, move-in block | Hide if any input is missing | Never a partial total |
| `taxes_and_fees_included` | Line directly under every price | "Chưa rõ đã gồm phí" | Excluded is stated in the warning colour |
| `fee_responsibility_note` | Costs section, first line | Omit | |
| `management_fee_vnd` | Price panel; repeated basis in costs | A | State whether per month or per m² |
| `utilities` | Price panel | A | |
| `min_lease_months` | Price panel | A | Rental only |
| `availability_date` | Price panel | A | Past dates read "Nhận nhà ngay" only if the owner confirms |
| `living_area` | Key facts | "Diện tích: Hỏi chủ nhà" | Note "theo mặt bằng" when the plan is the source |
| `bedrooms_total` | Title, key facts | A | |
| `bathrooms_total_integer` | Key facts | A | |
| `floor_level` | Status line, key facts | Use `floor_band` | Never on listings set to band or hidden |
| `floor_band` | Key facts: "Tầng trung" | Omit when the exact floor is shown | |
| `unit_number` | Status line, exact listings only | Omit | Withheld: omit completely, with no "hidden" label |
| `balcony_direction` | Căn hộ; key facts on sale listings | B on rentals, A on sales | |
| `main_door_direction` | Căn hộ | B on rentals, A on sales | |
| `plan_status` | Trust stamp by the title; source in Căn hộ | Treated as estimated | "Mặt bằng ước tính" is neutral, not a warning |
| plan stack (`CH15`) | Plan detail, exact listings only | Omit | Reveals the unit when combined with a floor |
| `furnishing_level` | Căn hộ, first line | A | |
| `furniture_items` | Căn hộ, by room | C | Draft from photos, owner confirms |
| `appliance_items` | Căn hộ, by room | C | Same |
| `building_name` | Breadcrumb, title, Tòa nhà | Project name | |
| `subdivision_name` | Breadcrumb, Tòa nhà | Omit | |
| `stories_total` | Tòa nhà | C | Building-level research |
| `building_amenities` | Tòa nhà | C | Only sourced amenities, with the source named |
| `parking_policy` | Costs section | A | |
| `parking_total` | Costs section, joined to policy | B | |
| `city`, `district`, `ward` | Breadcrumb, Tòa nhà | C | District-level government ended on 1 July 2025. Change the label "Quận / Huyện" to "Khu vực". A secondary source places Ocean Park 1 in the new xã Gia Lâm [6]; confirm officially before publishing a ward |
| `pet_policy` | Costs section | A | |
| `foreigner_registration_supported` | Costs section | A in English, B in Vietnamese | English readers need this most. Rental only |
| `smoking_policy` | Costs section | B | Rental only |
| `sublease_policy` | Costs section | B | Rental only |
| `legal_status` | Price panel on sales | A | "Sổ hồng", "HĐMB". Sale only |
| `video` | Media tab, lightbox | Hide the tab | Real frame as thumbnail |
| original photos | Media, room sections | Hide the tab | Vietnamese captions required to publish |
| 3D tour | Media, room links | Hide the button; photo leads | |
| floor plan image | Media tab, Căn hộ | Hide the tab | `FloorPlan` is already a media type. Public file must not mark the unit on band or hidden listings |
| `coordinates` | Link to a map search for the building | Omit | Building level only, with the approved note `map_location_note` |
| `modification_timestamp` | Status line: "Cập nhật 21/12/2026" | n/a | |
| `standard_status` | Status line | n/a | Closed listings keep the page, remove the contact action |
| `faq` | Hỏi đáp | Hide the section | |
| lister type (owner or broker) | Contact area | "Chưa rõ" | No such public field exists. Needs a contract change, Wave 2 |

**Provenance.** Drop the source line under every row. State the usual source once: "Thông tin do chủ nhà hoặc môi giới cung cấp, trừ mục có ghi chú." Mark only the exceptions, such as "theo mặt bằng".

### 4.6 Honest without looking empty

The current listing has 18 unknown facts. They are not equal, and they should not look equal.

| Tier | Rule | Current listing |
| --- | --- | --- |
| **A. Affects the decision** | Shown in its natural row, value replaced by "Hỏi chủ nhà". Same type size as known facts, no dashed box | 7: management fee, utilities, minimum term, move-in date, furnishing, pets, parking |
| **B. Useful to some** | One line, "Còn 6 thông tin chưa có", opening a plain list | 6: balcony and door direction, parking spaces, foreigner registration, smoking, subletting |
| **C. Mirasa can find out** | Not listed to visitors. Mira still answers "chưa có thông tin" if asked | 5: furniture, appliances, number of storeys, building amenities, ward |

The summary at the end of the facts reads:

```text
Chủ nhà và mặt bằng đã xác nhận 12 mục. Thuế và phí không bao gồm. 13 mục chưa có.
[Hỏi chủ nhà về các mục còn thiếu]
```

No percentage or completeness score. A score would invite owners to fill gaps with guesses.

**Asking must be quick.**

- *Wave 1:* open the dialog with the question already written ("Phí quản lý mỗi tháng bao nhiêu?"). Tell visitors that without an email they will not be notified of the reply.
- *Wave 2:* one form with checkboxes for several facts, counted as one request. This needs a server endpoint, because the spam token works once and the limit is five questions a day.

**The best fix is to answer them.** Tier C is five facts Mirasa can research, with owner confirmation for furniture and appliances. The seven tier A facts are one message to the owner. Doing both takes the listing from 18 unknowns to 6 before any design change.

### 4.7 Deliberately left out

| Left out | Why |
| --- | --- |
| Adverts, sponsored homes, partner cookies | They compete with the listing and contradict the trust position |
| Other brokers' phone numbers | Enquiries should reach the person who listed the home |
| The owner's phone or Zalo number | Prevents scraping. The visitor's details go to the owner after consent |
| Price estimates or "market value" | No defensible data. On sales, price divided by area is arithmetic and is allowed |
| Mortgage calculator on rentals | Irrelevant. On sales, only once real bank terms exist |
| AI guesses for missing facts | Breaks the core promise |
| AI-written description or neighbourhood praise | Generic and unverifiable |
| Exact unit, floor, stack or marked plan on broker listings | Identifies the home. Also check photos, file names, page address and share image |
| "12 people are viewing", countdowns | False pressure |
| View counts | Make a new listing look unwanted. Show them to the owner only |
| Similar homes | Until there are at least three real matches |
| School, crime or commute scores | No reliable source yet |
| Sign-in wall for facts, photos or 3D | Facts are the product |

---

## 5. Auth, account and broker flows

### 5.1 `/signin`

The simple form with Google and an email code is right. Changes:

- **Say why, based on where the visitor came from.** From a listing: "Đăng nhập để hỏi Mira tự do, 10 lượt miễn phí". From `/create`: "Đăng nhập để tạo tour 3D đầu tiên". Today renters are offered a free 3D tour they have no use for.
- **Explain the email code before it is needed:** "Mirasa gửi mã 6 số, không cần mật khẩu."
- Keep the send button looking active. When the email is missing, show the error next to the field.
- Link the notice to `/privacy` and `/terms`, at 12 px or larger.
- **Consent needs legal review.** One sentence currently covers account verification and 12 months of chat history. Secondary summaries of the 2025 law say consent must be specific to each purpose [7]. Consider asking for chat retention when Mira is first used.
- `MIRASA_PILOT_OWNER_ONLY` defaults to on. Confirm its production value. If it is on, public visitors should see an explanation instead of a generic error.
- Remove the large shadow and centre the card on desktop. Keep the back link.

### 5.2 `/account`

Owners come here to respond to people. The page opens with two credit counters.

```text
Tài khoản của bạn
┌ Cần bạn xử lý ──────────────────────────────────────────────┐
│ 3 câu hỏi chờ trả lời · Zurich 3                [Trả lời]   │
│ Yêu cầu dựng tour cần bổ sung ảnh bếp           [Bổ sung]   │
└─────────────────────────────────────────────────────────────┘
Bất động sản của tôi                              [Đăng căn]
[photo] Căn hộ 2PN, Zurich 3   Đang hiển thị   15 triệu/tháng
        2 khách · 3 câu hỏi    [Xem trang] [Sao chép liên kết]
[ — ]   Căn mới   Đang dựng tour 3D   Gửi 21/12, dự kiến 24/12
Khách quan tâm
Khách mẫu A   Hẹn xem nhà   16:01 hôm nay        [Gọi] [Zalo] ›
───────────────────────────────────────────────────────────────
Lượt tour 3D: 1     Hỏi Mira: 8/10     Mời bạn bè     Đăng xuất
```

- **Show build requests and homes in one list,** using the existing `/api/intake/jobs` and its status copy.
- Hide the tasks section when it is empty. Do not congratulate.
- Reduce credits to one row. Show "Đang giữ" only when it is above zero.
- Hide the lead section until the account has a listing.
- On mobile, move sign-out to the bottom. It is currently the first control on the page.
- "Câu hỏi chờ trả lời" is a label with no link today. In Wave 1, point it to the emailed reply links in plain words. The inbox arrives in Wave 2.

### 5.3 `/account/leads/[id]`

- Put **Gọi** and **Nhắn Zalo** first, as full-width buttons on mobile. Zalo is currently plain text. When the visitor gave no Zalo number, label the button "Thử Zalo với số này".
- Show the requested viewing time and message above the contact details.
- Show what the visitor agreed to and the deletion date.
- *Wave 2:* "Đã liên hệ", "Đã chốt", "Spam". The database already has these statuses.

### 5.4 `/reply/[token]`

This page is reached from email, mostly on a phone. It should take 15 seconds.

```text
Mirasa
Căn hộ 2PN, Zurich 3
2 khách hỏi: Có nuôi mèo được không?
( Được )( Chỉ mèo )( Vật nuôi nhỏ )( Không )( Thỏa thuận )
[ Thêm ghi chú (không bắt buộc)                         ]
( • ) Trả lời và cập nhật trang căn hộ
(   ) Chỉ trả lời người hỏi
[ Gửi câu trả lời ]     Bỏ qua câu hỏi
```

- Use the approved labels for every option. Remove all hard-coded English.
- Make the structured answer primary and the note optional.
- Show localised errors. The page can currently print raw server codes.
- For an expired link, explain and offer sign-in. Today it shows a generic error.
- After sending, show the next open question.
- Keep private reply as the default, as the approved copy states. The two options make the choice explicit.

### 5.5 `/create`

- Replace the abstract illustration with the real result: the live listing in a phone frame, linked to the page. The drawing says "software"; the listing says "your home could look like this".
- Add "Bạn cần chuẩn bị" (what you need): 10–15 photos, one slow video, the unit number, about 10 minutes. Test the time before publishing it.
- Signed in with an open draft, the button reads "Tiếp tục hồ sơ".
- Show requests above the offer once any exist.
- Add answers to the three real objections: who sees my unit number, who owns the photos, what it costs after the first one. The last needs a decision.
- Change step 3 to "Mira chỉ trả lời theo thông tin bạn xác nhận".

### 5.6 `/intake/[draftId]`

The form is thorough and saves as you type. On a phone it is about 6,300 px of six open cards.

- **Mobile: one step per screen** with "Tiếp tục" and a step list. **Desktop: keep the cards,** and collapse completed ones to a summary.
- **Remove the per-card save buttons.** They repeat autosave and suggest work may be lost. Show "Đã lưu 16:02".
- **Choose the project first, then the building.** This fills city and area, and prevents five spellings of one tower. Wave 1 suggests from a short list and allows free text.
- Ask for photos early and use the phone camera directly. Organise uploads by room, which also provides Vietnamese labels.
- Show examples beside the upload: one good doorway pause, one bad mirror shot.
- Format prices while typing ("15.000.000 đ, 15 triệu").
- **Replace "Đã xác nhận / Không bao gồm / Chưa có thông tin" with an answer to the question:** "Đã gồm / Chưa gồm / Chưa rõ". The current options do not answer "Đã gồm thuế và phí?"
- Mark the seven tier A facts "Khách hay hỏi nhất".
- Preview what each privacy choice will show publicly.
- **After submission, show a status page,** not the whole disabled form: progress, expected date, what happens next, cancel, and add information.
- On mobile, Mira becomes a "Cần giúp?" button instead of a permanent tab.

### 5.7 `/privacy` and `/terms`

Static bilingual pages, 65–75 characters wide, with a contents list, version and effective date. Start each with a short plain-language summary.

| `/privacy` section | Facts already decided in this repository |
| --- | --- |
| Who is responsible | Legal name, address and contact. **Missing, needed from the owner** |
| Account | Email, optional Google name, session, anti-abuse device cookie |
| Contacting an owner | Name, phone, email, Zalo, message. Shared only with that lister. 12 months |
| Asking Mira | Questions and answers, 12 months, phone numbers and emails removed when saved |
| Listing a home | Originals private. Deleted 90 days after publishing, 14 days after rejection or cancellation. Abandoned drafts 30 days |
| Referrals | Referral cookie, 90 days |
| Companies that process data | Google sign-in, Cloudflare, Resend, OpenRouter and its model provider. **Confirm against production and state transfers abroad** |
| Your rights | Access, correct, delete, withdraw consent, complain, and how to do each |
| Google data | What sign-in provides and that it is not sold or used for advertising |
| Changes | Version history |

`/terms`: what Mirasa does and does not do, lister's right to publish, accuracy duties, 3D dimensions are estimates, prohibited listings, reporting and removal, credits and referrals, liability, governing law, contact.

**Legal review is required.** The Personal Data Protection Law (91/2025/QH15) and Decree 356/2025 have applied since 1 January 2026 [8]. The E-commerce Law (122/2025/QH15) has applied since 1 July 2026, but the sources found did not settle whether a listing site must register or what its footer must show [9]. Ask counsel both questions before promoting the site publicly.

---

## 6. Implementation plan

### 6.1 Before any redesign: small fixes

Each is a contained change with a direct effect on trust or conversion.

| Fix | Where |
| --- | --- |
| Landing button to `/create` | `app/src/app/page.tsx` |
| Stop using the 3D poster for the video | `p/[slug]/page.tsx`, `VideoSection.tsx`. Without a poster, use a plain dark panel with a play label until a frame is exported |
| Vietnamese photo, room and plan-source labels | Republish listing data through the ops route |
| Fix the Vietnamese heading font | `layout.tsx`, `globals.css` |
| Remove "chuẩn xác 100%" | `contracts/copy.json` and its hash |
| Reply page labels in Vietnamese | `reply-form.tsx`, `reply/[token]/page.tsx` |
| Get the seven tier A answers from the owner | One message |

### 6.2 Wave 1: launch upgrade

One release, built in this order. Each step leaves the site working.

| Step | Files | Outcome |
| --- | --- | --- |
| **1. Foundation** | Edit `globals.css`, `layout.tsx`. Add `components/site/{SiteHeader,AccountMenu,SiteFooter}.tsx`, `app/not-found.tsx`, `app/icon.svg`, `app/sitemap.ts` | Tokens, type, one header and footer, branded 404. Correct language on English pages |
| **2. Legal** | Add `app/privacy/page.tsx`, `app/terms/page.tsx`. Edit `SignInCard.tsx`, `LeadForm.tsx` | Google submission possible once the text is approved |
| **3. Shared shell** | Edit `AccountShell.tsx`; remove `ListingTopBar` and the landing header | Every page has the same navigation |
| **4. Property page** | Add `components/listing/{MediaHero,KeyFacts,PriceRail,RoomBrowser,CostTerms,HomeDetails,BuildingContext,MissingFacts,MobileActionBar,OwnerBar}.tsx`. Edit `p/[slug]/page.tsx`, `view-model.ts`, `TourStage.tsx`, `LeadForm.tsx`, `AskOwnerDialog.tsx`, `MiraDrawer.tsx`, `quick.ts`. Remove `FactsPanel.tsx` and `ListingHero.tsx` once unused | §4 |
| **5. Landing** | Edit `page.tsx`. Add `components/landing/{HomeStage,RoomLinks,PhotoPair,MiraProof,OwnerSection}.tsx` | §3 |
| **6. Account and intake** | Edit `AccountDashboard.tsx`, `OwnerDashboard.tsx`, `account/leads/[id]/page.tsx`, `CreateLanding.tsx`, `IntakeWorkspace.tsx`, `PricingTermsCard.tsx`, `ReviewSubmitCard.tsx`, `reply-form.tsx` | Requests visible, tasks first, status page after submission |
| **7. Tour loader and controls** | `web/` tour shell and HUD, tour export, `TourStage.tsx` | Mirasa loader with progress and real photos. Vietnamese controls. Separate owner of that code |

If the release must be smaller, ship steps 1–5 and the request list from step 6. Step 7 can run in parallel.

**Order of work for the tour loader.** A branded loader fixes the impression, not the 27 seconds. Measure on a mid-range Android phone over 4G, then set a size budget. Until then, show real photos and the key facts while loading, with a visible way out.

**Image work.** Export 480, 960 and 1600 px versions when publishing. The largest thumbnail file should fall from 2.3 MB to under 60 KB.

### 6.3 New copy to approve

All other text already exists in `contracts/copy.json`. New strings go through the copy authority, with matching English and an updated hash.

| Use | Vietnamese | English |
| --- | --- | --- |
| Landing heading | Đi thử từng phòng trước khi đến xem | Walk through every room before you visit |
| Landing support line | Căn hộ thật, dựng 3D theo mặt bằng tòa nhà. Điều gì chưa rõ, Mirasa nói rõ. | Real homes, rebuilt in 3D from the building's floor plan. If something isn't known, we say so. |
| Mira heading | Mira không đoán | Mira doesn't guess |
| Main contact button | Hẹn xem nhà | Book a viewing |
| Move-in block | Cần có khi nhận nhà | Due at move-in |
| Room section | Đi theo phòng | Room by room |
| Room action | Đứng ở đây trong 3D | Stand here in 3D |
| Generated image label | Dựng 3D | 3D render |
| Missing facts | Còn {count} thông tin chưa có | {count} details not provided yet |
| Photo note | Ảnh chụp tại căn hộ, không dựng bằng máy tính | Photographed in the apartment, not computer-generated |
| Zalo checkbox | Số này dùng Zalo | This number uses Zalo |
| Tasks | Cần bạn xử lý | Needs your attention |

The support line is only true for listings with a verified plan. For estimated plans, use "dựng 3D từ ảnh và video thật".

### 6.4 Definition of done for Wave 1

- At 390×844 the listing shows photo, title, price, exclusion, key facts and the action bar without scrolling.
- The contact form is one tap away at any scroll position.
- No fact appears twice outside the key facts and action bar.
- No generated image appears under "ảnh thật", "ảnh gốc" or "video".
- Vietnamese pages contain no English interface text, including the tour and reply page.
- Broker listings pass the existing privacy tests, extended to the title, breadcrumb, room section, plan image, map link and owner bar.
- Signed-out, renter and owner views each have a test. Owner state never appears in public HTML.
- Every control is at least 44 px tall on mobile and no text is under 12 px.
- No sideways scrolling at 390, 768, 1024 and 1440 px. The listing still works without JavaScript.
- Vietnamese headings are checked by eye on Chrome for Mac, Windows and Android, and Safari on iPhone.
- `/`, `/privacy` and `/terms` are reachable signed out and linked from every footer.

### 6.5 What to measure

Tour opened, tour ready, room opened, contact started, contact sent, question sent, owner replied, listing started, listing submitted. The key measures are contact sent per listing visitor and owner replies within 24 hours. No personal data in events. Update `/privacy` before adding any outside analytics.

### 6.6 Wave 2: marketplace scale

| Item | Start when | Note |
| --- | --- | --- |
| Owner question inbox on `/account` | First | Copy exists. Highest value because it fills unknown facts |
| Ask several facts at once | With the inbox | New endpoint |
| Lead statuses | With the inbox | Statuses already in the database |
| Lister type and checks: "Chính chủ", "Môi giới" | Before broker launch | Contract change. Define the evidence first |
| 3D stills for every room | Next tour export | Gives each room its own photo and 3D pair |
| Interactive floor plan as navigation | After stills | The long-term signature. Rooms on the plan open photos and 3D |
| Catalogs `/thue`, `/ban` with filters | 12 homes in 2 projects | Price, beds, area, project, furnishing, 3D. No filter on facts most listings lack |
| Saved homes and "facts updated" alerts | With the catalog | Sign in at the moment of saving |
| Building pages `/toa-nha/[slug]` | 3 homes in one building | Verified plans, fees, rules, amenities, homes available |
| Map view | About 30 homes | Building-level pins only |
| Zalo notifications for owners | After an official channel is approved | |

---

## 7. Decisions for the owner

| # | Decision | Recommendation |
| --- | --- | --- |
| 1 | Approve Wave 1 in full, or the smaller release (steps 1–5 plus request list)? | Full Wave 1, small fixes first |
| 2 | Real photo or 3D as the lead image? | Real photo leads, 3D is the main button |
| 3 | Change the page from cream to white and use Source Serif 4? | Yes, after checking against the chosen logo |
| 4 | Keep showing unit 1615 publicly? | Show floor and building only. An exact address with interior photos and a vacancy date has a security cost and helps few renters. Links already shared cannot be recalled |
| 5 | Legal name, address and public contact email | Needed for the footer, `/privacy`, `/terms` and Google |
| 6 | Price after the first free tour | Needed for the `/create` questions |
| 7 | Is the 3-month advance a one-off or quarterly payment? | Confirm for ZR3 1615, then add to intake |

---

## Sources

Opened on 22 December 2026 unless noted. Items marked † were read as search summaries, not checked against the original page.

1. † [Zillow property page redesign, October 2023](https://zillow.mediaroom.com/2023-10-23-Zillow-unveils-a-new-look-for-property-pages,-their-biggest-redesign-in-5-years)
2. † [Zillow Showcase spring update](https://www.zillow.com/news/zillow-showcase-spring-update-new-agent-features/)
3. † [StreetEasy on transparent pricing](https://streeteasy.com/blog/streeteasy-tool-promotes-transparent-pricing)
4. † [Batdongsan rental category page](https://batdongsan.com.vn/cho-thue-can-ho-chung-cu)
5. † [Google OAuth verification requirements](https://support.google.com/cloud/answer/13464321)
6. † [Thư Viện Nhà Đất on Ocean City's location](https://thuviennhadat.vn/phap-ly-nha-dat/ocean-city-o-dau-vinhomes-ocean-park-1-2-3-o-dau-708029.html). Secondary source
7. † [Tilleke & Gibbins on the personal data law](https://www.tilleke.com/insights/vietnams-new-personal-data-protection-law-a-closer-look/13/) and [KPMG overview](https://assets.kpmg.com/content/dam/kpmg/vn/pdf/2025/07/exploring-vietnam-personal-data-protection-law.pdf). Secondary sources
8. † [PwC Vietnam on Decree 356/2025](https://www.pwc.com/vn/vn/publications/legal-news-brief/20260128-new-rules-personal-data-protection.html)
9. † [E-commerce Law 122/2025/QH15](https://thuvienphapluat.vn/van-ban/Thuong-mai/Luat-Thuong-mai-dien-tu-2025-so-122-2025-QH15-662035.aspx?tab=3)

Seen directly, with captures in `benchmarks/`: [OneHousing](https://onehousing.vn/), [Rightmove](https://www.rightmove.co.uk/) and [Compass](https://www.compass.com/). Rightmove's listing text was read from the page, because its cookie dialog covers the capture.

**Design guidance applied:** Anthropic `frontend-design` skill and the gstack `design-review` checklist.

**How the numbers were taken.** Page and section heights come from the live DOM in Chrome at the stated sizes. The 27-second figure is one desktop run on this machine's connection, from click to the tour's ready signal. It is an indication, not a benchmark. The mobile tour had not finished after about 35 seconds while a second tour was loading beside it.
