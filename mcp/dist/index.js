#!/usr/bin/env node
/**
 * Galactic Brain MCP Server v3
 *
 * v3 changes vs v2:
 *   - Added write tools: add_improvement, check_improvement, add_conversation,
 *     add_reflection, save_session, create_satellite_note
 *   - Notes created by Claude land under "GalacticBrain/_claude/<RepoName>/"
 *     with frontmatter `parent_repo` so the plugin can render them as satellites.
 *   - Improvements are stored in "GalacticBrain/<Repo>/_improvements.md"
 *     under a structured table that the plugin can read.
 *   - All writes preserve the `<!-- USER_NOTES_BELOW -->` zone in repo notes.
 *   - Pure JS, no TypeScript build step required.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as fs from 'fs/promises';
import * as path from 'path';

// ── Config ────────────────────────────────────────────────
const VAULT_PATH = process.env.GALACTIC_VAULT_PATH || process.argv[2];
const EXPORT_REL = process.env.GALACTIC_EXPORT_REL || 'GalacticBrain/_mcp_export.json';

if (!VAULT_PATH) {
  console.error('❌ Set GALACTIC_VAULT_PATH env var or pass vault path as first arg');
  process.exit(1);
}

const EXPORT_PATH = path.join(VAULT_PATH, EXPORT_REL);

// ── In-memory cache ───────────────────────────────────────
let dataCache = null;
let indexCache = null;

async function loadData() {
  try {
    const stat = await fs.stat(EXPORT_PATH);
    if (dataCache && dataCache.mtime === stat.mtimeMs) return dataCache.data;
    const raw = await fs.readFile(EXPORT_PATH, 'utf-8');
    const data = JSON.parse(raw);
    dataCache = { mtime: stat.mtimeMs, data };
    return data;
  } catch (e) {
    throw new Error(
      `Cannot read export at ${EXPORT_PATH}: ${e.message}\n` +
      `Did you run "Sync" + "🧠 Claude" in Obsidian?`
    );
  }
}

async function readNote(notePath) {
  try {
    return await fs.readFile(path.join(VAULT_PATH, notePath), 'utf-8');
  } catch { return null; }
}

async function writeNote(notePath, content) {
  const full = path.join(VAULT_PATH, notePath);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf-8');
  // Invalidate caches because content changed
  indexCache = null;
}

async function appendToNote(notePath, content) {
  const existing = (await readNote(notePath)) ?? '';
  await writeNote(notePath, existing + content);
}

function nowIso() {
  return new Date().toISOString();
}

function todayDate() {
  return new Date().toISOString().slice(0, 10);
}

function escapeMd(s) {
  // Just normalize whitespace for one-liners
  return String(s).replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Look up a repo (case-insensitive) and return { repo, settings }.
 * settings:
 *   - notesFolder: e.g. "GalacticBrain"
 *   - claudeFolder: e.g. "GalacticBrain/_claude"
 *   - improvementsFolder: e.g. "GalacticBrain/_improvements"
 */
async function resolveRepo(name) {
  const data = await loadData();
  const repo = data.repos.find(r =>
    r.name === name || r.name.toLowerCase() === String(name).toLowerCase()
  );
  if (!repo) {
    const closest = data.repos.slice(0, 10).map(r => r.name).join(', ');
    throw new Error(`Repo "${name}" introuvable. Premières options: ${closest}`);
  }
  // Note path is relative — derive base folder
  const notesFolder = path.dirname(repo.note_path).split(path.sep).join('/');
  const settings = {
    notesFolder,
    claudeFolder: `${notesFolder}/_claude`,
    improvementsFolder: `${notesFolder}/_improvements`,
  };
  return { repo, settings };
}

