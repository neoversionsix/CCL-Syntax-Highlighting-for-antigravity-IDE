"use strict";

const crypto = require("crypto");
const docs = require("./data/ccl-docs.json");

const PARAMETERIZED_TYPE_RE = /^(C|VC|GC|GVC|ZC|ZVC|ZGC|ZGVC)([1-9]\d*)$/;

/**
 * Scan a single line up to `limit` (clamped to line length) and return the
 * lexical state at `limit`. In Cerner CCL, backslash (\) is a literal character
 * inside strings, NOT an escape character.
 */
function getLineContext(lineText, limit, initialBlockComment = false) {
    const end = Math.max(0, Math.min(limit, lineText.length));
    let inString = null;
    let inBlockComment = initialBlockComment;
    let inLineComment = false;

    for (let i = 0; i < end; i++) {
        const ch = lineText[i];
        const next = lineText[i + 1];

        if (inLineComment) {
            break;
        }
        if (inBlockComment) {
            if (ch === "*" && next === "/") {
                inBlockComment = false;
                i++;
            }
            continue;
        }
        if (inString) {
            if (ch === inString) {
                inString = null;
            }
            continue;
        }
        if (ch === ";") {
            inLineComment = true;
            break;
        }
        if (ch === "!" && next !== "=") {
            inLineComment = true;
            break;
        }
        if (ch === "/" && next === "*") {
            inBlockComment = true;
            i++;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "^" || ch === "~") {
            inString = ch;
        }
    }

    return {
        inString: inString !== null,
        inBlockComment,
        inLineComment,
        inCommentOrString: inString !== null || inBlockComment || inLineComment,
    };
}

/**
 * Determine whether `position` lies inside a multi-line block comment opened on an earlier line.
 */
function isPrecededByOpenBlockComment(document, lineNumber) {
    const startLine = Math.max(0, lineNumber - 500);
    let inBlockComment = false;
    for (let ln = startLine; ln < lineNumber; ln++) {
        const ctx = getLineContext(document.lineAt(ln).text, Number.MAX_SAFE_INTEGER, inBlockComment);
        inBlockComment = ctx.inBlockComment;
    }
    return inBlockComment;
}

/**
 * Find the token span around `charIndex` matching `regex`.
 */
function findSpanAt(lineText, charIndex, regex) {
    let fallback = null;
    for (const match of lineText.matchAll(regex)) {
        const start = match.index;
        const end = start + match[0].length;
        if (charIndex >= start && charIndex < end) {
            return { text: match[0], start, end };
        }
        if (charIndex === end) {
            fallback = { text: match[0], start, end };
        }
    }
    return fallback;
}

function isMemberAccessed(prefix) {
    return /(?:->\s*|\.)$/.test(prefix);
}

/**
 * Resolve documentation entry for the CCL token at `charIndex` in `lineText`.
 * Returns `{ key, entry, range: [start, end] }` or `null`.
 */
