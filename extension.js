"use strict";

const crypto = require("crypto");
const docs = require("./data/ccl-docs.json");

const PARAMETERIZED_TYPE_RE = /^(C|VC|GC|GVC|ZC|ZVC|ZGC|ZGVC)([1-9]\d*)$/;

const BUILTIN_TABLE_COLUMNS = {
    DUMMYT: ["SEQ"],
};

const STATEMENT_START_KEYWORDS = new Set(["SELECT", "UPDATE", "DELETE", "INSERT"]);

const FROM_STOP_KEYWORDS = new Set([
    "PLAN",
    "WHERE",
    "ORDER",
    "GROUP",
    "HAVING",
    "HEAD",
    "FOOT",
    "DETAIL",
    "WITH",
    "GO",
    "UNION",
    "SET",
    "INTO",
    "VALUES",
    "ENDSELECT",
    "SELECT",
    "UPDATE",
    "DELETE",
    "INSERT",
    "SUBROUTINE",
    "CREATE",
    "DROP",
    "END",
]);

const JOIN_MODIFIER_KEYWORDS = new Set(["INNER", "LEFT", "RIGHT", "FULL", "CROSS", "OUTER"]);

const ALIAS_FORBIDDEN_KEYWORDS = new Set([
    ...FROM_STOP_KEYWORDS,
    ...JOIN_MODIFIER_KEYWORDS,
    "JOIN",
    "ON",
    "FROM",
    "AND",
    "OR",
    "AS",
    "BY",
    "USING",
]);

let dataDictionaryCache = null;

function getDataDictionary() {
    if (!dataDictionaryCache) {
        dataDictionaryCache = require("./data/ccl-data-dictionary.json");
    }
    return dataDictionaryCache;
}

function getTableColumns(tableName, tableDict) {
    if (Object.prototype.hasOwnProperty.call(tableDict, tableName)) {
        return tableDict[tableName];
    }
    if (Object.prototype.hasOwnProperty.call(BUILTIN_TABLE_COLUMNS, tableName)) {
        return BUILTIN_TABLE_COLUMNS[tableName];
    }
    return null;
}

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

/**
 * Replace CCL comments and string literals with spaces (preserving offsets and newlines)
 * and report whether `cursorOffset` lies inside a comment or string literal.
 */
function maskCommentsAndStrings(text, cursorOffset = -1) {
    const chars = new Array(text.length);
    let inString = null;
    let inBlockComment = false;
    let inLineComment = false;
    let cursorInCommentOrString = false;

    for (let i = 0; i < text.length; i++) {
        if (i === cursorOffset) {
            cursorInCommentOrString = inString !== null || inBlockComment || inLineComment;
        }
        const ch = text[i];
        const next = text[i + 1];

        if (ch === "\n" || ch === "\r") {
            chars[i] = ch;
            if (ch === "\n") {
                inLineComment = false;
                inString = null;
            }
            continue;
        }
        if (inLineComment) {
            chars[i] = " ";
            continue;
        }
        if (inBlockComment) {
            chars[i] = " ";
            if (ch === "*" && next === "/") {
                if (i + 1 === cursorOffset) {
                    cursorInCommentOrString = true;
                }
                chars[i + 1] = " ";
                inBlockComment = false;
                i++;
            }
            continue;
        }
        if (inString) {
            chars[i] = " ";
            if (ch === inString) {
                inString = null;
            }
            continue;
        }
        if (ch === ";" || (ch === "!" && next !== "=")) {
            inLineComment = true;
            chars[i] = " ";
            continue;
        }
        if (ch === "/" && next === "*") {
            inBlockComment = true;
            chars[i] = " ";
            if (i + 1 === cursorOffset) {
                cursorInCommentOrString = true;
            }
            chars[i + 1] = " ";
            i++;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "^" || ch === "~") {
            inString = ch;
            chars[i] = " ";
            continue;
        }
        chars[i] = ch;
    }

    if (cursorOffset === text.length) {
        cursorInCommentOrString = inString !== null || inBlockComment || inLineComment;
    }

    return {
        masked: chars.join(""),
        cursorInCommentOrString,
    };
}

