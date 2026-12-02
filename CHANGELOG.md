# Changelog

## 0.0.7
- Published to Visual Studio Marketplace as `jason-whittle.cerner-ccl-language-support` while preserving `jason-whittle.ccl-language-support` on Open VSX.

## 0.0.6
- Added Visual Studio Marketplace publishing via GitHub Actions Trusted Publishing (OIDC) alongside Open VSX.
- Added Marketplace metadata (`keywords`, `galleryBanner`, `homepage`, `bugs`, `qna`, and `CHANGELOG.md`).

## 0.0.5
- Added dot-triggered table column autocomplete (`.`) backed by a 6,002-table Cerner Millennium data dictionary (plus `DUMMYT`), showing `*` and sorted table columns for aliased and direct table references across `SELECT`, `PLAN`/`JOIN`/`WHERE`/`ORDER BY`/`DETAIL`, ANSI and parenthesized joins, inline subqueries, and `UPDATE`/`DELETE`/`INSERT`.

## 0.0.4
- Added **`CCL: Search Functions & Reference`** Command Palette Quick Pick and Webview reference panel with Insert / Copy actions.
- Added hover documentation for `DISTINCT`, `ORDER BY`, and `ORDER` (including trailing `, 0` behavior).
- Added official extension icon (`images/logo.png`).

## 0.0.3
- Added hover documentation and live parameter signature help for 430+ CCL functions, `CALL`/`SET` commands, keywords, data types, and `%` directives.

## 0.0.2
- Expanded CCL TextMate grammar, language configuration, and code snippets.
- Added automated Open VSX publishing workflow.

## 0.0.1
- Initial release with Cerner CCL syntax highlighting and snippets.
