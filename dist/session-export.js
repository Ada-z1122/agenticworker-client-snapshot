import { marked, Parser } from 'marked';
const FORMATTERS = {
    markdown: formatMarkdown,
    html: formatHtml,
};
const EXPORT_FOOTER = 'Powered by msclaude.ai';
const MARKED_CDN_URL = 'https://cdn.jsdelivr.net/npm/marked@17.0.6/marked.min.js';
export function isSessionExportFormat(value) {
    return typeof value === 'string' && value in FORMATTERS;
}
export function formatSessionExport(metadata, messages, format) {
    const normalized = normalizeMetadata(metadata);
    const rendered = FORMATTERS[format](normalized, messages);
    return {
        format,
        filename: `${safeFilenameBase(normalized.title, normalized.sessionId)}.${rendered.extension}`,
        contentType: rendered.contentType,
        content: rendered.content,
    };
}
function normalizeMetadata(metadata) {
    const title = (metadata.title || '').trim() || `Session ${metadata.sessionId.slice(0, 8)}`;
    return {
        sessionId: metadata.sessionId,
        backend: metadata.backend,
        title,
        workDir: metadata.workDir || '',
        lastModified: metadata.lastModified || 0,
        exportedAt: metadata.exportedAt || new Date().toISOString(),
    };
}
function safeFilenameBase(title, sessionId) {
    const slug = title
        .trim()
        .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '-')
        .replace(/\s+/g, ' ')
        .replace(/[. ]+$/g, '')
        .slice(0, 80)
        .trim();
    return /[a-zA-Z0-9]/.test(slug) ? slug : `session-${sessionId.slice(0, 8)}`;
}
function formatMarkdown(metadata, messages) {
    const lines = [
        `# ${metadata.title}`,
        '',
        '| Field | Value |',
        '| --- | --- |',
        `| Session ID | \`${metadata.sessionId}\` |`,
        `| Backend | ${metadata.backend} |`,
        `| Workdir | ${metadata.workDir ? `\`${escapeMarkdownTable(metadata.workDir)}\`` : '-'} |`,
        `| Last modified | ${metadata.lastModified ? formatDate(metadata.lastModified) : '-'} |`,
        `| Exported at | ${formatDate(metadata.exportedAt)} |`,
        '',
    ];
    messages.forEach((message, index) => {
        const heading = markdownHeadingForMessage(message, index);
        lines.push(`## ${heading}`, '');
        if (message.role === 'tool') {
            if (message.toolInput) {
                lines.push('**Input**', '', fencedBlock(prettyJson(message.toolInput), 'json'), '');
            }
            if (message.toolOutput) {
                lines.push('**Output**', '', fencedBlock(message.toolOutput), '');
            }
            if (!message.toolInput && !message.toolOutput) {
                lines.push('_No input or output captured._', '');
            }
            return;
        }
        lines.push(message.content || '_No content_', '');
    });
    lines.push('---', '', `_${EXPORT_FOOTER}_`, '');
    return {
        extension: 'md',
        contentType: 'text/plain;charset=utf-8',
        content: lines.join('\n'),
    };
}
function markdownHeadingForMessage(message, index) {
    const prefix = `${index + 1}. `;
    if (message.role === 'tool')
        return `${prefix}Tool: ${message.toolName || 'Unknown'}`;
    if (message.isThinking)
        return `${prefix}Assistant thinking`;
    if (message.isCommandOutput)
        return `${prefix}Command output`;
    return `${prefix}${message.role === 'user' ? 'User' : 'Assistant'}`;
}
function fencedBlock(content, language = '') {
    const text = stringifyContent(content);
    const maxTicks = Math.max(3, ...Array.from(text.matchAll(/`+/g), m => m[0].length + 1));
    const fence = '`'.repeat(maxTicks);
    return `${fence}${language}\n${text}\n${fence}`;
}
function escapeMarkdownTable(value) {
    return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}
function formatHtml(metadata, messages) {
    const counts = getMessageCounts(messages);
    const sections = messages.map((message, index) => renderHtmlMessage(message, index)).join('\n');
    const toc = renderHtmlToc(messages);
    const content = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline'; img-src data: https:; base-uri 'none'; form-action 'none';">
  <title>${escapeHtml(metadata.title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0f172a;
      --surface: #111827;
      --surface-2: #172033;
      --panel: #111827;
      --text: #e5e7eb;
      --muted: #94a3b8;
      --border: #334155;
      --accent: #60a5fa;
      --accent-soft: rgba(96, 165, 250, .14);
      --user-bg: rgba(59, 130, 246, .16);
      --assistant-bg: #111827;
      --tool-bg: rgba(148, 163, 184, .09);
      --shadow: 0 18px 44px rgba(2, 6, 23, .25);
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f4f7fb;
        --surface: #ffffff;
        --surface-2: #f8fafc;
        --panel: #ffffff;
        --text: #0f172a;
        --muted: #64748b;
        --border: #dbe3ef;
        --accent: #2563eb;
        --accent-soft: rgba(37, 99, 235, .1);
        --user-bg: #eff6ff;
        --assistant-bg: #ffffff;
        --tool-bg: #f8fafc;
        --shadow: 0 16px 38px rgba(15, 23, 42, .08);
      }
    }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body { margin: 0; background: radial-gradient(circle at top left, var(--accent-soft), transparent 32rem), var(--bg); color: var(--text); font: 14px/1.62 ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    a { color: var(--accent); }
    .page-shell { display: grid; grid-template-columns: minmax(220px, 280px) minmax(0, 960px); gap: 24px; max-width: 1280px; margin: 0 auto; padding: 32px 20px 64px; }
    main { min-width: 0; }
    .toc { position: sticky; top: 18px; align-self: start; max-height: calc(100vh - 36px); overflow: auto; padding: 16px; border: 1px solid var(--border); border-radius: 16px; background: color-mix(in srgb, var(--surface) 88%, transparent); box-shadow: var(--shadow); }
    .toc h2 { margin: 0 0 10px; font-size: 12px; letter-spacing: .12em; text-transform: uppercase; color: var(--muted); }
    .toc ol { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
    .toc a { display: grid; grid-template-columns: auto 1fr; gap: 7px; padding: 8px; border-radius: 10px; color: var(--text); text-decoration: none; }
    .toc a:hover { background: var(--accent-soft); }
    .toc .toc-index { color: var(--muted); font-variant-numeric: tabular-nums; }
    .toc .toc-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .toc .toc-summary { grid-column: 2; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: 12px; }
    .export-header { margin-bottom: 22px; padding: 28px; border: 1px solid var(--border); border-radius: 20px; background: linear-gradient(180deg, color-mix(in srgb, var(--surface) 95%, transparent), var(--surface)); box-shadow: var(--shadow); }
    .eyebrow { margin: 0 0 8px; color: var(--muted); font-size: 12px; letter-spacing: .13em; text-transform: uppercase; }
    h1 { margin: 0; font-size: clamp(28px, 4vw, 42px); line-height: 1.12; letter-spacing: -.03em; }
    .subtitle { margin: 12px 0 0; color: var(--muted); }
    .stats { display: flex; flex-wrap: wrap; gap: 8px; margin: 18px 0 0; }
    .stat { padding: 7px 10px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface-2); color: var(--muted); font-size: 12px; }
    .header-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 18px 0 0; }
    button.export-action { border: 1px solid var(--border); border-radius: 10px; padding: 7px 10px; background: var(--panel); color: var(--text); font: inherit; cursor: pointer; }
    button.export-action:hover { border-color: var(--accent); color: var(--accent); }
    .meta-details { margin-top: 16px; color: var(--muted); }
    .meta-details summary { cursor: pointer; color: var(--muted); font-weight: 600; }
    .meta { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 14px; margin-top: 10px; font-size: 12px; }
    .meta code { color: var(--text); overflow-wrap: anywhere; }
    .message { border: 1px solid var(--border); border-radius: 16px; padding: 18px; margin: 16px 0; background: var(--panel); box-shadow: 0 6px 22px rgba(15, 23, 42, 0.07); scroll-margin-top: 18px; }
    .message-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
    .message h2 { margin: 0; font-size: 12px; letter-spacing: .09em; text-transform: uppercase; color: var(--accent); }
    .message-time { color: var(--muted); font-size: 12px; white-space: nowrap; }
    .message-user { margin-left: auto; max-width: 86%; background: var(--user-bg); }
    .message-assistant { background: var(--assistant-bg); }
    .message-tool { background: var(--tool-bg); box-shadow: none; }
    .message-tool h2 { color: var(--muted); }
    .plain-content, pre { white-space: pre-wrap; word-break: break-word; }
    .content { word-break: break-word; }
    .markdown-body > :first-child { margin-top: 0; }
    .markdown-body > :last-child { margin-bottom: 0; }
    .markdown-body p, .markdown-body ul, .markdown-body ol, .markdown-body blockquote, .markdown-body pre, .markdown-body table { margin: 0 0 12px; }
    .markdown-body h1, .markdown-body h2, .markdown-body h3 { margin: 20px 0 10px; line-height: 1.25; letter-spacing: -.02em; text-transform: none; color: var(--text); }
    .markdown-body h1 { font-size: 1.65rem; }
    .markdown-body h2 { font-size: 1.35rem; }
    .markdown-body h3 { font-size: 1.12rem; }
    .markdown-body ul, .markdown-body ol { padding-left: 24px; }
    .markdown-body blockquote { border-left: 3px solid var(--border); padding-left: 12px; color: var(--muted); }
    .markdown-body code { padding: 1px 4px; border-radius: 4px; background: rgba(148, 163, 184, 0.16); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .markdown-body pre code { padding: 0; background: transparent; }
    .markdown-body table { border-collapse: collapse; width: 100%; overflow: auto; display: block; }
    .markdown-body th, .markdown-body td { border: 1px solid var(--border); padding: 6px 8px; }
    .markdown-body a { color: var(--accent); }
    pre { margin: 10px 0 0; padding: 12px; border-radius: 8px; background: rgba(148, 163, 184, 0.14); overflow-x: auto; }
    .code-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 12px; padding: 6px 8px; border: 1px solid var(--border); border-bottom: 0; border-radius: 8px 8px 0 0; color: var(--muted); background: rgba(148, 163, 184, 0.08); font-size: 12px; }
    .code-toolbar + pre { margin-top: 0; border-top-left-radius: 0; border-top-right-radius: 0; }
    .code-copy { border: 0; background: transparent; color: var(--muted); cursor: pointer; font: inherit; }
    .code-copy:hover { color: var(--accent); }
    details { margin-top: 8px; }
    summary { cursor: pointer; color: var(--accent); font-weight: 600; }
    .tool-summary { margin: 0; color: var(--muted); }
    .tool-details { border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; background: color-mix(in srgb, var(--surface-2) 70%, transparent); }
    .tool-details summary { color: var(--muted); }
    .empty { color: var(--muted); font-style: italic; }
    footer { margin-top: 28px; padding-top: 14px; border-top: 1px solid var(--border); color: var(--muted); font-size: 12px; text-align: center; opacity: .7; }
    @media (max-width: 920px) {
      .page-shell { display: block; padding: 16px 12px 48px; }
      .toc { position: static; max-height: 260px; margin-bottom: 16px; }
      .message-user { max-width: none; margin-left: 0; }
    }
    @media print {
      :root { color-scheme: light; --bg: #fff; --surface: #fff; --surface-2: #fff; --panel: #fff; --text: #111827; --muted: #4b5563; --border: #d1d5db; --accent: #1d4ed8; --shadow: none; }
      body { background: #fff; }
      .page-shell { display: block; max-width: none; padding: 0; }
      .toc { position: static; max-height: none; box-shadow: none; break-after: page; }
      .export-header, .message { box-shadow: none; break-inside: avoid; }
      .header-actions, .code-copy { display: none !important; }
      details.tool-details:not([open]) > :not(summary) { display: none !important; }
      a { color: #1d4ed8; text-decoration: none; }
    }
  </style>
</head>
<body>
  <div class="page-shell">
    ${toc}
    <main>
    <header class="export-header">
      <p class="eyebrow">AgentLink session export</p>
      <h1>${escapeHtml(metadata.title)}</h1>
      <p class="subtitle">Shared conversation transcript exported ${escapeHtml(formatDate(metadata.exportedAt))}.</p>
      <div class="stats">
        <span class="stat">${counts.total} messages</span>
        <span class="stat">${counts.user} user</span>
        <span class="stat">${counts.assistant} assistant</span>
        <span class="stat">${counts.tool} tools collapsed</span>
        <span class="stat">${escapeHtml(metadata.backend)}</span>
      </div>
      <div class="header-actions">
        <button type="button" class="export-action" data-action="expand-tools">Expand all tools</button>
        <button type="button" class="export-action" data-action="collapse-tools">Collapse all tools</button>
        <button type="button" class="export-action" data-action="print">Print / Save PDF</button>
      </div>
      <details class="meta-details">
        <summary>Technical metadata</summary>
        <div class="meta">
          <span>Session ID</span><code>${escapeHtml(metadata.sessionId)}</code>
          <span>Backend</span><span>${escapeHtml(metadata.backend)}</span>
          <span>Workdir</span><code>${metadata.workDir ? escapeHtml(metadata.workDir) : '-'}</code>
          <span>Last modified</span><span>${metadata.lastModified ? escapeHtml(formatDate(metadata.lastModified)) : '-'}</span>
          <span>Exported at</span><span>${escapeHtml(formatDate(metadata.exportedAt))}</span>
        </div>
      </details>
    </header>
    ${sections}
    <footer>${escapeHtml(EXPORT_FOOTER)}</footer>
  </main>
  </div>
  <script src="${MARKED_CDN_URL}"></script>
  <script>
    (() => {
      const markedLib = window.marked;

      const escapeHtml = (value) => String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
      const isSafeHref = (href) => {
        const trimmed = String(href || '').trim();
        if (!trimmed) return false;
        if (trimmed.startsWith('#')) return true;
        try {
          const url = new URL(trimmed, 'https://msclaude.ai');
          return url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:';
        } catch {
          return false;
        }
      };

      if (markedLib) {
        const renderer = new markedLib.Renderer();
        renderer.html = ({ text }) => escapeHtml(text);
        renderer.link = ({ href, title, tokens }) => {
          const text = markedLib.Parser.parseInline(tokens, { renderer });
          if (!isSafeHref(href)) return text;
          const titleAttr = title ? \` title="\${escapeHtml(title)}"\` : '';
          return \`<a href="\${escapeHtml(href)}"\${titleAttr} target="_blank" rel="noopener noreferrer">\${text}</a>\`;
        };
        renderer.image = ({ text }) => escapeHtml(text);

        document.querySelectorAll('script.markdown-source').forEach((sourceEl) => {
          const target = sourceEl.nextElementSibling;
          if (!target || !target.classList.contains('markdown-body')) return;
          try {
            const markdown = JSON.parse(sourceEl.textContent || '""');
            target.innerHTML = markedLib.parse(markdown, { async: false, breaks: true, gfm: true, renderer });
          } catch {
            target.classList.add('markdown-render-failed');
          }
        });
      }

      const setToolOpen = (open) => {
        document.querySelectorAll('details.tool-details').forEach((detail) => { detail.open = open; });
      };
      document.querySelector('[data-action="expand-tools"]')?.addEventListener('click', () => setToolOpen(true));
      document.querySelector('[data-action="collapse-tools"]')?.addEventListener('click', () => setToolOpen(false));
      document.querySelector('[data-action="print"]')?.addEventListener('click', () => window.print());

      document.querySelectorAll('.markdown-body pre').forEach((pre) => {
        if (pre.previousElementSibling?.classList.contains('code-toolbar')) return;
        const code = pre.querySelector('code');
        const language = Array.from(code?.classList || [])
          .find((name) => name.startsWith('language-'))
          ?.replace('language-', '') || 'code';
        const toolbar = document.createElement('div');
        toolbar.className = 'code-toolbar';
        toolbar.innerHTML = \`<span>\${escapeHtml(language)}</span><button type="button" class="code-copy">Copy</button>\`;
        toolbar.querySelector('button')?.addEventListener('click', async (event) => {
          const button = event.currentTarget;
          try {
            await navigator.clipboard.writeText(code?.textContent || pre.textContent || '');
            button.textContent = 'Copied';
            setTimeout(() => { button.textContent = 'Copy'; }, 1600);
          } catch {
            button.textContent = 'Copy failed';
            setTimeout(() => { button.textContent = 'Copy'; }, 1600);
          }
        });
        pre.parentNode?.insertBefore(toolbar, pre);
      });
    })();
  </script>
</body>
</html>
`;
    return {
        extension: 'html',
        contentType: 'text/html;charset=utf-8',
        content,
    };
}
function getMessageCounts(messages) {
    let user = 0;
    let tool = 0;
    let assistant = 0;
    for (const message of messages) {
        if (message.role === 'user' && !message.isCommandOutput)
            user++;
        else if (message.role === 'tool')
            tool++;
        else
            assistant++;
    }
    return { total: messages.length, user, assistant, tool };
}
function renderHtmlToc(messages) {
    const visibleMessages = messages
        .map((message, index) => ({ message, index }))
        .filter(({ message }) => message.role !== 'tool');
    if (visibleMessages.length === 0)
        return '<nav class="toc" aria-label="Conversation outline"><h2>Contents</h2><p class="empty">No non-tool messages</p></nav>';
    const items = visibleMessages.map(({ message, index }) => {
        const label = messageLabel(message);
        const summary = summarizeMessage(message);
        return `<li><a class="toc-link" href="#${messageId(index)}"><span class="toc-index">${index + 1}</span><span class="toc-title">${escapeHtml(label)}</span><span class="toc-summary">${escapeHtml(summary)}</span></a></li>`;
    }).join('\n');
    return `<nav class="toc" aria-label="Conversation outline"><h2>Contents</h2><ol>${items}</ol></nav>`;
}
function messageId(index) {
    return `message-${index + 1}`;
}
function messageLabel(message) {
    if (message.role === 'tool')
        return `Tool: ${message.toolName || 'Unknown'}`;
    if (message.isThinking)
        return 'Assistant thinking';
    if (message.isCommandOutput)
        return 'Command output';
    if (message.role === 'user')
        return 'User';
    if (message.role === 'skill-context')
        return `Skill context${message.skillName ? `: ${message.skillName}` : ''}`;
    return 'Assistant';
}
function messageRoleClass(message) {
    if (message.role === 'user' && !message.isCommandOutput)
        return 'message-user';
    if (message.role === 'tool')
        return 'message-tool';
    return 'message-assistant';
}
function summarizeMessage(message) {
    if (message.role === 'tool')
        return getToolSummaryForExport(message);
    const text = stringifyContent(message.content).replace(/\s+/g, ' ').trim();
    if (!text)
        return 'No content';
    return text.length > 88 ? `${text.slice(0, 85)}...` : text;
}
function getToolSummaryForExport(message) {
    const name = message.toolName || 'Tool';
    const input = parseMaybeJson(message.toolInput);
    if (input && typeof input === 'object' && !Array.isArray(input)) {
        const obj = input;
        const file = firstString(obj, ['file_path', 'filePath', 'path']);
        if (file)
            return `${name} ${file}`;
        const command = firstString(obj, ['command', 'cmd']);
        if (command)
            return `${name}: ${command.length > 88 ? `${command.slice(0, 85)}...` : command}`;
        const pattern = firstString(obj, ['pattern', 'query', 'searchText']);
        if (pattern)
            return `${name}: ${pattern}`;
    }
    return message.toolOutput ? `${name} completed` : name;
}
function firstString(obj, keys) {
    for (const key of keys) {
        const value = obj[key];
        if (typeof value === 'string' && value.trim())
            return value.trim();
    }
    return '';
}
function parseMaybeJson(value) {
    const text = stringifyContent(value);
    if (!text)
        return null;
    try {
        return JSON.parse(text);
    }
    catch {
        return null;
    }
}
function renderHtmlMessage(message, index) {
    const title = messageLabel(message);
    const id = messageId(index);
    const roleClass = messageRoleClass(message);
    const timestamp = message.timestamp ? `<span class="message-time">${escapeHtml(formatDate(message.timestamp))}</span>` : '';
    if (message.role === 'tool') {
        const summary = summarizeMessage(message);
        const input = message.toolInput
            ? `<details class="tool-details"><summary>Input</summary><pre>${escapeHtml(prettyJson(message.toolInput))}</pre></details>`
            : '';
        const output = message.toolOutput
            ? `<details class="tool-details"><summary>Output</summary><pre>${escapeHtml(message.toolOutput)}</pre></details>`
            : '';
        const empty = !input && !output ? '<p class="empty">No input or output captured.</p>' : '';
        return `<section id="${id}" class="message ${roleClass}"><div class="message-header"><h2>${escapeHtml(title)}</h2>${timestamp}</div><p class="tool-summary">${escapeHtml(summary)}</p>${input}${output}${empty}</section>`;
    }
    const content = message.content && shouldRenderMarkdown(message)
        ? `<script type="application/json" class="markdown-source">${jsonScriptContent(message.content)}</script><div class="content markdown-body">${renderSafeMarkdown(message.content)}</div>`
        : message.content
            ? `<div class="content plain-content">${escapeHtml(message.content)}</div>`
            : '<p class="empty">No content</p>';
    return `<section id="${id}" class="message ${roleClass}"><div class="message-header"><h2>${escapeHtml(title)}</h2>${timestamp}</div>${content}</section>`;
}
function shouldRenderMarkdown(message) {
    return (message.role !== 'user' && message.role !== 'tool') || !!message.isCommandOutput;
}
function renderSafeMarkdown(content) {
    const renderer = new marked.Renderer();
    renderer.html = ({ text }) => escapeHtml(text);
    renderer.link = ({ href, title, tokens }) => {
        const text = Parser.parseInline(tokens, { renderer });
        if (!isSafeHref(href))
            return text;
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
        return `<a href="${escapeHtml(href)}"${titleAttr} target="_blank" rel="noopener noreferrer">${text}</a>`;
    };
    renderer.image = ({ text }) => escapeHtml(text);
    return marked.parse(content, {
        async: false,
        breaks: true,
        gfm: true,
        renderer,
    });
}
function isSafeHref(href) {
    const trimmed = href.trim();
    if (!trimmed)
        return false;
    if (trimmed.startsWith('#'))
        return true;
    try {
        const url = new URL(trimmed, 'https://msclaude.ai');
        return url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:';
    }
    catch {
        return false;
    }
}
function prettyJson(value) {
    const text = stringifyContent(value);
    try {
        return JSON.stringify(JSON.parse(text), null, 2);
    }
    catch {
        return text;
    }
}
function escapeHtml(value) {
    return stringifyContent(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
function jsonScriptContent(value) {
    return JSON.stringify(value)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}
function stringifyContent(value) {
    if (typeof value === 'string')
        return value;
    if (value == null)
        return '';
    try {
        return JSON.stringify(value, null, 2);
    }
    catch {
        return String(value);
    }
}
function formatDate(value) {
    const date = typeof value === 'number' ? new Date(value) : new Date(value);
    if (Number.isNaN(date.getTime()))
        return String(value);
    return date.toISOString();
}
//# sourceMappingURL=session-export.js.map