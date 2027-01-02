# Tasks

## Active

- A card number with short last groups (`4111 1111 1111 11 11`) inside text is not
  recognised: accepting them would join dates to other numbers.
- A card number that the page repeats in `placeholder` or `aria-label` becomes part
  of the field key, which is stored.
- The import summary is off when a field is closed while the hashes are recomputed.
- A card number followed by another group of four digits through the same separator
  (`4111 1111 1111 1111 5000`) is taken for a longer number and saved. The other way
  round, a longer number whose last groups look like a card closes the field.
- A text field that the page turned into a password field and back is saved again
  once the user types another character.

## Completed

### 2026-07-10 — Verify released v1.0.2 artifact in a real browser

- Downloaded the release chrome zip (the CWS upload artifact), ran the
  Playwright smoke flow against it in real Chromium: 2/2 green
  (autosave/recover + sensitive-field refusal).

### 2026-07-10 — Apply code-review fixes + browser verification

- Implemented all 2026-07-10 review findings (origin scoping, sender
  authorization, fields-store cleanup, value-based sensitive checks,
  settings validation, field-key stability, count-based trim, bulk import,
  value cap, polish). 192 unit tests + 6/6 e2e in real Chromium green on a
  fresh build. Post-review by Codex + agy incorporated. Released as v1.0.2.

### 2026-07-10 — Full code review (self + Codex + agy)

- Reviewed the entire extension source (Claude + Codex + Antigravity in
  parallel); cross-verified all reviewer findings against the code and
  published docs/CODE_REVIEW_2026-07-10.md.

### 2026-07-10 — Check CWS publication status

- Verified Chrome Web Store status: Typio Chrome Form Recovery NG
  (`jjmhahofhlbacclodnajllhicglffmcn`) is published and live — v1.0.1,
  listing last updated July 8, 2026, 9 users. The Jun 22 removal
  ("Inaccurate Description — Non functional") is resolved.

### 2026-06-24 — Fix CWS removal "Non functional" (autosave broken)

- Root-caused and fixed the content-script startup crash (`customElements`
  is `null` in the isolated world) that disabled all autosave; rewrote the
  recovery dialog as plain DOM in a closed Shadow DOM; hardened the E2E
  smoke test (HTTP fixture, wait for content-script attach). Released as
  v1.0.1.
