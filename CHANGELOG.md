# Changelog

## 1.3.0 (unreleased; ships with #688)

- **Acceptance criteria (#688).** `create_story` takes an optional
  `acceptance_criteria` (HTML): the plain-language steps a tester follows to
  check the work once it is deployed. `update_story` already forwarded the
  field in `patch`, and `get_story` already returned it.

## 1.2.0 (unreleased; ships with the EP-20 rollout)

- **Assets (EP-20, #679).** Two new tools. `asset_get` reads an asset (by
  `asset_id`, or `attachment_id` to start from a file) with its version tree
  and where each version is used. `asset_add_version` uploads a local file as
  a child of `parent_version_id`, optionally moving a story's or epic's
  attachment list to it (`story_number` / `epic_number`) and recording a
  `note`. Files over 10 MB go through an upload slot when the server offers
  one; smaller files, or servers without a bucket, go as multipart. The
  result says which (`via`). Argument names are the REST fields exactly.
- `scripts/test-asset-tools.js`, run in CI: the asset tools against a stub
  API, and against a real stack when `FOUNDRY_E2E_*` is set.

## 1.1.0 (unreleased; ships with the EP-19 rollout)

- **Craft apps (EP-19, #666).** Five new tools: `craft_tools`, `craft_open`,
  `craft_call`, `craft_save` and `craft_close`, wrapping Draft's craft
  gateway. `craft_call` passes the app's MCP result through unchanged, so a
  screenshot reaches the client as image content. A session notice (restored
  or reset) is shown first, as text.
- `SERVER_INFO` reports the release version (it had stayed at 0.8.0).
- `scripts/test-craft-tools.js`, run in CI: the craft tools against a stub
  API, over the real stdio transport.

Earlier releases predate this file; see the release tags.