/**
 * Tokenize comment/string-masked CCL source into words and structural punctuation with paren depth.
 */
function tokenizeMaskedCcl(masked) {
    const tokens = [];
    let depth = 0;
    const len = masked.length;

    for (let i = 0; i < len; i++) {
        const ch = masked[i];
        if (ch === "(") {
            tokens.push({ type: "punct", text: "(", upper: "(", start: i, end: i + 1, depth });
            depth++;
        } else if (ch === ")") {
            depth = Math.max(0, depth - 1);
            tokens.push({ type: "punct", text: ")", upper: ")", start: i, end: i + 1, depth });
        } else if (ch === "," || ch === ".") {
            tokens.push({ type: "punct", text: ch, upper: ch, start: i, end: i + 1, depth });
        } else if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_") {
            const start = i;
            while (
                i + 1 < len &&
                ((masked[i + 1] >= "A" && masked[i + 1] <= "Z") ||
                    (masked[i + 1] >= "a" && masked[i + 1] <= "z") ||
                    (masked[i + 1] >= "0" && masked[i + 1] <= "9") ||
                    masked[i + 1] === "_")
            ) {
                i++;
            }
            const text = masked.slice(start, i + 1);
            tokens.push({ type: "word", text, upper: text.toUpperCase(), start, end: i + 1, depth });
        }
    }

    return tokens;
}

function buildParenMatches(tokens) {
    const openToClose = new Map();
    const stack = [];
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].text === "(") {
            stack.push(i);
        } else if (tokens[i].text === ")" && stack.length > 0) {
            openToClose.set(stack.pop(), i);
        }
    }
    return openToClose;
}

function isStandaloneGo(tokens, idx) {
    if (tokens[idx].type !== "word" || tokens[idx].upper !== "GO") {
        return false;
    }
    const next = tokens[idx + 1];
    return !(next && next.type === "word" && next.upper === "TO" && next.depth === tokens[idx].depth);
}

function isProgramBoundary(tokens, idx) {
    const tok = tokens[idx];
    if (tok.type !== "word") {
        return false;
    }
    if (tok.upper === "SUBROUTINE" || tok.upper === "ENDSELECT") {
        return true;
    }
    const next = tokens[idx + 1];
    if (
        (tok.upper === "CREATE" || tok.upper === "DROP") &&
        next &&
        next.type === "word" &&
        next.upper === "PROGRAM" &&
        next.depth === tok.depth
    ) {
        return true;
    }
    if (tok.upper === "END" && next && next.type === "word" && next.upper === "GO" && next.depth === tok.depth) {
        return true;
    }
    return false;
}

/**
 * Find the enclosing query token range (`SELECT`/`UPDATE`/`DELETE`/`INSERT` or inline subquery)
 * containing `cursorOffset`.
 */