function resolveDocAtPosition(lineText, charIndex, docMap = docs, initialBlockComment = false) {
    if (charIndex < 0 || charIndex > lineText.length) {
        return null;
    }
    const ctx = getLineContext(lineText, charIndex, initialBlockComment);
    if (ctx.inCommentOrString) {
        return null;
    }

    // 1. Directives (%i, %include, %#ifdef, ...)
    const dirSpan = findSpanAt(lineText, charIndex, /%#?[A-Za-z]+/g);
    if (dirSpan) {
        const key = dirSpan.text.toUpperCase();
        if (Object.prototype.hasOwnProperty.call(docMap, key)) {
            return { key, entry: docMap[key], range: [dirSpan.start, dirSpan.end] };
        }
        return null;
    }

    // 2. Identifier / keyword token
    const wordSpan = findSpanAt(lineText, charIndex, /[A-Za-z_][A-Za-z0-9_]*/g);
    if (!wordSpan) {
        return null;
    }

    const before = lineText.slice(0, wordSpan.start);
    const after = lineText.slice(wordSpan.end);

    // Skip record fields and table columns (e.g., REPLY->TEXT, p.format)
    if (isMemberAccessed(before)) {
        return null;
    }

    const upper = wordSpan.text.toUpperCase();

    // 3. Two-word phrases with previous word (e.g., CALL ECHO, SET TRACE, HEAD REPORT)
    const prevMatch = before.match(/([A-Za-z_][A-Za-z0-9_]*)\s+$/);
    if (prevMatch) {
        const prevStart = wordSpan.start - prevMatch[0].length;
        const beforePrev = lineText.slice(0, prevStart);
        if (!isMemberAccessed(beforePrev)) {
            const phrase = `${prevMatch[1].toUpperCase()} ${upper}`;
            if (Object.prototype.hasOwnProperty.call(docMap, phrase)) {
                return { key: phrase, entry: docMap[phrase], range: [prevStart, wordSpan.end] };
            }
        }
    }

    // 4. Two-word phrases with next word (e.g., hovering CALL in CALL ECHO, HEAD in HEAD REPORT)
    const nextMatch = after.match(/^\s+([A-Za-z_][A-Za-z0-9_]*)/);
    if (nextMatch) {
        const phrase = `${upper} ${nextMatch[1].toUpperCase()}`;
        if (Object.prototype.hasOwnProperty.call(docMap, phrase)) {
            const nextEnd = wordSpan.end + nextMatch[0].length;
            return { key: phrase, entry: docMap[phrase], range: [wordSpan.start, nextEnd] };
        }
    }

    // 5. Exact word match (guard single-letter 'H' data type to assignment/declaration context)
    if (Object.prototype.hasOwnProperty.call(docMap, upper)) {
        if (upper === "H") {
            const isTypePos = /=\s*$/.test(before) && !/^\s*(?:\.|->|\(|\[)/.test(after);
            if (!isTypePos) {
                return null;
            }
        }
        return { key: upper, entry: docMap[upper], range: [wordSpan.start, wordSpan.end] };
    }

    // 6. Parameterized character data types (C10, VC100, GC20, etc.) only after '='
    const paramTypeMatch = upper.match(PARAMETERIZED_TYPE_RE);
    if (paramTypeMatch && /=\s*$/.test(before) && !/^\s*(?:\.|->|\(|\[)/.test(after)) {
        const typeKey = `${paramTypeMatch[1]}<LEN>`;
        if (Object.prototype.hasOwnProperty.call(docMap, typeKey)) {
            return { key: typeKey, entry: docMap[typeKey], range: [wordSpan.start, wordSpan.end] };
        }
    }

    return null;
}

/**
 * Split parameter list string from a CCL syntax signature into clean parameter labels.
 */
function extractSignatureParameters(syntaxLine) {
    const openIdx = syntaxLine.indexOf("(");
    if (openIdx === -1) {
        return [];
    }

    let depth = 0;
    let closeIdx = -1;
    for (let i = openIdx; i < syntaxLine.length; i++) {
        if (syntaxLine[i] === "(") {
            depth++;
        } else if (syntaxLine[i] === ")") {
            depth--;
            if (depth === 0) {
                closeIdx = i;
                break;
            }
        }
    }
    const rawArgs = (closeIdx !== -1 ? syntaxLine.slice(openIdx + 1, closeIdx) : syntaxLine.slice(openIdx + 1)).trim();
    if (!rawArgs) {
        return [];
    }

    // Normalize "[,opt]" -> ", [opt]" so optional arguments split cleanly on commas
    const normalized = rawArgs.replace(/\[\s*,\s*/g, ", [").replace(/\{\s*,\s*/g, ", {");

    const parts = [];
    let current = "";
    let pDepth = 0;
    for (let i = 0; i < normalized.length; i++) {
        const ch = normalized[i];
        if (ch === "(") {
            pDepth++;
            current += ch;
        } else if (ch === ")") {
            if (pDepth > 0) {
                pDepth--;
            }
            current += ch;
        } else if (ch === "," && pDepth === 0) {
            parts.push(current.trim());
            current = "";
        } else {
            current += ch;
        }
    }
    if (current.trim()) {
        parts.push(current.trim());
    }

    return parts
        .map((part) => {
            // Balance stray trailing ']' or '}' left over from nested optional brackets
            let s = part;
            const openSq = (s.match(/\[/g) || []).length;
            const closeSq = (s.match(/\]/g) || []).length;
            if (openSq > closeSq) {
                s = s + "]".repeat(openSq - closeSq);
            } else if (closeSq > openSq) {
                s = s.replace(new RegExp(`\\]{1,${closeSq - openSq}}$`), "");
            }
            const openCurly = (s.match(/\{/g) || []).length;
            const closeCurly = (s.match(/\}/g) || []).length;
            if (openCurly > closeCurly) {
                s = s + "}".repeat(openCurly - closeCurly);
            } else if (closeCurly > openCurly) {
                s = s.replace(new RegExp(`\\}{1,${closeCurly - openCurly}}$`), "");
            }
            return s.trim();
        })
        .filter(Boolean);
}

function normalizeParamName(name) {
    return name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/**
 * Resolve SignatureHelp details for the active call enclosing `charIndex` on `lineText`.
 */
function resolveSignatureAtPosition(lineText, charIndex, docMap = docs, initialBlockComment = false) {
    if (charIndex < 0 || charIndex > lineText.length) {
        return null;
    }
    const ctx = getLineContext(lineText, charIndex, initialBlockComment);
    if (ctx.inCommentOrString) {
        return null;
    }

    const stack = [];
    let inString = null;
    let inBlockComment = initialBlockComment;

    for (let i = 0; i < charIndex; i++) {
        const ch = lineText[i];
        const next = lineText[i + 1];

        if (inBlockComment) {
            if (ch === "*" && next === "/") {
                inBlockComment = false;
                i++;
            }
            continue;
        }
        if (inString) {
            if (ch === inString) {
                inString = null;
            }
            continue;
        }
        if (ch === ";" || (ch === "!" && next !== "=")) {
            return null;
        }
        if (ch === "/" && next === "*") {
            inBlockComment = true;
            i++;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "^" || ch === "~") {
            inString = ch;
            continue;
        }
        if (ch === "(") {
            stack.push({ openIdx: i, commaCount: 0 });
        } else if (ch === ")" && stack.length > 0) {
            stack.pop();
        } else if (ch === "," && stack.length > 0) {
            stack[stack.length - 1].commaCount++;
        }
    }

    while (stack.length > 0) {
        const frame = stack.pop();
        const beforeParen = lineText.slice(0, frame.openIdx);
        const fnMatch = beforeParen.match(/([A-Za-z_][A-Za-z0-9_]*)\s*$/);
        if (!fnMatch) {
            continue;
        }
        const fnStart = frame.openIdx - fnMatch[0].length;
        const beforeFn = lineText.slice(0, fnStart);
        if (isMemberAccessed(beforeFn)) {
            continue;
        }

        const fnUpper = fnMatch[1].toUpperCase();
        let key = null;
        let entry = null;

        if (/\bCALL\s+$/i.test(beforeFn)) {
            const callKey = `CALL ${fnUpper}`;
            if (Object.prototype.hasOwnProperty.call(docMap, callKey)) {
                key = callKey;
                entry = docMap[callKey];
            }
        }
        if (!entry && Object.prototype.hasOwnProperty.call(docMap, fnUpper)) {
            key = fnUpper;
            entry = docMap[fnUpper];
        }
        if (!entry || !entry.syntax || !entry.syntax.includes("(")) {
            continue;
        }

        const firstLine = entry.syntax.split("\n")[0].trim();
        const paramLabels = extractSignatureParameters(firstLine);
        if (paramLabels.length === 0) {
            continue;
        }

        const paramDocByNorm = new Map();
        if (Array.isArray(entry.params)) {
            for (const p of entry.params) {
                paramDocByNorm.set(normalizeParamName(p.name), p.description);
            }
        }

        const parameters = paramLabels.map((label) => {
            const norm = normalizeParamName(label);
            let docText = paramDocByNorm.get(norm);
            if (!docText) {
                for (const [k, v] of paramDocByNorm.entries()) {
                    if (norm.includes(k) || k.includes(norm)) {
                        docText = v;
                        break;
                    }
                }
            }
            return { label, documentation: docText || undefined };
        });

        return {
            key,
            label: firstLine,
            activeParameter: Math.min(frame.commaCount, parameters.length - 1),
            parameters,
            entry,
        };
    }

    return null;
}

function buildHoverMarkdown(vscode, key, entry) {
    const md = new vscode.MarkdownString();
    const category = entry.category ? ` *(CCL ${entry.category})*` : "";
    md.appendMarkdown(`**${key}**${category}\n\n`);

    if (entry.syntax) {
        md.appendCodeblock(entry.syntax, "ccl");
    }
    if (entry.summary) {
        md.appendMarkdown(`${entry.summary}\n\n`);
    }
    if (Array.isArray(entry.params) && entry.params.length > 0) {
        md.appendMarkdown("**Parameters**\n");
        for (const p of entry.params) {
            md.appendMarkdown(`- \`${p.name}\`: ${p.description}\n`);
        }
        md.appendMarkdown("\n");
    }
    if (entry.table) {
        md.appendMarkdown(`${entry.table}\n\n`);
    }
    if (entry.example) {
        md.appendMarkdown("**Example**\n");
        md.appendCodeblock(entry.example, "ccl");
    }
    return md;
}

function escapeHtml(text) {
    return String(text)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function renderInlineMarkdown(text) {
    let html = escapeHtml(text);
    html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
    html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    return html;
}

function splitMarkdownTableRow(line) {
    const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    const cells = [];
    let current = "";
    for (let i = 0; i < trimmed.length; i++) {
        if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
            current += "|";
            i++;
        } else if (trimmed[i] === "|") {
            cells.push(current.trim());
            current = "";
        } else {
            current += trimmed[i];
        }
    }
    cells.push(current.trim());
    return cells;
}

function renderMarkdownTableHtml(tableMd) {
    if (!tableMd || typeof tableMd !== "string") {
        return "";
    }
    const lines = tableMd
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith("|"));
    if (lines.length < 2) {
        return "";
    }

    const headerCells = splitMarkdownTableRow(lines[0]);
    const isSepRow = /^\|[\s:|-]+\|$/.test(lines[1]);
    const bodyLines = isSepRow ? lines.slice(2) : lines.slice(1);

    const thead = `<thead><tr>${headerCells
        .map((c) => `<th>${renderInlineMarkdown(c)}</th>`)
        .join("")}</tr></thead>`;
    const tbody = `<tbody>${bodyLines
        .map((line) => {
            const cells = splitMarkdownTableRow(line);
            return `<tr>${cells.map((c) => `<td>${renderInlineMarkdown(c)}</td>`).join("")}</tr>`;
        })
        .join("")}</tbody>`;
    return `<div class="table-wrap"><table>${thead}${tbody}</table></div>`;
}

function buildQuickPickItems(docMap = docs) {
    return Object.keys(docMap)
        .sort((a, b) => a.localeCompare(b))
        .map((key) => {
            const entry = docMap[key] || {};
            return {
                label: key,
                description: entry.category || "",
                detail: entry.summary || (entry.syntax ? entry.syntax.split("\n")[0] : ""),
                docKey: key,
            };
        });
}

function getInsertText(key, entry) {
    if (entry && entry.syntax) {
        const firstLine = entry.syntax.split(/\r?\n/)[0].trim();
        if (firstLine) {
            return firstLine;
        }
    }
    return key;
}

function createNonce() {
    return crypto.randomBytes(16).toString("hex");
}

function renderDocWebviewHtml(key, entry, nonce = createNonce()) {
    const categoryBadge = entry.category
        ? `<span class="badge">${escapeHtml(entry.category)}</span>`
        : "";

    const syntaxSection = entry.syntax
        ? `<section>
            <h2>Syntax</h2>
            <pre><code>${escapeHtml(entry.syntax)}</code></pre>
        </section>`
        : "";

    const summarySection = entry.summary
        ? `<section>
            <h2>Description</h2>
            <p class="summary">${renderInlineMarkdown(entry.summary)}</p>
        </section>`
        : "";

    const paramsSection =
        Array.isArray(entry.params) && entry.params.length > 0
            ? `<section>
                <h2>Parameters</h2>
                <ul class="params">
                    ${entry.params
                .map(
                    (p) =>
                        `<li><code class="param-name">${escapeHtml(p.name)}</code>: ${renderInlineMarkdown(p.description || "")}</li>`
                )
                .join("\n")}
                </ul>
            </section>`
            : "";

    const tableHtml = entry.table ? renderMarkdownTableHtml(entry.table) : "";
    const tableSection = tableHtml
        ? `<section>
            <h2>Options / Values</h2>
            ${tableHtml}
        </section>`
        : "";

    const exampleSection = entry.example
        ? `<section>
            <div class="section-header">
                <h2>Example</h2>
                <button class="btn btn-secondary btn-sm" data-action="copyExample">Copy Example</button>
            </div>
            <pre><code>${escapeHtml(entry.example)}</code></pre>
        </section>`
        : "";

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>CCL: ${escapeHtml(key)}</title>
    <style>
        :root {
            color-scheme: light dark;
        }
        body {
            font-family: var(--vscode-font-family, system-ui, -apple-system, sans-serif);
            font-size: var(--vscode-font-size, 13px);
            color: var(--vscode-editor-foreground);
            background-color: var(--vscode-editor-background);
            line-height: 1.55;
            padding: 18px 22px 32px;
            max-width: 860px;
            margin: 0 auto;
        }
        header {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            padding-bottom: 14px;
            margin-bottom: 18px;
            border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.3));
        }
        .title-row {
            display: flex;
            align-items: center;
            flex-wrap: wrap;
            gap: 10px;
        }
        h1 {
            margin: 0;
            font-size: 1.45em;
            font-weight: 600;
            font-family: var(--vscode-editor-font-family, monospace);
        }
        .badge {
            font-size: 0.8em;
            padding: 2px 8px;
            border-radius: 999px;
            background: var(--vscode-badge-background, rgba(128, 128, 128, 0.25));
            color: var(--vscode-badge-foreground, inherit);
            font-weight: 500;
        }
        .actions {
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
        }
        .btn {
            cursor: pointer;
            border: 1px solid transparent;
            border-radius: 4px;
            padding: 5px 11px;
            font-size: 0.9em;
            font-family: inherit;
            background: var(--vscode-button-background, #0e639c);
            color: var(--vscode-button-foreground, #ffffff);
        }
        .btn:hover {
            background: var(--vscode-button-hoverBackground, #1177bb);
        }
        .btn-secondary {
            background: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.2));
            color: var(--vscode-button-secondaryForeground, var(--vscode-editor-foreground));
        }
        .btn-secondary:hover {
            background: var(--vscode-button-secondaryHoverBackground, rgba(128, 128, 128, 0.32));
        }
        .btn-sm {
            padding: 3px 8px;
            font-size: 0.82em;
        }
        section {
            margin-bottom: 18px;
        }
        .section-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            margin-bottom: 6px;
        }
        h2 {
            margin: 0 0 8px 0;
            font-size: 1.05em;
            font-weight: 600;
            color: var(--vscode-descriptionForeground, inherit);
            text-transform: uppercase;
            letter-spacing: 0.04em;
        }
        .section-header h2 {
            margin-bottom: 0;
        }
        pre {
            margin: 0;
            padding: 12px 14px;
            border-radius: 5px;
            background: var(--vscode-textCodeBlock-background, rgba(128, 128, 128, 0.14));
            border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
            overflow-x: auto;
            font-family: var(--vscode-editor-font-family, monospace);
            font-size: 0.95em;
            line-height: 1.45;
        }
        code {
            font-family: var(--vscode-editor-font-family, monospace);
            background: var(--vscode-textCodeBlock-background, rgba(128, 128, 128, 0.14));
            padding: 1px 4px;
            border-radius: 3px;
        }
        pre code {
            background: transparent;
            padding: 0;
        }
        p.summary {
            margin: 0;
        }
        ul.params {
            margin: 0;
            padding-left: 20px;
        }
        ul.params li {
            margin-bottom: 6px;
        }
        .param-name {
            font-weight: 600;
        }
        .table-wrap {
            overflow-x: auto;
        }
        table {
            width: 100%;
            border-collapse: collapse;
            font-size: 0.95em;
        }
        th, td {
            text-align: left;
            padding: 6px 10px;
            border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.3));
        }
        th {
            background: var(--vscode-textCodeBlock-background, rgba(128, 128, 128, 0.14));
            font-weight: 600;
        }
    </style>
</head>
<body>
    <header>
        <div class="title-row">
            <h1>${escapeHtml(key)}</h1>
            ${categoryBadge}
        </div>
        <div class="actions">
            <button class="btn" data-action="insert">Insert into Editor</button>
            <button class="btn btn-secondary" data-action="copySyntax">Copy Syntax</button>
            <button class="btn btn-secondary" data-action="search">Search Another...</button>
        </div>
    </header>
    ${syntaxSection}
    ${summarySection}
    ${paramsSection}
    ${tableSection}
    ${exampleSection}
    <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        document.querySelectorAll("[data-action]").forEach((btn) => {
            btn.addEventListener("click", () => {
                vscode.postMessage({ type: btn.getAttribute("data-action") });
            });
        });
    </script>
</body>
</html>`;
}

function activate(context) {
    const vscode = require("vscode");

    let lastActiveEditor = vscode.window.activeTextEditor;
    const editorTracker = vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor) {
            lastActiveEditor = editor;
        }
    });

    let docPanel = null;
    let currentDoc = null;

    function showDocPanel(key, entry) {
        currentDoc = { key, entry };
        if (docPanel) {
            docPanel.title = `CCL: ${key}`;
            docPanel.webview.html = renderDocWebviewHtml(key, entry);
            docPanel.reveal(docPanel.viewColumn || vscode.ViewColumn.Beside, false);
            return;
        }

        docPanel = vscode.window.createWebviewPanel(
            "cclDocReference",
            `CCL: ${key}`,
            vscode.ViewColumn.Beside,
            {
                enableScripts: true,
                retainContextWhenHidden: false,
            }
        );

        if (context && context.extensionUri && vscode.Uri && vscode.Uri.joinPath) {
            docPanel.iconPath = vscode.Uri.joinPath(context.extensionUri, "images", "logo.png");
        }

        docPanel.webview.html = renderDocWebviewHtml(key, entry);

        docPanel.webview.onDidReceiveMessage(async (msg) => {
            if (!currentDoc) {
                return;
            }
            const { key: curKey, entry: curEntry } = currentDoc;

            if (msg.type === "search") {
                vscode.commands.executeCommand("ccl.searchDocs");
                return;
            }
            if (msg.type === "copySyntax") {
                const text = getInsertText(curKey, curEntry);
                await vscode.env.clipboard.writeText(text);
                vscode.window.showInformationMessage(`Copied "${curKey}" syntax to clipboard.`);
                return;
            }
            if (msg.type === "copyExample" && curEntry.example) {
                await vscode.env.clipboard.writeText(curEntry.example);
                vscode.window.showInformationMessage(`Copied "${curKey}" example to clipboard.`);
                return;
            }
            if (msg.type === "insert") {
                const candidate =
                    vscode.window.activeTextEditor ||
                    (lastActiveEditor && !lastActiveEditor.document.isClosed ? lastActiveEditor : null) ||
                    vscode.window.visibleTextEditors[0];

                if (!candidate) {
                    vscode.window.showWarningMessage("No active editor to insert CCL syntax into.");
                    return;
                }
                const targetEditor = await vscode.window.showTextDocument(
                    candidate.document,
                    candidate.viewColumn,
                    false
                );
                const text = getInsertText(curKey, curEntry);
                await targetEditor.edit((editBuilder) => {
                    for (const selection of targetEditor.selections) {
                        editBuilder.replace(selection, text);
                    }
                });
            }
        });

        docPanel.onDidDispose(() => {
            docPanel = null;
            currentDoc = null;
        });
    }

    const searchCommand = vscode.commands.registerCommand("ccl.searchDocs", () => {
        const items = buildQuickPickItems(docs);
        const quickPick = vscode.window.createQuickPick();
        quickPick.title = "CCL: Search Functions & Reference";
        quickPick.placeholder = `Search ${items.length} CCL functions, commands, clauses, data types, and directives...`;
        quickPick.items = items;
        quickPick.matchOnDescription = true;
        quickPick.matchOnDetail = true;

        quickPick.onDidAccept(() => {
            const selected = quickPick.selectedItems[0];
            quickPick.hide();
            if (selected && Object.prototype.hasOwnProperty.call(docs, selected.docKey)) {
                showDocPanel(selected.docKey, docs[selected.docKey]);
            }
        });

        quickPick.onDidHide(() => quickPick.dispose());
        quickPick.show();
    });

    const hoverProvider = vscode.languages.registerHoverProvider("ccl", {
        provideHover(document, position) {
            const lineText = document.lineAt(position.line).text;
            const inBlock = isPrecededByOpenBlockComment(document, position.line);
            const resolved = resolveDocAtPosition(lineText, position.character, docs, inBlock);
            if (!resolved) {
                return null;
            }
            const range = new vscode.Range(
                position.line,
                resolved.range[0],
                position.line,
                resolved.range[1]
            );
            return new vscode.Hover(buildHoverMarkdown(vscode, resolved.key, resolved.entry), range);
        },
    });

    const signatureProvider = vscode.languages.registerSignatureHelpProvider(
        "ccl",
        {
            provideSignatureHelp(document, position) {
                const lineText = document.lineAt(position.line).text;
                const inBlock = isPrecededByOpenBlockComment(document, position.line);
                const sigInfo = resolveSignatureAtPosition(lineText, position.character, docs, inBlock);
                if (!sigInfo) {
                    return null;
                }

                const sig = new vscode.SignatureInformation(sigInfo.label, sigInfo.entry.summary || "");
                sig.parameters = sigInfo.parameters.map(
                    (p) => new vscode.ParameterInformation(p.label, p.documentation || "")
                );

                const help = new vscode.SignatureHelp();
                help.signatures = [sig];
                help.activeSignature = 0;
                help.activeParameter = sigInfo.activeParameter;
                return help;
            },
        },
        "(",
        ","
    );

    context.subscriptions.push(
        editorTracker,
        searchCommand,
        hoverProvider,
        signatureProvider,
        {
            dispose() {
                if (docPanel) {
                    docPanel.dispose();
                }
            },
        }
    );
}

function deactivate() { }

module.exports = {
    activate,
    deactivate,
    getLineContext,
    resolveDocAtPosition,
    resolveSignatureAtPosition,
    extractSignatureParameters,
    buildQuickPickItems,
    getInsertText,
    renderInlineMarkdown,
    renderMarkdownTableHtml,
    renderDocWebviewHtml,
};