// ── Note section parsing ──────────────────────────────────
function splitNote(content) {
  const lines = content.split('\n');
  const chunks = [];
  let currentHeading = '_intro';
  let currentBody = [];
  for (const line of lines) {
    const m = line.match(/^##\s+(.*)/);
    if (m) {
      if (currentBody.length > 0) chunks.push({ heading: currentHeading, body: currentBody.join('\n').trim() });
      currentHeading = m[1].trim();
      currentBody = [];
    } else {
      currentBody.push(line);
    }
  }
  if (currentBody.length > 0) chunks.push({ heading: currentHeading, body: currentBody.join('\n').trim() });
  // Further split big sections
  const out = [];
  for (const c of chunks) {
    if (c.body.length <= 1500) { out.push(c); continue; }
    const paras = c.body.split(/\n\n+/);
    let buf = [];
    let len = 0;
    for (const p of paras) {
      if (len + p.length > 1200 && buf.length > 0) {
        out.push({ heading: c.heading, body: buf.join('\n\n') });
        buf = [];
        len = 0;
      }
      buf.push(p);
      len += p.length;
    }
    if (buf.length > 0) out.push({ heading: c.heading, body: buf.join('\n\n') });
  }
  return out;
}

// ── Search ────────────────────────────────────────────────
const STOP = new Set(['le','la','les','de','des','un','une','et','ou','à','en','dans','sur','pour','avec','par','que','qui','est','ce','cette','ces','mes','mon','ma','tu','je','il','elle','nous','vous','ils','elles','the','a','an','of','to','in','for','on','with','as','at','by','this','that','is','are','was','were','be','been']);
function tokenize(s) {
  return s.toLowerCase()
    .replace(/[^\p{L}\p{N}_\-]+/gu, ' ')
    .split(/\s+/)
    .filter(w => w.length > 1 && !STOP.has(w));
}

async function buildIndex() {
  const stat = await fs.stat(EXPORT_PATH);
  if (indexCache && indexCache.mtime === stat.mtimeMs) return indexCache.index;
  const data = await loadData();
  const chunks = [];
  for (const repo of data.repos) {
    const note = await readNote(repo.note_path);
    if (!note) continue;
    for (const sec of splitNote(note)) {
      const text = sec.body.length > 600 ? sec.body.slice(0, 600) : sec.body;
      chunks.push({
        repo: repo.name,
        notePath: repo.note_path,
        section: sec.heading,
        text,
        keywords: tokenize(text + ' ' + repo.name + ' ' + (repo.description ?? '')),
      });
    }
  }
  // Also index claude satellite notes for retrieval
  try {
    const claudeBase = 'GalacticBrain/_claude';
    const dirs = await fs.readdir(path.join(VAULT_PATH, claudeBase)).catch(() => []);
    for (const sub of dirs) {
      const subPath = path.join(VAULT_PATH, claudeBase, sub);
      const stat = await fs.stat(subPath).catch(() => null);
      if (!stat?.isDirectory()) continue;
      const files = await fs.readdir(subPath).catch(() => []);
      for (const f of files) {
        if (!f.endsWith('.md')) continue;
        const rel = `${claudeBase}/${sub}/${f}`;
        const note = await readNote(rel);
        if (!note) continue;
        for (const sec of splitNote(note)) {
          const text = sec.body.length > 600 ? sec.body.slice(0, 600) : sec.body;
          chunks.push({
            repo: sub,
            notePath: rel,
            section: `[satellite] ${sec.heading}`,
            text,
            keywords: tokenize(text + ' ' + sub + ' ' + f),
          });
        }
      }
    }
  } catch { /* ignore */ }
  const index = { chunks };
  indexCache = { mtime: stat.mtimeMs, index };
  return index;
}

async function smartSearch(query, limit = 5) {
  const index = await buildIndex();
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) return [];
  const df = {};
  for (const c of index.chunks) {
    const seen = new Set(c.keywords);
    for (const k of seen) df[k] = (df[k] ?? 0) + 1;
  }
  const N = index.chunks.length || 1;
  const scored = index.chunks.map(c => {
    let score = 0;
    for (const q of queryTokens) {
      const tf = c.keywords.filter(k => k === q || k.includes(q)).length;
      if (tf === 0) continue;
      const idf = Math.log((N + 1) / ((df[q] ?? 0) + 1));
      score += tf * idf;
    }
    const lcText = c.text.toLowerCase();
    for (const q of queryTokens) if (lcText.includes(q)) score += 2;
    return { c, score };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
  return scored.map(({ c, score }) => ({
    repo: c.repo,
    section: c.section,
    score: Math.round(score * 100) / 100,
    notePath: c.notePath,
    excerpt: c.text.length > 280 ? c.text.slice(0, 280) + '…' : c.text,
  }));
}

// ── MCP server ────────────────────────────────────────────
const server = new McpServer({
  name: 'galactic-brain',
  version: '3.0.0',
}, { capabilities: { tools: {} } });

// ─────────────────────────────────────────────────────────
// READ TOOLS (kept from v2, unchanged behavior)
// ─────────────────────────────────────────────────────────

server.registerTool('user_summary', {
  title: 'User profile overview',
  description: 'CHEAP. Always call this FIRST when starting to work with the user. Returns headline stats. ~50 tokens.',
  inputSchema: {},
}, async () => {
  const data = await loadData();
  const u = data.user_summary;
  const text = `# ${data.github_username}
${u.total_repos} repos · ${u.total_stars}⭐ · top: **${u.most_used_language}** · most active: **${u.most_active_repo}**
${u.languages_count} languages · synced ${new Date(data.generated_at).toLocaleDateString('fr-FR')}`;
  return { content: [{ type: 'text', text }] };
});

server.registerTool('list_repos', {
  title: 'List repos (compact)',
  description: 'Returns one-liner per repo. Use sort_by + limit + language filter to keep result small.',
  inputSchema: {
    sort_by: z.enum(['stars', 'updated', 'name']).optional(),
    language: z.string().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  },
}, async (args) => {
  const data = await loadData();
  let repos = data.repos;
  if (args.language) repos = repos.filter(r => r.language === args.language);
  if (args.sort_by === 'stars') repos = [...repos].sort((a, b) => b.stars - a.stars);
  else if (args.sort_by === 'name') repos = [...repos].sort((a, b) => a.name.localeCompare(b.name));
  else repos = [...repos].sort((a, b) => b.last_pushed.localeCompare(a.last_pushed));
  repos = repos.slice(0, args.limit ?? 20);
  const lines = repos.map(r =>
    `- **${r.name}** [${r.language ?? '?'}] ⭐${r.stars} ${r.topics.slice(0,3).map(t=>'#'+t).join(' ')}`
    + (r.description ? `\n  ${r.description.slice(0, 100)}${r.description.length > 100 ? '…' : ''}` : '')
  );
  return { content: [{ type: 'text', text: `${repos.length} repos:\n\n${lines.join('\n')}` }] };
});

server.registerTool('get_repo_summary', {
  title: 'Get repo summary (light)',
  description: 'Returns metrics + stack + recent commits ONLY. Use BEFORE get_repo_full. ~150 tokens.',
  inputSchema: { name: z.string() },
}, async (args) => {
  const { repo } = await resolveRepo(args.name);
  const note = await readNote(repo.note_path);
  const sections = note ? splitNote(note) : [];
  const wanted = sections.filter(s => /Métriques|Stack technique|Timeline|Architecture/.test(s.heading));
  const compact = wanted.map(s => `## ${s.heading}\n${s.body.slice(0, 500)}`).join('\n\n');
  return {
    content: [{
      type: 'text',
      text: `# ${repo.name}\n${repo.description ?? ''}\n${repo.language ? `Language: ${repo.language}` : ''} · ⭐${repo.stars}\n\n${compact || 'No detailed note yet.'}\n\n_To read more, use \`get_repo_section\` with a section keyword._`,
    }],
  };
});

server.registerTool('get_repo_section', {
  title: 'Read ONE section of a repo note',
  description: 'Returns only the requested section. Section keywords: "stack", "journal", "notes", "readme", "metrics", "architecture", "timeline", "issues", "claude" (claude satellites).',
  inputSchema: {
    name: z.string(),
    section: z.string(),
  },
}, async (args) => {
  const { repo } = await resolveRepo(args.name);
  const note = await readNote(repo.note_path);
  if (!note) return { content: [{ type: 'text', text: `❌ Note non trouvée pour ${repo.name}.` }], isError: true };
  const sections = splitNote(note);
  const q = args.section.toLowerCase();
  const matches = sections.filter(s => s.heading.toLowerCase().includes(q));
  if (matches.length === 0) {
    return {
      content: [{
        type: 'text',
        text: `Section "${args.section}" non trouvée. Disponibles: ${sections.map(s => `"${s.heading}"`).join(', ')}`,
      }],
    };
  }
  const text = matches.map(s => `## ${s.heading}\n\n${s.body}`).join('\n\n---\n\n');
  return { content: [{ type: 'text', text: text.slice(0, 4000) }] };
});

server.registerTool('get_repo_full', {
  title: 'Read entire repo note',
  description: 'EXPENSIVE in tokens. Prefer get_repo_summary or get_repo_section first.',
  inputSchema: { name: z.string() },
}, async (args) => {
  const { repo } = await resolveRepo(args.name);
  const note = await readNote(repo.note_path);
  return { content: [{ type: 'text', text: note ?? '❌ Note non disponible.' }] };
});

server.registerTool('search_brain', {
  title: 'Smart search across all notes (incl. Claude satellites)',
  description: 'TF-IDF ranked search. Returns top short excerpts. Use BEFORE loading full notes.',
  inputSchema: {
    query: z.string(),
    limit: z.number().int().min(1).max(10).optional(),
  },
}, async (args) => {
  const results = await smartSearch(args.query, args.limit ?? 5);
  if (results.length === 0) {
    return { content: [{ type: 'text', text: `Aucun résultat pour "${args.query}"` }] };
  }
  const lines = results.map((r, i) =>
    `### ${i + 1}. **${r.repo}** > ${r.section} _(score ${r.score})_\n${r.excerpt}\n_path: ${r.notePath}_`
  );
  return { content: [{ type: 'text', text: `${results.length} matches:\n\n${lines.join('\n\n')}` }] };
});

server.registerTool('get_stack', {
  title: 'Tech stack breakdown',
  description: 'User\'s tech stack by category. ~200 tokens.',
  inputSchema: {
    category: z.enum(['frontend', 'backend', 'database', 'devops', 'ml', 'mobile', 'tooling', 'language', 'other']).optional(),
  },
}, async (args) => {
  const data = await loadData();
  let stack = data.stack;
  if (args.category) stack = stack.filter(s => s.category === args.category);
  const grouped = {};
  stack.forEach(s => { (grouped[s.category] ??= []).push(s); });
  const lines = [];
  for (const [cat, items] of Object.entries(grouped)) {
    lines.push(`\n**${cat.toUpperCase()}**: ${items.map(t => `${t.icon}${t.name}(×${t.count})`).join(' · ')}`);
  }
  return { content: [{ type: 'text', text: `# Stack ${data.github_username}${lines.join('')}` }] };
});

server.registerTool('get_topics', {
  title: 'Cross-cutting topics',
  description: 'Topics shared between ≥2 repos.',
  inputSchema: { min_repos: z.number().int().min(1).optional() },
}, async (args) => {
  const data = await loadData();
  const min = args.min_repos ?? 2;
  const items = data.topic_constellations
    .filter(c => c.repo_names.length >= min)
    .sort((a, b) => b.repo_names.length - a.repo_names.length);
  if (items.length === 0) return { content: [{ type: 'text', text: 'No shared topics.' }] };
  const lines = items.map(c => `- **#${c.topic}**: ${c.repo_names.join(', ')}`);
  return { content: [{ type: 'text', text: `${items.length} shared topics:\n${lines.join('\n')}` }] };
});

server.registerTool('read_note', {
  title: 'Read a vault note by path',
  description: 'For any .md file in the vault.',
  inputSchema: { path: z.string() },
}, async (args) => {
  const note = await readNote(args.path);
  if (!note) return { content: [{ type: 'text', text: `❌ Note "${args.path}" introuvable.` }], isError: true };
  return { content: [{ type: 'text', text: note.length > 8000 ? note.slice(0, 8000) + '\n\n_(truncated)_' : note }] };
});

server.registerTool('get_recent_activity', {
  title: 'What moved recently',
  description: 'Repos with commits in the last N days.',
  inputSchema: { days: z.number().int().min(1).max(90).optional() },
}, async (args) => {
  const data = await loadData();
  const days = args.days ?? 7;
  const cutoff = Date.now() - days * 86400000;
  const active = data.repos
    .filter(r => new Date(r.last_pushed).getTime() > cutoff)
    .sort((a, b) => b.last_pushed.localeCompare(a.last_pushed));
  if (active.length === 0) {
    return { content: [{ type: 'text', text: `Aucun repo actif depuis ${days} jours.` }] };
  }
  const lines = active.map(r => {
    const d = Math.floor((Date.now() - new Date(r.last_pushed).getTime()) / 86400000);
    return `- **${r.name}** [${r.language ?? '?'}] — il y a ${d}j`;
  });
  return { content: [{ type: 'text', text: `${active.length} repos actifs sur ${days}j:\n\n${lines.join('\n')}` }] };
});

server.registerTool('find_similar_repos', {
  title: 'Find repos similar to a given one',
  description: 'Repos sharing language or topics with the target.',
  inputSchema: {
    name: z.string(),
    limit: z.number().int().min(1).max(10).optional(),
  },
}, async (args) => {
  const data = await loadData();
  const { repo: target } = await resolveRepo(args.name);
  const targetTopics = new Set(target.topics);
  const scored = data.repos
    .filter(r => r.id !== target.id)
    .map(r => {
      let score = 0;
      if (r.language && r.language === target.language) score += 3;
      r.topics.forEach(t => { if (targetTopics.has(t)) score += 2; });
      return { r, score };
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, args.limit ?? 5);
  if (scored.length === 0) {
    return { content: [{ type: 'text', text: `Aucun repo similaire à "${target.name}".` }] };
  }
  const lines = scored.map(({ r, score }) => {
    const shared = r.topics.filter(t => targetTopics.has(t));
    return `- **${r.name}** _(score ${score})_ — ${r.language ?? '?'} ${shared.length ? `· shared: ${shared.join(',')}` : ''}`;
  });
  return { content: [{ type: 'text', text: `Repos similaires à **${target.name}**:\n\n${lines.join('\n')}` }] };
});

server.registerTool('compose_brief', {
  title: 'Compose a focused brief on a subject',
  description: 'Smart composite: searches the brain, picks top relevant chunks, returns a compact briefing.',
  inputSchema: {
    subject: z.string(),
    max_repos: z.number().int().min(1).max(8).optional(),
  },
}, async (args) => {
  const max = args.max_repos ?? 4;
  const results = await smartSearch(args.subject, max * 3);
  if (results.length === 0) {
    return { content: [{ type: 'text', text: `Pas de matériel sur "${args.subject}".` }] };
  }
  const byRepo = new Map();
  for (const r of results) {
    if (!byRepo.has(r.repo)) byRepo.set(r.repo, []);
    byRepo.get(r.repo).push(r);
  }
  const top = Array.from(byRepo.entries()).slice(0, max);
  const lines = [`# Brief: ${args.subject}\n`];
  for (const [repo, hits] of top) {
    const best = hits[0];
    lines.push(`## ${repo} > ${best.section}`);
    lines.push(best.excerpt);
    lines.push('');
  }
  lines.push(`_${results.length} matches across ${byRepo.size} repos._`);
  return { content: [{ type: 'text', text: lines.join('\n') }] };
});

// ─────────────────────────────────────────────────────────
// WRITE TOOLS — new in v3
// ─────────────────────────────────────────────────────────

/**
 * add_improvement
 * Append a structured improvement to <Repo>/_improvements.md
 * Format: a single Markdown table the plugin can parse.
 */
server.registerTool('add_improvement', {
  title: 'Add an improvement to a project',
  description: 'Append a concrete, actionable improvement to the project\'s improvements list. Be specific (NOT "improve perf" but "Add composite index on (user_id, created_at) — 10x faster queries"). Each improvement should be implementable in under a week.',
  inputSchema: {
    repo: z.string().describe('Repo name'),
    title: z.string().describe('Short imperative title (e.g. "Add composite index on logs table")'),
    rationale: z.string().describe('Why this matters — concrete impact'),
    priority: z.enum(['critical', 'high', 'medium', 'low']).describe('critical=blocks usage, high=urgent, medium=nice-to-have, low=ideas'),
    category: z.enum(['perf', 'security', 'ux', 'code-quality', 'testing', 'docs', 'feature', 'bug', 'devops', 'architecture']),
    effort: z.enum(['<1h', '1-4h', '1d', '2-3d', '1w']).optional().describe('Estimated effort. Default: 1d'),
  },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const filePath = `${settings.improvementsFolder}/${repo.name}.md`;
  let existing = await readNote(filePath);
  if (!existing) {
    existing = `---
parent_repo: ${repo.name}
kind: improvements
generated_by: claude
---

# ⚙️ Améliorations — ${repo.name}

> Liste tenue à jour par Claude via Galactic Brain MCP.
> Coche \`[x]\` les points faits. Tu peux éditer manuellement.

| Statut | Priorité | Catégorie | Effort | Titre | Rationale | Ajoutée le |
|--------|----------|-----------|--------|-------|-----------|------------|
`;
  }
  const effort = args.effort ?? '1d';
  const row = `| [ ] | ${args.priority} | ${args.category} | ${effort} | ${escapeMd(args.title)} | ${escapeMd(args.rationale)} | ${todayDate()} |`;
  await writeNote(filePath, existing + row + '\n');
  return {
    content: [{
      type: 'text',
      text: `✓ Amélioration ajoutée à ${filePath}\n\n  ${args.priority.toUpperCase()} · ${args.category} · ${effort}\n  ${args.title}`,
    }],
  };
});

server.registerTool('check_improvement', {
  title: 'Mark an improvement as done',
  description: 'Find an improvement by partial title match in a repo\'s improvements file and mark it [x]. Add a note about how it was resolved.',
  inputSchema: {
    repo: z.string(),
    title_match: z.string().describe('Substring of the improvement title'),
    resolution: z.string().optional().describe('Brief note on how it was done'),
  },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const filePath = `${settings.improvementsFolder}/${repo.name}.md`;
  const existing = await readNote(filePath);
  if (!existing) {
    return { content: [{ type: 'text', text: `❌ Pas d'améliorations pour ${repo.name}.` }], isError: true };
  }
  const lines = existing.split('\n');
  let matchIdx = -1;
  const needle = args.title_match.toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('| [ ]') && !line.startsWith('| [x]')) continue;
    if (line.toLowerCase().includes(needle)) { matchIdx = i; break; }
  }
  if (matchIdx < 0) {
    return { content: [{ type: 'text', text: `❌ Aucune amélioration ne contient "${args.title_match}" dans ${repo.name}.` }], isError: true };
  }
  lines[matchIdx] = lines[matchIdx].replace('| [ ] |', '| [x] |');
  if (args.resolution) {
    lines[matchIdx] += ` <!-- ${todayDate()}: ${escapeMd(args.resolution)} -->`;
  }
  await writeNote(filePath, lines.join('\n'));
  return { content: [{ type: 'text', text: `✓ Coché : ${args.title_match}` }] };
});

server.registerTool('list_improvements', {
  title: 'List improvements for a project',
  description: 'Read the improvements file of a repo. Returns open + done counts and the table.',
  inputSchema: {
    repo: z.string(),
    only_open: z.boolean().optional().describe('Default: true'),
  },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const filePath = `${settings.improvementsFolder}/${repo.name}.md`;
  const existing = await readNote(filePath);
  if (!existing) return { content: [{ type: 'text', text: `Aucune amélioration enregistrée pour ${repo.name}.` }] };
  const lines = existing.split('\n');
  const open = lines.filter(l => l.startsWith('| [ ]')).length;
  const done = lines.filter(l => l.startsWith('| [x]')).length;
  const onlyOpen = args.only_open ?? true;
  const rows = lines.filter(l => onlyOpen ? l.startsWith('| [ ]') : (l.startsWith('| [ ]') || l.startsWith('| [x]')));
  return {
    content: [{
      type: 'text',
      text: `# Améliorations ${repo.name}\n\n${open} ouverte(s) · ${done} faite(s)\n\n` +
        `| Statut | Priorité | Catégorie | Effort | Titre | Rationale | Ajoutée le |\n` +
        `|--------|----------|-----------|--------|-------|-----------|------------|\n` +
        rows.join('\n'),
    }],
  };
});

/**
 * add_conversation
 * Persist a key insight from a chat into a satellite note.
 */
server.registerTool('add_conversation', {
  title: 'Persist a conversation insight',
  description: 'Saves an important Q/A or insight from the current chat into a satellite note of the project. Use when the user expresses something to remember, or when you formulate a key insight.',
  inputSchema: {
    repo: z.string(),
    title: z.string().describe('Short topic title (e.g. "Auth strategy choice")'),
    summary: z.string().describe('1-3 lines max — the gist'),
    body: z.string().optional().describe('Optional fuller text — the actual content/discussion'),
    tags: z.array(z.string()).optional(),
  },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const date = todayDate();
  const slug = args.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  const filePath = `${settings.claudeFolder}/${repo.name}/${date}-${slug}.md`;
  const tags = (args.tags ?? []).concat(['claude', 'conversation', `repo/${repo.name}`]);
  const content = `---
parent_repo: ${repo.name}
kind: conversation
created: ${nowIso()}
tags: [${tags.map(t => JSON.stringify(t)).join(', ')}]
---

# 💬 ${args.title}

> ${args.summary.replace(/\n/g, ' ')}

${args.body ?? ''}
`;
  await writeNote(filePath, content);
  return {
    content: [{
      type: 'text',
      text: `✓ Conversation persistée : ${filePath}\n  → Apparaîtra comme satellite de **${repo.name}** dans la constellation.`,
    }],
  };
});

server.registerTool('add_reflection', {
  title: 'Save an architectural / strategic reflection',
  description: 'For deep insights about architecture, strategy, design choices. Saved as a satellite of the repo, with a different visual category.',
  inputSchema: {
    repo: z.string(),
    title: z.string(),
    insight: z.string().describe('The key idea, in 1-3 paragraphs'),
    implications: z.array(z.string()).optional().describe('Concrete implications / next actions'),
  },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const date = todayDate();
  const slug = args.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  const filePath = `${settings.claudeFolder}/${repo.name}/${date}-reflection-${slug}.md`;
  const impl = (args.implications ?? []).map(i => `- ${i}`).join('\n');
  const content = `---
parent_repo: ${repo.name}
kind: reflection
created: ${nowIso()}
tags: ["claude", "reflection", "architecture", "repo/${repo.name}"]
---

# 🧠 ${args.title}

${args.insight}

${impl ? `## Implications\n\n${impl}\n` : ''}
`;
  await writeNote(filePath, content);
  return {
    content: [{
      type: 'text',
      text: `✓ Réflexion enregistrée : ${filePath}\n  → Satellite de **${repo.name}** (catégorie reflection).`,
    }],
  };
});

/**
 * save_session — explicit user trigger.
 * Writes Projets/<repo>/Suivi.md as per the deepseek prompt format.
 * Stays compatible with Galactic Brain by also creating a satellite copy.
 */
server.registerTool('save_session', {
  title: 'Save the current session (explicit trigger)',
  description: 'CALL ONLY when the user explicitly says "sauvegarde", "fin de session", "archive", or similar. Writes a structured session entry to Projets/<repo>/Suivi.md, keeping prior sessions intact (new entry on top).',
  inputSchema: {
    repo: z.string().describe('Project name. If user did not specify, ask them first — do not guess.'),
    actions: z.array(z.string()).describe('Actions / decisions during the session'),
    remarks: z.array(z.string()).optional().describe('Remarks / blockers'),
    improvements: z.array(z.string()).optional().describe('Potential improvements (will also be added via add_improvement if priorities provided elsewhere)'),
  },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  // Project followup file — separate from auto-generated repo note
  const filePath = `Projets/${repo.name}/Suivi.md`;
  const existing = (await readNote(filePath)) ?? `---
parent_repo: ${repo.name}
kind: session_log
---

`;
  // Find frontmatter end to insert new session after it
  let insertAt = 0;
  const m = existing.match(/^---\n[\s\S]*?\n---\n/);
  if (m) insertAt = m[0].length;
  const session = `## Session du ${todayDate()}

### 🔹 Actions / décisions
${args.actions.map(a => `- ${a}`).join('\n')}

${args.remarks?.length ? `### 🔹 Remarques & blocages\n${args.remarks.map(r => `- ${r}`).join('\n')}\n\n` : ''}${args.improvements?.length ? `### 🔹 Améliorations potentielles\n${args.improvements.map(i => `- ${i}`).join('\n')}\n\n` : ''}---

`;
  const newContent = existing.slice(0, insertAt) + session + existing.slice(insertAt);
  await writeNote(filePath, newContent);
  // Also keep a satellite mirror so the constellation shows the session
  const satellite = `${settings.claudeFolder}/${repo.name}/${todayDate()}-session.md`;
  await writeNote(satellite, `---
parent_repo: ${repo.name}
kind: session
created: ${nowIso()}
mirror_of: ${filePath}
---

${session}`);
  return {
    content: [{
      type: 'text',
      text: `✓ Session sauvegardée\n  → ${filePath} (entrée ajoutée en haut)\n  → ${satellite} (satellite constellation)`,
    }],
  };
});

server.registerTool('create_satellite_note', {
  title: 'Create an arbitrary satellite note for a repo',
  description: 'Generic write. The note will appear as a satellite of the repo in the 3D constellation. Use this for things that don\'t fit add_conversation/add_reflection/add_improvement.',
  inputSchema: {
    repo: z.string(),
    title: z.string(),
    content: z.string().describe('Markdown body'),
    kind: z.string().optional().describe('Free-form kind label (e.g. "todo", "decision", "snippet")'),
    tags: z.array(z.string()).optional(),
  },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const date = todayDate();
  const slug = args.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  const kind = args.kind ?? 'note';
  const filePath = `${settings.claudeFolder}/${repo.name}/${date}-${kind}-${slug}.md`;
  const tags = (args.tags ?? []).concat(['claude', kind, `repo/${repo.name}`]);
  const content = `---
parent_repo: ${repo.name}
kind: ${kind}
created: ${nowIso()}
tags: [${tags.map(t => JSON.stringify(t)).join(', ')}]
---

# ${args.title}

${args.content}
`;
  await writeNote(filePath, content);
  return {
    content: [{
      type: 'text',
      text: `✓ Note satellite créée : ${filePath}`,
    }],
  };
});

server.registerTool('list_satellites', {
  title: 'List all Claude satellite notes of a repo',
  description: 'Returns all notes Claude has saved for a given repo (conversations, reflections, sessions, etc.).',
  inputSchema: { repo: z.string() },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const dir = path.join(VAULT_PATH, settings.claudeFolder, repo.name);
  let files = [];
  try {
    files = await fs.readdir(dir);
  } catch {
    return { content: [{ type: 'text', text: `Aucun satellite Claude pour ${repo.name}.` }] };
  }
  files = files.filter(f => f.endsWith('.md')).sort().reverse();
  if (files.length === 0) {
    return { content: [{ type: 'text', text: `Aucun satellite Claude pour ${repo.name}.` }] };
  }
  const lines = files.map(f => `- \`${f.replace(/\.md$/, '')}\``);
  return {
    content: [{
      type: 'text',
      text: `# ${files.length} satellites pour ${repo.name}\n\n${lines.join('\n')}\n\nFolder: ${settings.claudeFolder}/${repo.name}/`,
    }],
  };
});

// ─────────────────────────────────────────────────────────
// Start
// ─────────────────────────────────────────────────────────
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('🌌 Galactic Brain MCP v3 connected (read + write)');
  console.error(`   Vault: ${VAULT_PATH}`);
  console.error(`   Export: ${EXPORT_PATH}`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});