function findEnclosingQueryScope(tokens, cursorOffset, openToClose) {
    // 1. Check innermost parenthesized subquery "(SELECT ...)" enclosing cursorOffset
    let bestSubquery = null;
    for (const [openIdx, closeIdx] of openToClose.entries()) {
        const openTok = tokens[openIdx];
        const closeTok = tokens[closeIdx];
        if (openTok.end <= cursorOffset && cursorOffset <= closeTok.start) {
            const firstInner = tokens[openIdx + 1];
            if (firstInner && firstInner.type === "word" && firstInner.upper === "SELECT") {
                if (!bestSubquery || openIdx > bestSubquery.openIdx) {
                    bestSubquery = {
                        openIdx,
                        startIdx: openIdx + 1,
                        endIdx: closeIdx - 1,
                        baseDepth: openTok.depth + 1,
                    };
                }
            }
        }
    }
    if (bestSubquery) {
        return {
            startIdx: bestSubquery.startIdx,
            endIdx: bestSubquery.endIdx,
            baseDepth: bestSubquery.baseDepth,
        };
    }

    // 2. Top-level (depth 0) statement enclosing cursorOffset
    let cursorTokIdx = -1;
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].start <= cursorOffset) {
            cursorTokIdx = i;
        } else {
            break;
        }
    }

    let startIdx = -1;
    for (let i = cursorTokIdx; i >= 0; i--) {
        const tok = tokens[i];
        if (tok.depth !== 0 || tok.type !== "word") {
            continue;
        }
        if (STATEMENT_START_KEYWORDS.has(tok.upper)) {
            startIdx = i;
            break;
        }
        if (isStandaloneGo(tokens, i) || isProgramBoundary(tokens, i)) {
            return null;
        }
    }
    if (startIdx === -1) {
        return null;
    }

    let endIdx = tokens.length - 1;
    for (let i = startIdx + 1; i < tokens.length; i++) {
        const tok = tokens[i];
        if (tok.depth !== 0 || tok.type !== "word") {
            continue;
        }
        if (
            STATEMENT_START_KEYWORDS.has(tok.upper) ||
            tok.upper === "UNION" ||
            isStandaloneGo(tokens, i) ||
            isProgramBoundary(tokens, i)
        ) {
            endIdx = i - 1;
            break;
        }
    }

    return { startIdx, endIdx, baseDepth: 0 };
}

function parseTableAndAlias(tokens, idx, maxIdx, depth) {
    if (idx > maxIdx || tokens[idx].type !== "word" || tokens[idx].depth !== depth) {
        return null;
    }

    let tableName = tokens[idx].upper;
    let nextIdx = idx + 1;

    // Handle optional schema prefix (e.g., v500.order_action oa)
    if (
        nextIdx + 1 <= maxIdx &&
        tokens[nextIdx].text === "." &&
        tokens[nextIdx].depth === depth &&
        tokens[nextIdx + 1].type === "word" &&
        tokens[nextIdx + 1].depth === depth
    ) {
        tableName = tokens[nextIdx + 1].upper;
        nextIdx += 2;
    }

    let alias = null;
    if (
        nextIdx + 1 <= maxIdx &&
        tokens[nextIdx].type === "word" &&
        tokens[nextIdx].upper === "AS" &&
        tokens[nextIdx].depth === depth &&
        tokens[nextIdx + 1].type === "word" &&
        tokens[nextIdx + 1].depth === depth &&
        !ALIAS_FORBIDDEN_KEYWORDS.has(tokens[nextIdx + 1].upper)
    ) {
        alias = tokens[nextIdx + 1].upper;
        nextIdx += 2;
    } else if (
        nextIdx <= maxIdx &&
        tokens[nextIdx].type === "word" &&
        tokens[nextIdx].depth === depth &&
        !ALIAS_FORBIDDEN_KEYWORDS.has(tokens[nextIdx].upper)
    ) {
        alias = tokens[nextIdx].upper;
        nextIdx += 1;
    }

    return { tableName, alias, nextIdx };
}

/**
 * Extract `ALIAS -> TABLE_NAME` mappings from the enclosing query's FROM / JOIN / DML clauses.
 */
function extractAliasesInScope(tokens, scope, openToClose, tableDict) {
    const aliasMap = new Map();
    const { startIdx, endIdx, baseDepth } = scope;

    function register(tableName, alias) {
        if (!tableName || !getTableColumns(tableName, tableDict)) {
            return;
        }
        if (alias) {
            aliasMap.set(alias, tableName);
        }
        if (!aliasMap.has(tableName)) {
            aliasMap.set(tableName, tableName);
        }
    }

    const startTok = tokens[startIdx];
    if (startTok && (startTok.upper === "UPDATE" || startTok.upper === "INSERT")) {
        let idx = startIdx + 1;
        if (idx <= endIdx && tokens[idx].type === "word" && tokens[idx].upper === "INTO" && tokens[idx].depth === baseDepth) {
            idx++;
        }
        const parsed = parseTableAndAlias(tokens, idx, endIdx, baseDepth);
        if (parsed) {
            register(parsed.tableName, parsed.alias);
        }
    }

    function parseFromAt(fromIdx, fromDepth) {
        let j = fromIdx + 1;
        while (j <= endIdx) {
            const cur = tokens[j];
            if (cur.depth === fromDepth && cur.type === "word" && FROM_STOP_KEYWORDS.has(cur.upper)) {
                break;
            }
            if (cur.depth === fromDepth && cur.text === ",") {
                j++;
                continue;
            }
            if (cur.depth === fromDepth && cur.text === "(") {
                const closeIdx = openToClose.get(j);
                const innerMax = closeIdx !== undefined ? Math.min(closeIdx - 1, endIdx) : endIdx;
                const innerDepth = fromDepth + 1;
                let k = j + 1;

                if (k <= innerMax && tokens[k].type === "word" && tokens[k].depth === innerDepth) {
                    if (tokens[k].upper === "DUMMYT") {
                        const next = tokens[k + 1];
                        const alias =
                            next &&
                            next.type === "word" &&
                            next.depth === innerDepth &&
                            !ALIAS_FORBIDDEN_KEYWORDS.has(next.upper)
                                ? next.upper
                                : null;
                        register("DUMMYT", alias);
                    } else {
                        while (
                            k <= innerMax &&
                            tokens[k].type === "word" &&
                            tokens[k].depth === innerDepth &&
                            JOIN_MODIFIER_KEYWORDS.has(tokens[k].upper)
                        ) {
                            k++;
                        }
                        if (k <= innerMax && tokens[k].type === "word" && tokens[k].upper === "JOIN" && tokens[k].depth === innerDepth) {
                            const parsed = parseTableAndAlias(tokens, k + 1, innerMax, innerDepth);
                            if (parsed) {
                                register(parsed.tableName, parsed.alias);
                            }
                        }
                    }
                }

                j = closeIdx !== undefined ? closeIdx + 1 : endIdx + 1;
                continue;
            }

            if (cur.depth === fromDepth && cur.type === "word") {
                if (JOIN_MODIFIER_KEYWORDS.has(cur.upper)) {
                    j++;
                    continue;
                }
                if (cur.upper === "JOIN") {
                    const parsed = parseTableAndAlias(tokens, j + 1, endIdx, fromDepth);
                    if (parsed) {
                        register(parsed.tableName, parsed.alias);
                        j = parsed.nextIdx;
                    } else {
                        j++;
                    }
                    continue;
                }
                if (cur.upper === "ON") {
                    j++;
                    while (j <= endIdx) {
                        const t = tokens[j];
                        if (
                            t.depth === fromDepth &&
                            (t.text === "," ||
                                (t.type === "word" &&
                                    (FROM_STOP_KEYWORDS.has(t.upper) ||
                                        JOIN_MODIFIER_KEYWORDS.has(t.upper) ||
                                        t.upper === "JOIN")))
                        ) {
                            break;
                        }
                        j++;
                    }
                    continue;
                }

                const parsed = parseTableAndAlias(tokens, j, endIdx, fromDepth);
                if (parsed) {
                    register(parsed.tableName, parsed.alias);
                    j = parsed.nextIdx;
                    continue;
                }
            }

            j++;
        }
    }

    let foundFrom = false;
    for (let i = startIdx; i <= endIdx; i++) {
        const tok = tokens[i];
        if (tok.depth === baseDepth && tok.type === "word" && tok.upper === "FROM") {
            parseFromAt(i, baseDepth);
            foundFrom = true;
            break;
        }
    }

    // Fallback when an unclosed '(' on the cursor line shifts the FROM clause to a deeper paren level
    if (!foundFrom) {
        const subqueryRanges = [];
        for (const [openIdx, closeIdx] of openToClose.entries()) {
            if (openIdx >= startIdx && closeIdx <= endIdx) {
                const firstInner = tokens[openIdx + 1];
                if (firstInner && firstInner.type === "word" && firstInner.upper === "SELECT") {
                    subqueryRanges.push([openIdx, closeIdx]);
                }
            }
        }
        for (let i = startIdx; i <= endIdx; i++) {
            const tok = tokens[i];
            if (tok.type === "word" && tok.upper === "FROM") {
                const insideSubquery = subqueryRanges.some(([s, e]) => i > s && i < e);
                if (!insideSubquery) {
                    parseFromAt(i, tok.depth);
                    break;
                }
            }
        }
    }

    return aliasMap;
}

/**
 * Resolve table column completions at `cursorOffset` when typing `<alias>.` or `<table_name>.`.
 * Returns `{ tableName, alias, partial, columns }` or `null`.
 */
function resolveColumnCompletionsAtPosition(docText, cursorOffset, tableDict = getDataDictionary()) {
    if (cursorOffset < 0 || cursorOffset > docText.length) {
        return null;
    }

    const { masked, cursorInCommentOrString } = maskCommentsAndStrings(docText, cursorOffset);
    if (cursorInCommentOrString) {
        return null;
    }

    const lineStart = docText.lastIndexOf("\n", cursorOffset - 1) + 1;
    const linePrefix = docText.slice(lineStart, cursorOffset);
    const dotMatch = linePrefix.match(/([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z0-9_]*)$/);
    if (!dotMatch) {
        return null;
    }

    const aliasRaw = dotMatch[1];
    const partial = dotMatch[2];
    const beforeAlias = linePrefix.slice(0, linePrefix.length - dotMatch[0].length);
    if (/(?:->|\.)\s*$/.test(beforeAlias)) {
        return null;
    }

    const aliasUpper = aliasRaw.toUpperCase();
    const tokens = tokenizeMaskedCcl(masked);
    const openToClose = buildParenMatches(tokens);
    const scope = findEnclosingQueryScope(tokens, cursorOffset, openToClose);
    const aliasMap = scope ? extractAliasesInScope(tokens, scope, openToClose, tableDict) : new Map();

    let tableName = aliasMap.get(aliasUpper) || null;
    if (!tableName && getTableColumns(aliasUpper, tableDict)) {
        tableName = aliasUpper;
    }
    if (!tableName) {
        return null;
    }

    const columns = getTableColumns(tableName, tableDict);
    if (!columns) {
        return null;
    }

    return {
        tableName,
        alias: aliasRaw,
        partial,
        columns,
    };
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

    const columnCompletionProvider = vscode.languages.registerCompletionItemProvider(
        "ccl",
        {
            provideCompletionItems(document, position) {
                const cursorOffset = document.offsetAt(position);
                const resolved = resolveColumnCompletionsAtPosition(document.getText(), cursorOffset);
                if (!resolved) {
                    return undefined;
                }

                const replaceRange = new vscode.Range(
                    position.line,
                    position.character - resolved.partial.length,
                    position.line,
                    position.character
                );

                const items = [];

                const wildcard = new vscode.CompletionItem("*", vscode.CompletionItemKind.Operator);
                wildcard.detail = `${resolved.tableName} (all columns)`;
                wildcard.sortText = "0_*";
                wildcard.filterText = "*";
                wildcard.range = replaceRange;
                items.push(wildcard);

                for (const col of resolved.columns) {
                    const item = new vscode.CompletionItem(col, vscode.CompletionItemKind.Field);
                    item.detail = resolved.tableName;
                    item.sortText = `1_${col}`;
                    item.range = replaceRange;
                    items.push(item);
                }

                return new vscode.CompletionList(items, false);
            },
        },
        "."
    );

    context.subscriptions.push(
        editorTracker,
        searchCommand,
        hoverProvider,
        signatureProvider,
        columnCompletionProvider,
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
    maskCommentsAndStrings,
    resolveColumnCompletionsAtPosition,
    buildQuickPickItems,
    getInsertText,
    renderInlineMarkdown,
    renderMarkdownTableHtml,
    renderDocWebviewHtml,
};
