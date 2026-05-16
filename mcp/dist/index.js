/**
 * Galactic Brain MCP Server v4
 * Refactor complet du v3 — tous les P0/P1/P2/P3 traités.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as fs from 'fs/promises';
import * as path from 'path';

const VAULT_PATH = process.env.GALACTIC_VAULT_PATH || process.argv[2];
const EXPORT_REL = process.env.GALACTIC_EXPORT_REL || 'GalacticBrain/_mcp_export.json';

if (!VAULT_PATH) {
  console.error('❌ Set GALACTIC_VAULT_PATH env var or pass vault path as first arg');
  process.exit(1);
}

const VAULT_RESOLVED = path.resolve(VAULT_PATH);
const EXPORT_PATH = path.join(VAULT_PATH, EXPORT_REL);

// ── Path safety (P1) ─────────────────────────────────────
function safeVaultPath(rel) {
  if (typeof rel !== 'string' || rel.length === 0) {
    throw new Error('Chemin invalide : doit être une string non vide');
  }
  if (path.isAbsolute(rel)) {
    throw new Error(`Chemin absolu refusé : "${rel}"`);
  }
  const abs = path.resolve(VAULT_RESOLVED, rel);
  if (abs !== VAULT_RESOLVED && !abs.startsWith(VAULT_RESOLVED + path.sep)) {
    throw new Error(`Chemin sort du vault : "${rel}"`);
  }
  return abs;
}

let dataCache = null;
let indexCache = null;
let indexDirty = false;

async function loadData() {
  try {
    const stat = await fs.stat(EXPORT_PATH);
    if (dataCache && dataCache.mtime === stat.mtimeMs) return dataCache.data;
    const raw = await fs.readFile(EXPORT_PATH, 'utf-8');
    const data = JSON.parse(raw);
    dataCache = { mtime: stat.mtimeMs, data };
    return data;
  } catch (e) {
    throw new Error(`Cannot read export at ${EXPORT_PATH}: ${e.message}\nDid you run "Sync" + "🧠 Claude" in Obsidian?`);
  }
}

async function readNote(notePath) {
  try { return await fs.readFile(safeVaultPath(notePath), 'utf-8'); }
  catch { return null; }
}

async function writeNote(notePath, content) {
  const full = safeVaultPath(notePath);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf-8');
  indexDirty = true;
}

async function deleteFile(notePath) {
  await fs.unlink(safeVaultPath(notePath));
  indexDirty = true;
}

async function noteExists(notePath) {
  try { await fs.access(safeVaultPath(notePath)); return true; }
  catch { return false; }
}

function nowIso() { return new Date().toISOString(); }
function todayDate() { return new Date().toISOString().slice(0, 10); }

function escapeMd(s) {
  return String(s ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function slug(title) {
  const s = String(title ?? '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
  return s.length > 0 ? s : `note-${Date.now().toString(36)}`;
}

async function resolveRepo(name) {
  const data = await loadData();
  const repo = data.repos.find(r =>
    r.name === name || r.name.toLowerCase() === String(name).toLowerCase()
  );
  if (!repo) {
    const closest = data.repos.slice(0, 10).map(r => r.name).join(', ');
    throw new Error(`Repo "${name}" introuvable. Premières options: ${closest}`);
  }
  const notesFolder = path.dirname(repo.note_path).split(path.sep).join('/');
  return {
    repo,
    settings: {
      notesFolder,
      claudeFolder: `${notesFolder}/_claude`,
      improvementsFolder: `${notesFolder}/_improvements`,
    },
  };
}

function parseFrontmatter(content) {
  if (!content.startsWith('---\n')) return { fm: {}, body: content };
  const lines = content.split('\n');
  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') { endIdx = i; break; }
  }
  if (endIdx === -1) return { fm: {}, body: content };
  const fm = {};
  for (let i = 1; i < endIdx; i++) {
    const m = lines[i].match(/^([a-zA-Z_][a-zA-Z0-9_-]*):\s*(.*)$/);
    if (!m) continue;
    let val = m[2].trim();
    if (val.startsWith('[') && val.endsWith(']')) {
      val = val.slice(1, -1).split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    } else if (val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1);
    }
    fm[m[1]] = val;
  }
  const body = lines.slice(endIdx + 1).join('\n');
  return { fm, body };
}

function buildFrontmatter(fm) {
  const lines = ['---'];
  for (const [k, v] of Object.entries(fm)) {
    if (v == null) continue;
    if (Array.isArray(v)) {
      lines.push(`${k}: [${v.map(s => JSON.stringify(s)).join(', ')}]`);
    } else if (typeof v === 'string' && /[:#"'\[\]]/.test(v)) {
      lines.push(`${k}: ${JSON.stringify(v)}`);
    } else {
      lines.push(`${k}: ${v}`);
    }
  }
  lines.push('---');
  return lines.join('\n') + '\n';
}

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
  const out = [];
  for (const c of chunks) {
    if (c.body.length <= 1500) { out.push(c); continue; }
    const paras = c.body.split(/\n\n+/);
    let buf = [], len = 0;
    for (const p of paras) {
      if (len + p.length > 1200 && buf.length > 0) {
        out.push({ heading: c.heading, body: buf.join('\n\n') });
        buf = []; len = 0;
      }
      buf.push(p); len += p.length;
    }
    if (buf.length > 0) out.push({ heading: c.heading, body: buf.join('\n\n') });
  }
  return out;
}

const STOP = new Set([
  'le','la','les','de','des','un','une','et','ou','à','en','dans','sur','pour',
  'avec','par','que','qui','est','ce','cette','ces','mes','mon','ma','tu','je',
  'il','elle','nous','vous','ils','elles','the','an','of','to','in','for','on',
  'with','as','at','by','this','that','is','are','was','were','be','been'
]);
function tokenize(s) {
  return s.toLowerCase()
    .replace(/[^\p{L}\p{N}_\-+#]+/gu, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 1 && !STOP.has(w));
}

async function buildIndex() {
  const stat = await fs.stat(EXPORT_PATH);
  if (indexCache && !indexDirty && indexCache.mtime === stat.mtimeMs) return indexCache.index;
  const data = await loadData();
  const chunks = [];
  for (const repo of data.repos) {
    const note = await readNote(repo.note_path);
    if (!note) continue;
    for (const sec of splitNote(note)) {
      const text = sec.body.length > 600 ? sec.body.slice(0, 600) : sec.body;
      chunks.push({
        repo: repo.name, notePath: repo.note_path, section: sec.heading, text,
        keywords: tokenize(text + ' ' + repo.name + ' ' + (repo.description ?? '')),
      });
    }
  }
  const claudeBase = 'GalacticBrain/_claude';
  try {
    const dirs = await fs.readdir(safeVaultPath(claudeBase)).catch(() => []);
    for (const sub of dirs) {
      const subRel = `${claudeBase}/${sub}`;
      const stat2 = await fs.stat(safeVaultPath(subRel)).catch(() => null);
      if (!stat2?.isDirectory()) continue;
      const files = await fs.readdir(safeVaultPath(subRel)).catch(() => []);
      for (const f of files) {
        if (!f.endsWith('.md')) continue;
        const rel = `${subRel}/${f}`;
        const note = await readNote(rel);
        if (!note) continue;
        for (const sec of splitNote(note)) {
          const text = sec.body.length > 600 ? sec.body.slice(0, 600) : sec.body;
          chunks.push({
            repo: sub, notePath: rel, section: `[satellite] ${sec.heading}`, text,
            keywords: tokenize(text + ' ' + sub + ' ' + f),
          });
        }
      }
    }
  } catch {}
  const index = { chunks };
  indexCache = { mtime: stat.mtimeMs, index };
  indexDirty = false;
  return index;
}

// ── Okapi BM25 (remplace TF-IDF) ─────────────────────────────────
// k1=1.5 : saturation TF — b=0.75 : normalisation longueur doc
// Avantage : meilleure précision sur courts documents, sans sur-pondération
// des répétitions, IDF symétrique (n+0.5 au lieu de ln((N+1)/(n+1))).
const _BM25_K1 = 1.5;
const _BM25_B  = 0.75;

async function smartSearch(query, limit = 5) {
  const index = await buildIndex();
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) return [];

  const N = index.chunks.length || 1;
  // Document frequency
  const df = {};
  let totalLen = 0;
  for (const c of index.chunks) {
    const seen = new Set(c.keywords);
    for (const k of seen) df[k] = (df[k] ?? 0) + 1;
    totalLen += c.keywords.length;
  }
  const avgdl = totalLen / N;

  const scored = index.chunks.map(c => {
    const dl = c.keywords.length;
    let score = 0;

    for (const q of queryTokens) {
      // tf = nombre de keywords qui matchent (exact ou préfixe)
      const tf = c.keywords.filter(k => k === q || k.startsWith(q) || q.startsWith(k)).length;
      if (tf === 0) continue;
      const n = df[q] ?? 1;
      // IDF Okapi (toujours positif, même si n > N/2)
      const idf = Math.log((N - n + 0.5) / (n + 0.5) + 1);
      // BM25 term score avec normalisation longueur
      const bm25 = idf * (tf * (_BM25_K1 + 1)) / (tf + _BM25_K1 * (1 - _BM25_B + _BM25_B * dl / avgdl));
      score += bm25;
    }

    // Bonus phrase : tokens consécutifs dans l'ordre exact (+4)
    if (queryTokens.length >= 2) {
      const lcText = c.text.toLowerCase();
      const phrase = queryTokens.join(' ');
      if (lcText.includes(phrase)) score += 4;
      // Bonus bigram (+1.5 par paire consécutive trouvée)
      for (let i = 0; i < queryTokens.length - 1; i++) {
        if (lcText.includes(queryTokens[i] + ' ' + queryTokens[i + 1])) score += 1.5;
      }
    } else {
      // Fallback verbatim pour requêtes mono-token
      const lcText = c.text.toLowerCase();
      if (lcText.includes(queryTokens[0])) score += 1.5;
    }

    return { c, score };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);

  return scored.map(({ c, score }) => ({
    repo: c.repo, section: c.section,
    score: Math.round(score * 100) / 100,
    notePath: c.notePath,
    excerpt: c.text.length > 280 ? c.text.slice(0, 280) + '…' : c.text,
  }));
}

async function resolveWriteConflict(filePath, strategy = 'error') {
  const existed = await noteExists(filePath);
  if (!existed) return { finalPath: filePath, mode: 'create', existed: false };
  if (strategy === 'overwrite') return { finalPath: filePath, mode: 'overwrite', existed: true };
  if (strategy === 'append')    return { finalPath: filePath, mode: 'append', existed: true };
  if (strategy === 'version') {
    const parsed = path.parse(filePath);
    for (let i = 2; i < 100; i++) {
      const candidate = `${parsed.dir}/${parsed.name}-${i}${parsed.ext}`;
      if (!(await noteExists(candidate))) {
        return { finalPath: candidate, mode: 'create', existed: true };
      }
    }
    throw new Error('Trop de versions du même fichier (>100), abandon.');
  }
  const e = new Error(`Le fichier existe déjà : ${filePath}. Utilisez conflict_strategy: 'overwrite' | 'append' | 'version', ou update_satellite.`);
  e.code = 'EEXIST';
  throw e;
}

const VERSION = '12.0.0';
const server = new McpServer({ name: 'galactic-brain', version: VERSION },
  { capabilities: { tools: {} } });

// ─────────────── READ TOOLS ───────────────

server.registerTool('user_summary', {
  title: 'User profile overview',
  description: 'CHEAP. Always call this FIRST. ~50 tokens.',
  inputSchema: {},
}, async () => {
  const data = await loadData();
  const u = data.user_summary;
  return { content: [{ type: 'text', text: `# ${data.github_username}
${u.total_repos} repos · ${u.total_stars}⭐ · top: **${u.most_used_language}** · most active: **${u.most_active_repo}**
${u.languages_count} languages · synced ${new Date(data.generated_at).toLocaleDateString('fr-FR')}` }] };
});

server.registerTool('list_repos', {
  title: 'List repos (compact)',
  description: 'One-liner per repo.',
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
  title: 'Get repo summary',
  description: 'Metrics + stack + recent commits ONLY.',
  inputSchema: { name: z.string() },
}, async (args) => {
  const { repo } = await resolveRepo(args.name);
  const note = await readNote(repo.note_path);
  const sections = note ? splitNote(note) : [];
  const wanted = sections.filter(s => /Métriques|Stack technique|Timeline/.test(s.heading));
  const compact = wanted.map(s => `## ${s.heading}\n${s.body.slice(0, 500)}`).join('\n\n');
  return { content: [{ type: 'text', text:
    `# ${repo.name}\n${repo.description}\n${repo.language ? `Language: ${repo.language}` : ''} · ⭐${repo.stars}\n\n${compact || 'No detailed note yet.'}` }] };
});

server.registerTool('get_repo_section', {
  title: 'Read ONE section of a repo note',
  description: 'Returns only the requested section.',
  inputSchema: { name: z.string(), section: z.string() },
}, async (args) => {
  const { repo } = await resolveRepo(args.name);
  const note = await readNote(repo.note_path);
  if (!note) return { content: [{ type: 'text', text: `❌ Note non trouvée pour ${repo.name}.` }], isError: true };
  const sections = splitNote(note);
  const q = args.section.toLowerCase();
  const matches = sections.filter(s => s.heading.toLowerCase().includes(q));
  if (matches.length === 0) {
    return { content: [{ type: 'text', text: `Section "${args.section}" non trouvée. Disponibles: ${sections.map(s => `"${s.heading}"`).join(', ')}` }] };
  }
  const text = matches.map(s => `## ${s.heading}\n\n${s.body}`).join('\n\n---\n\n');
  return { content: [{ type: 'text', text: text.slice(0, 4000) }] };
});

server.registerTool('get_repo_full', {
  title: 'Read entire repo note',
  description: 'EXPENSIVE in tokens.',
  inputSchema: { name: z.string() },
}, async (args) => {
  const { repo } = await resolveRepo(args.name);
  const note = await readNote(repo.note_path);
  return { content: [{ type: 'text', text: note ?? '❌ Note non disponible.' }] };
});

server.registerTool('search_brain', {
  title: 'Smart search across all notes',
  description: 'TF-IDF ranked search.',
  inputSchema: { query: z.string(), limit: z.number().int().min(1).max(10).optional() },
}, async (args) => {
  const results = await smartSearch(args.query, args.limit ?? 5);
  if (results.length === 0) return { content: [{ type: 'text', text: `Aucun résultat pour "${args.query}"` }] };
  const lines = results.map((r, i) =>
    `### ${i + 1}. **${r.repo}** > ${r.section} _(score ${r.score})_\n> ${r.excerpt}\n_path: ${r.notePath}_`
  );
  return { content: [{ type: 'text', text: `${results.length} matches:\n\n${lines.join('\n\n')}` }] };
});

server.registerTool('get_stack', {
  title: 'Tech stack breakdown',
  description: "Tech stack by category. ~200 tokens.",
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
  description: 'Vault-relative paths only — absolute paths and `..` refused.',
  inputSchema: { path: z.string() },
}, async (args) => {
  try {
    const note = await readNote(args.path);
    if (!note) return { content: [{ type: 'text', text: `❌ Note "${args.path}" introuvable.` }], isError: true };
    return { content: [{ type: 'text', text: note.length > 8000 ? note.slice(0, 8000) + '\n\n_(truncated)_' : note }] };
  } catch (e) {
    return { content: [{ type: 'text', text: `❌ ${e.message}` }], isError: true };
  }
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
  if (active.length === 0) return { content: [{ type: 'text', text: `Aucun repo actif depuis ${days} jours.` }] };
  const lines = active.map(r => {
    const d = Math.floor((Date.now() - new Date(r.last_pushed).getTime()) / 86400000);
    return `- **${r.name}** [${r.language ?? '?'}] — il y a ${d}j`;
  });
  return { content: [{ type: 'text', text: `${active.length} repos actifs sur ${days}j:\n\n${lines.join('\n')}` }] };
});

server.registerTool('find_similar_repos', {
  title: 'Find repos similar to a given one',
  description: 'Repos sharing language or topics.',
  inputSchema: { name: z.string(), limit: z.number().int().min(1).max(10).optional() },
}, async (args) => {
  const { repo: target } = await resolveRepo(args.name);
  const data = await loadData();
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
  if (scored.length === 0) return { content: [{ type: 'text', text: `Aucun repo similaire à "${args.name}".` }] };
  const lines = scored.map(({ r, score }) => {
    const shared = r.topics.filter(t => targetTopics.has(t));
    return `- **${r.name}** _(score ${score})_ — ${r.language ?? '?'} ${shared.length ? `· shared: ${shared.join(',')}` : ''}`;
  });
  return { content: [{ type: 'text', text: `Repos similaires à **${target.name}**:\n\n${lines.join('\n')}` }] };
});

server.registerTool('compose_brief', {
  title: 'Compose a focused brief',
  description: 'Top-N hits par repo.',
  inputSchema: {
    subject: z.string(),
    max_repos: z.number().int().min(1).max(8).optional(),
    hits_per_repo: z.number().int().min(1).max(3).optional(),
  },
}, async (args) => {
  const max = args.max_repos ?? 4;
  const perRepo = args.hits_per_repo ?? 2;
  const results = await smartSearch(args.subject, max * 5);
  if (results.length === 0) return { content: [{ type: 'text', text: `Pas de matériel sur "${args.subject}".` }] };
  const byRepo = new Map();
  for (const r of results) {
    if (!byRepo.has(r.repo)) byRepo.set(r.repo, []);
    if (byRepo.get(r.repo).length < perRepo) byRepo.get(r.repo).push(r);
  }
  const top = Array.from(byRepo.entries()).slice(0, max);
  const lines = [`# Brief: ${args.subject}\n`];
  for (const [repo, hits] of top) {
    lines.push(`## ${repo}`);
    for (const h of hits) {
      lines.push(`### ${h.section} _(score ${h.score})_`);
      lines.push(`> ${h.excerpt}`);
    }
    lines.push('');
  }
  lines.push(`_${results.length} matches across ${byRepo.size} repos._`);
  return { content: [{ type: 'text', text: lines.join('\n') }] };
});

// ─────────────── WRITE TOOLS ───────────────

server.registerTool('add_improvement', {
  title: 'Add an improvement',
  description: 'Append an actionable improvement.',
  inputSchema: {
    repo: z.string(), title: z.string(), rationale: z.string(),
    priority: z.enum(['critical', 'high', 'medium', 'low']),
    category: z.enum(['perf', 'security', 'ux', 'code-quality', 'testing', 'docs', 'feature', 'bug', 'devops', 'architecture']),
    effort: z.enum(['<1h', '1-4h', '1d', '2-3d', '1w']).optional(),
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

| Statut | Priorité | Catégorie | Effort | Titre | Rationale | Ajoutée le |
|--------|----------|-----------|--------|-------|-----------|------------|
`;
  }
  const effort = args.effort ?? '1d';
  const row = `| [ ] | ${args.priority} | ${args.category} | ${effort} | ${escapeMd(args.title)} | ${escapeMd(args.rationale)} | ${todayDate()} |`;
  await writeNote(filePath, existing + row + '\n');
  return { content: [{ type: 'text', text: `✓ Amélioration ajoutée à ${filePath}` }] };
});

server.registerTool('check_improvement', {
  title: 'Mark an improvement as done',
  description: 'Find by partial title match and mark [x].',
  inputSchema: { repo: z.string(), title_match: z.string(), resolution: z.string().optional() },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const filePath = `${settings.improvementsFolder}/${repo.name}.md`;
  const existing = await readNote(filePath);
  if (!existing) return { content: [{ type: 'text', text: `❌ Pas d'améliorations pour ${repo.name}.` }], isError: true };
  const lines = existing.split('\n');
  let matchIdx = -1;
  const needle = args.title_match.toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('| [ ]') && !line.startsWith('| [x]')) continue;
    if (line.toLowerCase().includes(needle)) { matchIdx = i; break; }
  }
  if (matchIdx < 0) return { content: [{ type: 'text', text: `❌ Aucune amélioration ne contient "${args.title_match}".` }], isError: true };
  lines[matchIdx] = lines[matchIdx].replace('| [ ] |', '| [x] |');
  if (args.resolution) lines[matchIdx] += ` <!-- ${todayDate()}: ${escapeMd(args.resolution)} -->`;
  await writeNote(filePath, lines.join('\n'));
  return { content: [{ type: 'text', text: `✓ Coché : ${args.title_match}` }] };
});

server.registerTool('list_improvements', {
  title: 'List improvements',
  description: 'Read the improvements file.',
  inputSchema: { repo: z.string(), only_open: z.boolean().optional() },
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
  return { content: [{ type: 'text', text:
    `# Améliorations ${repo.name}\n\n${open} ouverte(s) · ${done} faite(s)\n\n` +
    `| Statut | Priorité | Catégorie | Effort | Titre | Rationale | Ajoutée le |\n` +
    `|--------|----------|-----------|--------|-------|-----------|------------|\n` +
    rows.join('\n') }] };
});

server.registerTool('delete_improvement', {
  title: 'Remove an improvement',
  description: 'Permanently removes a row by partial title match.',
  inputSchema: { repo: z.string(), title_match: z.string() },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const filePath = `${settings.improvementsFolder}/${repo.name}.md`;
  const existing = await readNote(filePath);
  if (!existing) return { content: [{ type: 'text', text: `❌ Pas d'améliorations pour ${repo.name}.` }], isError: true };
  const lines = existing.split('\n');
  const needle = args.title_match.toLowerCase();
  const before = lines.length;
  const filtered = lines.filter(l => {
    const isRow = l.startsWith('| [ ]') || l.startsWith('| [x]');
    return !(isRow && l.toLowerCase().includes(needle));
  });
  const removed = before - filtered.length;
  if (removed === 0) return { content: [{ type: 'text', text: `❌ Aucune ligne ne contient "${args.title_match}".` }], isError: true };
  await writeNote(filePath, filtered.join('\n'));
  return { content: [{ type: 'text', text: `✓ ${removed} ligne(s) supprimée(s) du backlog ${repo.name}` }] };
});

server.registerTool('add_conversation', {
  title: 'Persist a conversation insight',
  description: 'Saves a Q/A insight as a satellite note.',
  inputSchema: {
    repo: z.string(), title: z.string(), summary: z.string(),
    body: z.string().optional(), tags: z.array(z.string()).optional(),
    conflict_strategy: z.enum(['error', 'overwrite', 'append', 'version']).optional(),
  },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const filePath = `${settings.claudeFolder}/${repo.name}/${todayDate()}-${slug(args.title)}.md`;
  const tags = (args.tags ?? []).concat(['claude', 'conversation', `repo/${repo.name}`]);
  const newContent = buildFrontmatter({
    parent_repo: repo.name, kind: 'conversation', created: nowIso(), tags,
  }) + `\n# 💬 ${args.title}\n\n> ${escapeMd(args.summary)}\n\n${args.body ?? ''}\n`;
  try {
    const { finalPath, mode } = await resolveWriteConflict(filePath, args.conflict_strategy ?? 'error');
    if (mode === 'append') {
      const prev = (await readNote(finalPath)) ?? '';
      await writeNote(finalPath, prev + `\n\n---\n\n## Update ${nowIso()}\n\n> ${escapeMd(args.summary)}\n\n${args.body ?? ''}\n`);
    } else {
      await writeNote(finalPath, newContent);
    }
    return { content: [{ type: 'text', text: `✓ Conversation persistée : ${finalPath}` }] };
  } catch (e) {
    return { content: [{ type: 'text', text: `❌ ${e.message}` }], isError: true };
  }
});

server.registerTool('add_reflection', {
  title: 'Save a strategic reflection',
  description: 'Deep insights about architecture, design.',
  inputSchema: {
    repo: z.string(), title: z.string(), insight: z.string(),
    implications: z.array(z.string()).optional(),
    conflict_strategy: z.enum(['error', 'overwrite', 'append', 'version']).optional(),
  },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const filePath = `${settings.claudeFolder}/${repo.name}/${todayDate()}-reflection-${slug(args.title)}.md`;
  const impl = (args.implications ?? []).map(i => `- ${i}`).join('\n');
  const newContent = buildFrontmatter({
    parent_repo: repo.name, kind: 'reflection', created: nowIso(),
    tags: ['claude', 'reflection', 'architecture', `repo/${repo.name}`],
  }) + `\n# 🧠 ${args.title}\n\n${args.insight}\n\n${impl ? `## Implications\n\n${impl}\n` : ''}`;
  try {
    const { finalPath, mode } = await resolveWriteConflict(filePath, args.conflict_strategy ?? 'error');
    if (mode === 'append') {
      const prev = (await readNote(finalPath)) ?? '';
      await writeNote(finalPath, prev + `\n\n---\n\n## Update ${nowIso()}\n\n${args.insight}\n${impl ? `\n${impl}\n` : ''}`);
    } else {
      await writeNote(finalPath, newContent);
    }
    return { content: [{ type: 'text', text: `✓ Réflexion enregistrée : ${finalPath}` }] };
  } catch (e) {
    return { content: [{ type: 'text', text: `❌ ${e.message}` }], isError: true };
  }
});

server.registerTool('save_session', {
  title: 'Save the current session',
  description: 'CALL ONLY when user explicitly asks.',
  inputSchema: {
    repo: z.string(),
    actions: z.array(z.string()),
    remarks: z.array(z.string()).optional(),
    improvements: z.array(z.string()).optional(),
  },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const filePath = `Projets/${repo.name}/Suivi.md`;
  const existing = (await readNote(filePath)) ?? `---
parent_repo: ${repo.name}
kind: session_log
---

`;
  let insertAt = 0;
  const fmEnd = existing.indexOf('\n---\n', 4);
  if (existing.startsWith('---\n') && fmEnd > 0) insertAt = fmEnd + 5;
  const session = `## Session du ${todayDate()} — ${nowIso().slice(11, 16)}

### 🔹 Actions / décisions
${args.actions.map(a => `- ${a}`).join('\n')}

${args.remarks?.length ? `### 🔹 Remarques & blocages\n${args.remarks.map(r => `- ${r}`).join('\n')}\n\n` : ''}${args.improvements?.length ? `### 🔹 Améliorations potentielles\n${args.improvements.map(i => `- ${i}`).join('\n')}\n\n` : ''}---

`;
  const newContent = existing.slice(0, insertAt) + session + existing.slice(insertAt);
  await writeNote(filePath, newContent);
  let satellite = `${settings.claudeFolder}/${repo.name}/${todayDate()}-session.md`;
  const { finalPath } = await resolveWriteConflict(satellite, 'version');
  satellite = finalPath;
  await writeNote(satellite, buildFrontmatter({
    parent_repo: repo.name, kind: 'session', created: nowIso(), mirror_of: filePath,
  }) + '\n' + session);
  return { content: [{ type: 'text', text: `✓ Session sauvegardée\n  → ${filePath}\n  → ${satellite}` }] };
});

server.registerTool('create_satellite_note', {
  title: 'Create an arbitrary satellite note',
  description: 'Generic write.',
  inputSchema: {
    repo: z.string(), title: z.string(), content: z.string(),
    kind: z.string().optional(),
    tags: z.array(z.string()).optional(),
    conflict_strategy: z.enum(['error', 'overwrite', 'append', 'version']).optional(),
  },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const kind = args.kind ?? 'note';
  const filePath = `${settings.claudeFolder}/${repo.name}/${todayDate()}-${kind}-${slug(args.title)}.md`;
  const tags = (args.tags ?? []).concat(['claude', kind, `repo/${repo.name}`]);
  const fullContent = buildFrontmatter({
    parent_repo: repo.name, kind, created: nowIso(), tags,
  }) + `\n# ${args.title}\n\n${args.content}\n`;
  try {
    const { finalPath } = await resolveWriteConflict(filePath, args.conflict_strategy ?? 'error');
    await writeNote(finalPath, fullContent);
    return { content: [{ type: 'text', text: `✓ Note satellite créée : ${finalPath}` }] };
  } catch (e) {
    return { content: [{ type: 'text', text: `❌ ${e.message}` }], isError: true };
  }
});

server.registerTool('update_satellite', {
  title: 'Update an existing satellite',
  description: 'Replace body of existing satellite.',
  inputSchema: {
    path: z.string().optional(),
    repo: z.string().optional(),
    slug: z.string().optional(),
    title: z.string().optional(),
    content: z.string(),
    add_tags: z.array(z.string()).optional(),
  },
}, async (args) => {
  let target = args.path;
  if (!target) {
    if (!args.repo || !args.slug) return { content: [{ type: 'text', text: '❌ Fournir soit `path`, soit (`repo` + `slug`).' }], isError: true };
    const { repo, settings } = await resolveRepo(args.repo);
    const dir = `${settings.claudeFolder}/${repo.name}`;
    let files = [];
    try { files = await fs.readdir(safeVaultPath(dir)); }
    catch { return { content: [{ type: 'text', text: `❌ Pas de dossier satellite pour ${repo.name}.` }], isError: true }; }
    const needle = args.slug.toLowerCase();
    const matches = files.filter(f => f.endsWith('.md') && f.toLowerCase().includes(needle));
    if (matches.length === 0) return { content: [{ type: 'text', text: `❌ Aucun satellite ne matche "${args.slug}".\nFichiers : ${files.join(', ')}` }], isError: true };
    if (matches.length > 1) return { content: [{ type: 'text', text: `❌ ${matches.length} candidats — précisez :\n${matches.map(m => '  - ' + m).join('\n')}` }], isError: true };
    target = `${dir}/${matches[0]}`;
  }
  const existing = await readNote(target);
  if (existing == null) return { content: [{ type: 'text', text: `❌ "${target}" n'existe pas.` }], isError: true };
  const { fm } = parseFrontmatter(existing);
  fm.last_updated = nowIso();
  if (args.add_tags?.length) {
    const tags = Array.isArray(fm.tags) ? fm.tags : (fm.tags ? [fm.tags] : []);
    for (const t of args.add_tags) if (!tags.includes(t)) tags.push(t);
    fm.tags = tags;
  }
  const heading = args.title ? `# ${args.title}` : '';
  const newContent = buildFrontmatter(fm) + (heading ? '\n' + heading + '\n\n' : '\n') + args.content + '\n';
  await writeNote(target, newContent);
  return { content: [{ type: 'text', text: `✓ Satellite mis à jour : ${target}` }] };
});

server.registerTool('delete_satellite', {
  title: 'Delete a Claude satellite note',
  description: 'SAFETY: only deletes inside _claude/.',
  inputSchema: {
    path: z.string().optional(),
    repo: z.string().optional(),
    slug: z.string().optional(),
    confirm: z.boolean().optional(),
  },
}, async (args) => {
  let target = args.path;
  if (!target) {
    if (!args.repo || !args.slug) return { content: [{ type: 'text', text: '❌ Fournir soit `path`, soit (`repo` + `slug`).' }], isError: true };
    const { repo, settings } = await resolveRepo(args.repo);
    const dir = `${settings.claudeFolder}/${repo.name}`;
    let files = [];
    try { files = await fs.readdir(safeVaultPath(dir)); }
    catch { return { content: [{ type: 'text', text: `❌ Pas de dossier satellite pour ${repo.name}.` }], isError: true }; }
    const needle = args.slug.toLowerCase();
    const matches = files.filter(f => f.endsWith('.md') && f.toLowerCase().includes(needle));
    if (matches.length === 0) return { content: [{ type: 'text', text: `❌ Aucun satellite ne matche "${args.slug}".\nFichiers : ${files.join(', ')}` }], isError: true };
    if (matches.length > 1) return { content: [{ type: 'text', text: `❌ ${matches.length} candidats — préciser :\n${matches.map(m => '  - ' + m).join('\n')}` }], isError: true };
    target = `${dir}/${matches[0]}`;
  }
  const norm = target.replace(/\\/g, '/');
  if (!norm.includes('/_claude/') && !norm.includes('GalacticBrain/_claude')) {
    return { content: [{ type: 'text', text: `❌ Refusé : delete_satellite ne supprime QUE des fichiers sous _claude/. Reçu : ${target}` }], isError: true };
  }
  if (!(await noteExists(target))) return { content: [{ type: 'text', text: `❌ "${target}" n'existe pas.` }], isError: true };
  if (args.confirm !== true) {
    return { content: [{ type: 'text', text: `⚠️ DRY-RUN : prêt à supprimer\n  ${target}\n\nRappeler avec confirm=true pour exécuter.` }] };
  }
  await deleteFile(target);
  return { content: [{ type: 'text', text: `🗑 Satellite supprimé : ${target}` }] };
});

server.registerTool('list_satellites', {
  title: 'List Claude satellite notes',
  description: 'With date, kind, size. Filter by kind.',
  inputSchema: {
    repo: z.string(),
    kind: z.string().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const dir = `${settings.claudeFolder}/${repo.name}`;
  let entries = [];
  try {
    const files = (await fs.readdir(safeVaultPath(dir))).filter(f => f.endsWith('.md'));
    for (const f of files) {
      const rel = `${dir}/${f}`;
      const content = await readNote(rel);
      if (!content) continue;
      const { fm } = parseFrontmatter(content);
      const stat = await fs.stat(safeVaultPath(rel));
      entries.push({
        file: f, path: rel, kind: fm.kind ?? 'note',
        created: fm.created ?? null, bytes: stat.size,
      });
    }
  } catch {
    return { content: [{ type: 'text', text: `Aucun satellite Claude pour ${repo.name}.` }] };
  }
  if (entries.length === 0) return { content: [{ type: 'text', text: `Aucun satellite Claude pour ${repo.name}.` }] };
  if (args.kind) entries = entries.filter(e => e.kind === args.kind);
  entries.sort((a, b) => (b.created ?? '').localeCompare(a.created ?? ''));
  const limited = entries.slice(0, args.limit ?? 20);
  const lines = limited.map(e => {
    const date = e.created?.slice(0, 10) ?? '?';
    const kb = (e.bytes / 1024).toFixed(1);
    return `- \`${e.file.replace(/\.md$/, '')}\`\n    ${date} · **${e.kind}** · ${kb} KB`;
  });
  const filterNote = args.kind ? ` (kind=${args.kind})` : '';
  return { content: [{ type: 'text', text: `# ${entries.length} satellite(s) pour ${repo.name}${filterNote}\n\n${lines.join('\n')}\n\nFolder: ${dir}/` }] };
});

server.registerTool('vault_stats', {
  title: 'Stats across the brain',
  description: 'Counts by kind, total size, recent activity.',
  inputSchema: {},
}, async () => {
  const data = await loadData();
  const claudeBase = 'GalacticBrain/_claude';
  let totalSatellites = 0, totalBytes = 0;
  const byKind = {}, byRepo = {};
  let latestCreated = '';
  try {
    const dirs = await fs.readdir(safeVaultPath(claudeBase));
    for (const sub of dirs) {
      const subRel = `${claudeBase}/${sub}`;
      const stat = await fs.stat(safeVaultPath(subRel)).catch(() => null);
      if (!stat?.isDirectory()) continue;
      const files = (await fs.readdir(safeVaultPath(subRel)).catch(() => [])).filter(f => f.endsWith('.md'));
      for (const f of files) {
        const rel = `${subRel}/${f}`;
        const content = await readNote(rel);
        if (!content) continue;
        const { fm } = parseFrontmatter(content);
        const fst = await fs.stat(safeVaultPath(rel));
        totalSatellites++;
        totalBytes += fst.size;
        byKind[fm.kind ?? 'note'] = (byKind[fm.kind ?? 'note'] ?? 0) + 1;
        byRepo[sub] = (byRepo[sub] ?? 0) + 1;
        if (fm.created && fm.created > latestCreated) latestCreated = fm.created;
      }
    }
  } catch {}
  const kindLines = Object.entries(byKind).sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `  - ${k} : ${n}`).join('\n');
  const topRepos = Object.entries(byRepo).sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([r, n]) => `  - ${r} : ${n}`).join('\n');
  return { content: [{ type: 'text', text:
`# 🌌 Vault stats

**Repos indexés** : ${data.repos.length}
**Satellites Claude** : ${totalSatellites}  (${(totalBytes / 1024).toFixed(1)} KB)
**Dernière activité** : ${latestCreated || 'jamais'}

## Par kind
${kindLines || '  (aucun)'}

## Top repos par nombre de satellites
${topRepos || '  (aucun)'}
` }] };
});

server.registerTool('find_duplicates', {
  title: 'Find satellites that look like duplicates',
  description: 'Same kind + same date = likely duplicates.',
  inputSchema: { repo: z.string().optional() },
}, async (args) => {
  const claudeBase = 'GalacticBrain/_claude';
  let dirs;
  try { dirs = await fs.readdir(safeVaultPath(claudeBase)); }
  catch { return { content: [{ type: 'text', text: 'Aucun dossier _claude/ trouvé.' }] }; }
  if (args.repo) dirs = dirs.filter(d => d === args.repo);
  const groups = new Map();
  for (const sub of dirs) {
    const subRel = `${claudeBase}/${sub}`;
    const stat = await fs.stat(safeVaultPath(subRel)).catch(() => null);
    if (!stat?.isDirectory()) continue;
    const files = (await fs.readdir(safeVaultPath(subRel)).catch(() => [])).filter(f => f.endsWith('.md'));
    for (const f of files) {
      const content = await readNote(`${subRel}/${f}`);
      if (!content) continue;
      const { fm } = parseFrontmatter(content);
      const date = (fm.created ?? '').slice(0, 10);
      const key = `${sub}|${date}|${fm.kind ?? 'note'}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(`${subRel}/${f}`);
    }
  }
  const dupes = [...groups.entries()].filter(([_, v]) => v.length > 1);
  if (dupes.length === 0) return { content: [{ type: 'text', text: '✓ Aucun doublon détecté.' }] };
  const lines = dupes.map(([key, files]) => {
    const [repo, date, kind] = key.split('|');
    return `### ${repo} · ${date} · ${kind} (${files.length} fichiers)\n${files.map(f => '  - ' + f).join('\n')}`;
  });
  return { content: [{ type: 'text', text: `# Doublons probables\n\n${lines.join('\n\n')}\n\n_Utilise \`delete_satellite\` pour nettoyer._` }] };
});

// ═════════════════════════════════════════════════════════════════════
// ═══════════════ INTELLIGENCE LAYER v5 — "Monstre" ═══════════════════
// ═════════════════════════════════════════════════════════════════════

// Pondérations sémantiques pour scoring
const PRIORITY_WEIGHT = { critical: 100, high: 50, medium: 20, low: 5 };
const CATEGORY_WEIGHT = {
  security: 1.5, bug: 1.4, perf: 1.2, architecture: 1.15,
  testing: 1.1, 'code-quality': 1.0, devops: 1.0,
  feature: 0.9, ux: 0.85, docs: 0.6,
};
const EFFORT_HOURS = { '<1h': 0.5, '1-4h': 2.5, '1d': 8, '2-3d': 20, '1w': 40 };

function parseImprovementRow(line) {
  // | [ ] | priority | category | effort | title | rationale | date |
  const m = line.match(/^\|\s*\[(.)\]\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/);
  if (!m) return null;
  return {
    done: m[1] === 'x',
    priority: m[2].trim(),
    category: m[3].trim(),
    effort: m[4].trim(),
    title: m[5].trim(),
    rationale: m[6].trim(),
    date: m[7].trim(),
  };
}

async function listImprovementsFolder() {
  const folder = 'GalacticBrain/_improvements';
  try {
    const files = (await fs.readdir(safeVaultPath(folder))).filter(f => f.endsWith('.md'));
    const all = [];
    for (const f of files) {
      const content = await readNote(`${folder}/${f}`);
      if (!content) continue;
      const repoName = f.replace(/\.md$/, '');
      for (const line of content.split('\n')) {
        const row = parseImprovementRow(line);
        if (row) all.push({ ...row, repo: repoName });
      }
    }
    return all;
  } catch { return []; }
}

async function listAllSatellites() {
  const claudeBase = 'GalacticBrain/_claude';
  const out = [];
  try {
    const dirs = await fs.readdir(safeVaultPath(claudeBase));
    for (const sub of dirs) {
      const subRel = `${claudeBase}/${sub}`;
      const stat = await fs.stat(safeVaultPath(subRel)).catch(() => null);
      if (!stat?.isDirectory()) continue;
      const files = (await fs.readdir(safeVaultPath(subRel)).catch(() => [])).filter(f => f.endsWith('.md'));
      for (const f of files) {
        const rel = `${subRel}/${f}`;
        const content = await readNote(rel);
        if (!content) continue;
        const { fm, body } = parseFrontmatter(content);
        const fst = await fs.stat(safeVaultPath(rel));
        out.push({ repo: sub, path: rel, fm, body, size: fst.size, mtime: fst.mtimeMs });
      }
    }
  } catch {}
  return out;
}

// Tool 23: prioritize — across-repo backlog ranking
server.registerTool('prioritize', {
  title: 'Cross-repo improvement priority queue',
  description: "Renvoie le top N d'améliorations ouvertes à travers TOUS les repos, classées par score = (priorité × catégorie) / coût. La réponse est ce que Claude devrait pousser à faire en premier. ~250 tokens.",
  inputSchema: {
    limit: z.number().int().min(1).max(20).optional(),
    min_priority: z.enum(['critical', 'high', 'medium', 'low']).optional(),
  },
}, async (args) => {
  const all = await cachedImprovements();
  const open = all.filter(i => !i.done);
  if (open.length === 0) return { content: [{ type: 'text', text: '✓ Aucun item ouvert dans le backlog cross-repo.' }] };
  const minIdx = ['critical', 'high', 'medium', 'low'].indexOf(args.min_priority ?? 'low');
  const filtered = open.filter(i => ['critical', 'high', 'medium', 'low'].indexOf(i.priority) <= minIdx);
  const scored = filtered.map(i => {
    const pw = PRIORITY_WEIGHT[i.priority] ?? 1;
    const cw = CATEGORY_WEIGHT[i.category] ?? 1;
    const eh = EFFORT_HOURS[i.effort] ?? 8;
    const score = (pw * cw) / eh;
    return { ...i, score: Math.round(score * 100) / 100 };
  }).sort((a, b) => b.score - a.score).slice(0, args.limit ?? 10);
  const lines = scored.map((i, n) =>
    `**${n + 1}. ${i.repo}** · _${i.priority}/${i.category}/${i.effort}_ · score ${i.score}\n   ${i.title}\n   _${i.rationale.slice(0, 140)}${i.rationale.length > 140 ? '…' : ''}_`
  );
  return { content: [{ type: 'text', text:
    `# 🎯 Top ${scored.length} priorités (cross-repo)\n\n${lines.join('\n\n')}\n\n_Formule : (priorité × catégorie) / heures-effort. Sécurité/perf/bug pondérés à la hausse, docs/ux à la baisse._`,
  }] };
});

// Tool 24: repo_health — score 0-100 par repo
server.registerTool('repo_health', {
  title: 'Repo health score (0-100)',
  description: 'Score composite : récence d\'activité + ratio improvements résolues + satellites + age du repo. Renvoie un classement de tous les repos.',
  inputSchema: { name: z.string().optional() },
}, async (args) => {
  const data = await loadData();
  const allImp = await cachedImprovements();
  const sats = await cachedSatellites();
  const now = Date.now();
  let repos = data.repos;
  if (args.name) repos = repos.filter(r => r.name.toLowerCase() === args.name.toLowerCase());
  const scored = repos.map(r => {
    const daysSincePush = (now - new Date(r.last_pushed).getTime()) / 86400000;
    const recencyScore = Math.max(0, 30 - daysSincePush) / 30 * 30;
    const imp = allImp.filter(i => i.repo === r.name);
    const open = imp.filter(i => !i.done).length;
    const done = imp.filter(i => i.done).length;
    const total = open + done;
    const resolveRatio = total > 0 ? done / total : 0.5;
    const resolveScore = resolveRatio * 25;
    const openPenalty = Math.min(open * 2, 20);
    const satCount = sats.filter(s => s.repo === r.name).length;
    const satScore = Math.min(satCount * 5, 20);
    const docScore = (r.description ? 5 : 0);
    const score = Math.max(0, Math.min(100, Math.round(recencyScore + resolveScore - openPenalty + satScore + docScore)));
    let badge = '🟢'; if (score < 70) badge = '🟡'; if (score < 40) badge = '🔴';
    return { name: r.name, score, badge, daysSincePush: Math.round(daysSincePush), open, done, sats: satCount };
  }).sort((a, b) => b.score - a.score);
  const lines = scored.map(s =>
    `${s.badge} **${s.name}** : ${s.score}/100 · push ${s.daysSincePush}j · open ${s.open} · done ${s.done} · sats ${s.sats}`
  );
  return { content: [{ type: 'text', text:
    `# 🩺 Health repos\n\n${lines.join('\n')}\n\n_recency(30) + résolution(25) - openPenalty + satellites(20) + doc(5)_`,
  }] };
});

// Tool 25: cross_repo_insights — détection de patterns
server.registerTool('cross_repo_insights', {
  title: 'Patterns transverses détectés',
  description: 'Identifie les patterns qui touchent plusieurs repos : sans tests, sans CI, sans satellites, stagnants, gros dans le vault, etc. Utile pour planifier des sprints de fond.',
  inputSchema: {},
}, async () => {
  const data = await loadData();
  const sats = await cachedSatellites();
  const allImp = await cachedImprovements();
  const now = Date.now();
  const noSats = data.repos.filter(r => !sats.find(s => s.repo === r.name));
  const stagnant = data.repos.filter(r => (now - new Date(r.last_pushed).getTime()) > 60 * 86400000);
  const noTests = allImp.filter(i => i.category === 'testing' && !i.done).map(i => i.repo);
  const noTestsSet = [...new Set(noTests)];
  const securityOpen = allImp.filter(i => i.category === 'security' && !i.done);
  const heavyRepos = data.repos.filter(r => r.id && r.note_path).slice(0, 0);
  // gros satellites
  const bigSats = sats.filter(s => s.size > 20000).map(s => `${s.repo}/${path.basename(s.path)} (${(s.size/1024).toFixed(0)}KB)`);
  const sections = [];
  if (noSats.length) sections.push(`## 🌑 Repos sans satellites (${noSats.length})\n${noSats.map(r => '- ' + r.name).join('\n')}`);
  if (stagnant.length) sections.push(`## 💤 Stagnants (>60j)\n${stagnant.map(r => '- ' + r.name).join('\n')}`);
  if (noTestsSet.length) sections.push(`## 🧪 Backlog testing ouvert\n${noTestsSet.map(r => '- ' + r).join('\n')}`);
  if (securityOpen.length) sections.push(`## 🔐 Sécurité ouverte (${securityOpen.length})\n${securityOpen.map(i => `- **${i.repo}** · ${i.title}`).join('\n')}`);
  if (bigSats.length) sections.push(`## 🐘 Satellites lourds (>20KB) — candidats consolidation\n${bigSats.map(s => '- ' + s).join('\n')}`);
  if (sections.length === 0) return { content: [{ type: 'text', text: '✓ Aucun pattern préoccupant détecté.' }] };
  return { content: [{ type: 'text', text: `# 🔭 Insights transverses\n\n${sections.join('\n\n')}` }] };
});

// Tool 26: daily_brief — composite cheap
server.registerTool('daily_brief', {
  title: 'État du brain en une commande',
  description: 'Composite cheap : vault stats + top 3 priorités + repos actifs 7j + alertes. À utiliser comme premier appel d\'une session. ~400 tokens.',
  inputSchema: {},
}, async () => {
  const data = await loadData();
  const sats = await cachedSatellites();
  const allImp = await cachedImprovements();
  const now = Date.now();
  const recent = data.repos.filter(r => (now - new Date(r.last_pushed).getTime()) < 7 * 86400000)
    .sort((a, b) => b.last_pushed.localeCompare(a.last_pushed));
  const open = allImp.filter(i => !i.done);
  const scored = open.map(i => ({
    ...i,
    score: (PRIORITY_WEIGHT[i.priority] ?? 1) * (CATEGORY_WEIGHT[i.category] ?? 1) / (EFFORT_HOURS[i.effort] ?? 8),
  })).sort((a, b) => b.score - a.score).slice(0, 3);
  const critical = open.filter(i => i.priority === 'critical' || (i.priority === 'high' && i.category === 'security'));
  const totalKB = sats.reduce((s, x) => s + x.size, 0) / 1024;
  return { content: [{ type: 'text', text:
    `# 🌅 Daily brief — ${todayDate()}\n\n` +
    `**Vault** : ${data.repos.length} repos · ${sats.length} satellites (${totalKB.toFixed(1)} KB) · ${open.length} improvements ouvertes\n\n` +
    `## 🎯 Top 3 à pousser\n${scored.map((i, n) => `${n + 1}. **${i.repo}** — ${i.title} _(${i.priority}/${i.category})_`).join('\n') || '_aucune_'}\n\n` +
    `## 🔥 Actif sur 7 jours (${recent.length})\n${recent.slice(0, 5).map(r => `- ${r.name} [${r.language ?? '?'}]`).join('\n') || '_silence radio_'}\n\n` +
    `## ⚠️ Alertes critiques (${critical.length})\n${critical.slice(0, 5).map(i => `- **${i.repo}** · ${i.title}`).join('\n') || '_clean_'}`,
  }] };
});

// Tool 27: link_satellites — similarité cross-repo
server.registerTool('link_satellites', {
  title: 'Trouver des satellites liés sémantiquement',
  description: "Cherche les satellites les plus proches d'un satellite source via tokens partagés. Utile pour relier des réflexions cross-repo.",
  inputSchema: {
    path: z.string().describe('Chemin vault-relatif du satellite source'),
    limit: z.number().int().min(1).max(10).optional(),
  },
}, async (args) => {
  const source = await readNote(args.path);
  if (!source) return { content: [{ type: 'text', text: `❌ Source ${args.path} introuvable.` }], isError: true };
  const sourceTokens = new Set(tokenize(source).filter(t => t.length > 3));
  const sats = await cachedSatellites();
  const scored = sats.filter(s => s.path !== args.path).map(s => {
    const tokens = new Set(tokenize(s.body).filter(t => t.length > 3));
    let shared = 0;
    for (const t of tokens) if (sourceTokens.has(t)) shared++;
    const score = shared / Math.max(1, Math.sqrt(tokens.size * sourceTokens.size));
    return { path: s.path, repo: s.repo, kind: s.fm.kind, title: (s.body.match(/^#\s+(.+)/m)?.[1] ?? path.basename(s.path)), score };
  }).filter(x => x.score > 0.05).sort((a, b) => b.score - a.score).slice(0, args.limit ?? 5);
  if (scored.length === 0) return { content: [{ type: 'text', text: 'Aucun lien sémantique significatif.' }] };
  const lines = scored.map(s => `- **${s.repo}** · _${s.kind ?? 'note'}_ · sim ${s.score.toFixed(2)}\n  ${s.title}\n  _${s.path}_`);
  return { content: [{ type: 'text', text: `# 🔗 Satellites liés à ${path.basename(args.path)}\n\n${lines.join('\n\n')}` }] };
});

// Tool 28: consolidation_audit — détection de slim-able
server.registerTool('consolidation_audit', {
  title: 'Audit de consolidation du vault',
  description: 'Détecte les satellites lourds, anciens, ou les backlogs avec >50% d\'items cochés (candidats au slim). Retourne un plan d\'action.',
  inputSchema: {},
}, async () => {
  const sats = await cachedSatellites();
  const now = Date.now();
  const heavy = sats.filter(s => s.size > 15000)
    .sort((a, b) => b.size - a.size)
    .map(s => `- **${s.repo}** · ${path.basename(s.path)} · ${(s.size / 1024).toFixed(1)} KB`);
  const stale = sats.filter(s => (now - s.mtime) > 30 * 86400000 && s.fm.kind !== 'reflection' && s.fm.kind !== 'index')
    .sort((a, b) => a.mtime - b.mtime)
    .slice(0, 10)
    .map(s => {
      const days = Math.floor((now - s.mtime) / 86400000);
      return `- **${s.repo}** · ${path.basename(s.path)} · ${days}j`;
    });
  // backlogs slim-ables
  const allImp = await cachedImprovements();
  const byRepo = {};
  for (const i of allImp) {
    if (!byRepo[i.repo]) byRepo[i.repo] = { open: 0, done: 0 };
    if (i.done) byRepo[i.repo].done++; else byRepo[i.repo].open++;
  }
  const slimmable = Object.entries(byRepo)
    .filter(([_, c]) => c.done > c.open && c.done >= 5)
    .map(([r, c]) => `- **${r}** · ${c.done} ✅ vs ${c.open} ⏸️ · candidat archivage`);
  const sections = [];
  if (heavy.length) sections.push(`## 🐘 Satellites lourds (>15KB)\n${heavy.join('\n')}`);
  if (stale.length) sections.push(`## 🕸️ Satellites anciens (>30j, non-reflection)\n${stale.join('\n')}`);
  if (slimmable.length) sections.push(`## ✂️ Backlogs slim-ables\n${slimmable.join('\n')}`);
  if (sections.length === 0) return { content: [{ type: 'text', text: '✓ Vault déjà propre.' }] };
  return { content: [{ type: 'text', text: `# 🧹 Audit consolidation\n\n${sections.join('\n\n')}\n\n_Pour agir : update_satellite (slim) ou delete_satellite (purge)._` }] };
});

// ═════════════════════════════════════════════════════════════════════
// ═══════════════ INTELLIGENCE LAYER v6 — "Predictive" ════════════════
// ═════════════════════════════════════════════════════════════════════

// Cache LRU pour les outils chers (réduit massivement les tokens en session)
const _toolCache = new Map();
const _CACHE_TTL = 60_000; // 60s
async function cached(key, fn) {
  const hit = _toolCache.get(key);
  if (hit && Date.now() - hit.t < _CACHE_TTL) return hit.v;
  const v = await fn();
  _toolCache.set(key, { t: Date.now(), v });
  if (_toolCache.size > 30) _toolCache.delete(_toolCache.keys().next().value);
  return v;
}

// Tool 29: pulse — état du brain en UNE ligne (~30 tokens)
server.registerTool('pulse', {
  title: 'État du brain en 1 ligne',
  description: 'ULTRA-CHEAP (~30 tokens). À appeler à chaque début de session AVANT user_summary si tu veux juste savoir si quelque chose bouge. Format : "X repos · Y open · Z crit · top: <repo>".',
  inputSchema: {},
}, async () => {
  return cached('pulse', async () => {
    const data = await loadData();
    const allImp = await cachedImprovements();
    const open = allImp.filter(i => !i.done);
    const crit = open.filter(i => i.priority === 'critical').length;
    const now = Date.now();
    const recent = data.repos.filter(r => (now - new Date(r.last_pushed).getTime()) < 7 * 86400000);
    const topRecent = recent.sort((a, b) => b.last_pushed.localeCompare(a.last_pushed))[0];
    return { content: [{ type: 'text', text:
      `${data.repos.length}r · ${open.length}o · ${crit}!! · 7j:${recent.length} · ${topRecent?.name ?? '—'}`,
    }] };
  });
});

// Tool 30: intent — devine ce que l'user veut faire MAINTENANT
server.registerTool('intent', {
  title: 'Prédire l\'intention courante',
  description: "Analyse l'activité récente (commits, satellites créés, improvements ouvertes, reflections) pour deviner sur quoi l'user veut bosser. Retourne 1-3 hypothèses scorées avec contexte minimal. ~150 tokens.",
  inputSchema: {
    horizon_days: z.number().int().min(1).max(30).optional(),
  },
}, async (args) => {
  return cached(`intent:${args.horizon_days ?? 7}`, async () => {
    const horizon = (args.horizon_days ?? 7) * 86400000;
    const now = Date.now();
    const data = await loadData();
    const sats = await cachedSatellites();
    const allImp = await cachedImprovements();
    // Signal 1 : repos avec activité git récente
    const gitActive = new Map();
    for (const r of data.repos) {
      const age = now - new Date(r.last_pushed).getTime();
      if (age < horizon) gitActive.set(r.name, 1 - age / horizon);
    }
    // Signal 2 : satellites créés récemment
    const satScore = new Map();
    for (const s of sats) {
      const age = now - s.mtime;
      if (age < horizon) satScore.set(s.repo, (satScore.get(s.repo) ?? 0) + (1 - age / horizon) * 0.7);
    }
    // Signal 3 : improvements ouvertes prioritaires
    const impScore = new Map();
    for (const i of allImp.filter(x => !x.done)) {
      const w = (PRIORITY_WEIGHT[i.priority] ?? 1) * (CATEGORY_WEIGHT[i.category] ?? 1) / 5000;
      impScore.set(i.repo, (impScore.get(i.repo) ?? 0) + w);
    }
    // Combine
    const combined = new Map();
    const allRepos = new Set([...gitActive.keys(), ...satScore.keys(), ...impScore.keys()]);
    for (const r of allRepos) {
      const score = (gitActive.get(r) ?? 0) * 3 + (satScore.get(r) ?? 0) * 2 + (impScore.get(r) ?? 0);
      combined.set(r, score);
    }
    const ranked = [...combined.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (ranked.length === 0) return { content: [{ type: 'text', text: 'Aucun signal récent. Demande à l\'user ce qu\'il veut faire.' }] };
    const lines = ranked.map(([repo, s], i) => {
      const reasons = [];
      if (gitActive.has(repo)) reasons.push('git récent');
      if (satScore.has(repo)) reasons.push('notes récentes');
      const imp = allImp.filter(x => !x.done && x.repo === repo);
      if (imp.length) {
        const top = imp.sort((a, b) => (PRIORITY_WEIGHT[b.priority] ?? 0) - (PRIORITY_WEIGHT[a.priority] ?? 0))[0];
        reasons.push(`${imp.length} open (top: ${top.title.slice(0, 60)})`);
      }
      return `${i + 1}. **${repo}** _(score ${s.toFixed(2)})_ — ${reasons.join(' · ')}`;
    });
    return { content: [{ type: 'text', text:
      `# 🔮 Intention probable\n\n${lines.join('\n')}\n\n_Pour creuser : \`get_repo_summary <name>\` ou \`list_improvements <name>\`._`,
    }] };
  });
});

// Tool 31: next_action — UNE action concrète à proposer maintenant
server.registerTool('next_action', {
  title: 'Proposer LA prochaine action',
  description: "Renvoie UNE seule action concrète et nommée, choisie par l'intersection de (intent × prioritize × repo_health). Le but : éviter que Claude demande \"par quoi tu veux commencer ?\". ~80 tokens.",
  inputSchema: {},
}, async () => {
  return cached('next_action', async () => {
    const horizon = 7 * 86400000;
    const now = Date.now();
    const data = await loadData();
    const sats = await cachedSatellites();
    const allImp = await cachedImprovements();
    // Repos avec activité (intent)
    const intentScore = {};
    for (const r of data.repos) {
      const age = now - new Date(r.last_pushed).getTime();
      if (age < horizon) intentScore[r.name] = 1 - age / horizon;
    }
    for (const s of sats) {
      const age = now - s.mtime;
      if (age < horizon) intentScore[s.repo] = (intentScore[s.repo] ?? 0) + (1 - age / horizon) * 0.5;
    }
    // Choisir l'improvement avec score le plus haut PARMI les repos in-intent (si possible)
    const open = allImp.filter(i => !i.done);
    const scored = open.map(i => {
      const pw = PRIORITY_WEIGHT[i.priority] ?? 1;
      const cw = CATEGORY_WEIGHT[i.category] ?? 1;
      const eh = EFFORT_HOURS[i.effort] ?? 8;
      const baseScore = (pw * cw) / eh;
      const intentBoost = 1 + (intentScore[i.repo] ?? 0) * 2;
      return { ...i, score: baseScore * intentBoost };
    }).sort((a, b) => b.score - a.score);
    if (scored.length === 0) {
      return { content: [{ type: 'text', text: 'Backlog vide. Suggestion : `cross_repo_insights` pour trouver des sprints de fond.' }] };
    }
    const pick = scored[0];
    return { content: [{ type: 'text', text:
      `🎯 **Prochaine action** (repo: **${pick.repo}**)\n\n${pick.title}\n\n` +
      `_${pick.priority}/${pick.category}/${pick.effort}_ · score ${pick.score.toFixed(2)}\n\n` +
      `**Pourquoi** : ${pick.rationale}\n\n` +
      `Dis "go" pour démarrer, ou \`list_improvements ${pick.repo}\` pour voir les alternatives.`,
    }] };
  });
});

// Tool 32: micro_search — search_brain mais avec excerpts ultra-courts (60 chars)
server.registerTool('micro_search', {
  title: 'Search ultra-frugal',
  description: 'Comme search_brain mais retourne uniquement le repo · section · score (PAS d\'extraits). ~10 tokens par hit. Utiliser pour scanner avant un appel cher.',
  inputSchema: {
    query: z.string(),
    limit: z.number().int().min(1).max(15).optional(),
  },
}, async (args) => {
  const results = await smartSearch(args.query, args.limit ?? 8);
  if (results.length === 0) return { content: [{ type: 'text', text: `∅ "${args.query}"` }] };
  const lines = results.map(r => `${r.repo}/${r.section} (${r.score})`);
  return { content: [{ type: 'text', text: lines.join('\n') }] };
});

// Tool 33: explain_score — pourquoi une priorité est haute/basse
server.registerTool('explain_score', {
  title: 'Décomposer un score de priorité',
  description: "Explique pourquoi une improvement a tel score : montre les coefficients priorité/catégorie/effort. Utile pour debugger les classements.",
  inputSchema: {
    repo: z.string(),
    title_match: z.string(),
  },
}, async (args) => {
  const all = await cachedImprovements();
  const needle = args.title_match.toLowerCase();
  const match = all.find(i => i.repo === args.repo && i.title.toLowerCase().includes(needle));
  if (!match) return { content: [{ type: 'text', text: `❌ "${args.title_match}" non trouvée dans ${args.repo}.` }], isError: true };
  const pw = PRIORITY_WEIGHT[match.priority] ?? 1;
  const cw = CATEGORY_WEIGHT[match.category] ?? 1;
  const eh = EFFORT_HOURS[match.effort] ?? 8;
  const score = (pw * cw) / eh;
  return { content: [{ type: 'text', text:
    `# ${match.title}\n\n` +
    `- Priorité **${match.priority}** → poids ${pw}\n` +
    `- Catégorie **${match.category}** → coef ${cw}\n` +
    `- Effort **${match.effort}** → ${eh}h\n\n` +
    `→ score = (${pw} × ${cw}) / ${eh} = **${score.toFixed(2)}**\n\n` +
    `${match.done ? '✅ Fait' : '⏸️ Ouverte'} · ajoutée ${match.date}`,
  }] };
});

// ═════════════════════════════════════════════════════════════════════
// ═══════════════ INTELLIGENCE LAYER v7 — "Persistent" ════════════════
// ═════════════════════════════════════════════════════════════════════

const PREFS_PATH = 'GalacticBrain/_prefs.json';
const HANDOFF_PATH = 'GalacticBrain/_handoff.json';

// ── Cache global v8 — TTL simple 15s, AUCUNE récursion ──
// BUG v8 corrigé en v11.1 : précédemment les wrappers s'appelaient eux-mêmes (sed accidentel).
let _satCache = null;   // { ts, data }
let _impCache = null;
const _CACHE_TTL_FS = 15000;
async function cachedSatellites() {
  const now = Date.now();
  if (_satCache && now - _satCache.ts < _CACHE_TTL_FS) return _satCache.data;
  const data = await listAllSatellites();
  _satCache = { ts: now, data };
  return data;
}
async function cachedImprovements() {
  const now = Date.now();
  if (_impCache && now - _impCache.ts < _CACHE_TTL_FS) return _impCache.data;
  const data = await listImprovementsFolder();
  _impCache = { ts: now, data };
  return data;
}
function _invalidateFsCache() { _satCache = null; _impCache = null; }

async function readJson(rel, fallback) {
  try {
    const raw = await fs.readFile(safeVaultPath(rel), 'utf-8');
    return JSON.parse(raw);
  } catch { return fallback; }
}
async function writeJson(rel, data) {
  await fs.writeFile(safeVaultPath(rel), JSON.stringify(data, null, 2), 'utf-8');
}

// Tool 34: quick_note — drop a thought without ceremony, auto-routed
server.registerTool('quick_note', {
  title: 'Capture rapide d\'une idée',
  description: "Drop une note SANS ceremony. Si tu mentionnes un nom de repo, elle est routée. Sinon elle va dans GalacticBrain/_inbox. ~20 tokens.",
  inputSchema: {
    text: z.string(),
    repo: z.string().optional(),
  },
}, async (args) => {
  const data = await loadData();
  let target = args.repo;
  if (!target) {
    const lc = args.text.toLowerCase();
    target = data.repos.find(r => lc.includes(r.name.toLowerCase()))?.name;
  }
  const today = todayDate();
  const slug2 = slug(args.text.slice(0, 40));
  if (target) {
    const repo = data.repos.find(r => r.name.toLowerCase() === target.toLowerCase());
    if (!repo) return { content: [{ type: 'text', text: `❌ Repo "${target}" non trouvé.` }], isError: true };
    const folder = path.dirname(repo.note_path).split(path.sep).join('/') + '/_claude/' + repo.name;
    await fs.mkdir(safeVaultPath(folder), { recursive: true });
    const filePath = `${folder}/${today}-note-${slug2}.md`;
    const body = `---\nparent_repo: ${repo.name}\nkind: note\ncreated: ${nowIso()}\n---\n\n${args.text}\n`;
    await writeNote(filePath, body);
    return { content: [{ type: 'text', text: `✓ → ${repo.name}/${slug2}` }] };
  }
  const folder = 'GalacticBrain/_inbox';
  await fs.mkdir(safeVaultPath(folder), { recursive: true });
  const filePath = `${folder}/${today}-${slug2}.md`;
  await writeNote(filePath, `# ${args.text.split('\n')[0].slice(0, 80)}\n\n${args.text}\n\n_captured ${nowIso()}_`);
  return { content: [{ type: 'text', text: `✓ → _inbox/${slug2}` }] };
});

// Tool 35: session_handoff — save state + auto-restore
server.registerTool('session_handoff', {
  title: 'Sauver/restaurer l\'état de session',
  description: "Sans args = lit le dernier handoff (cheap). Avec args = écrit un nouveau. À appeler à la fin d'une session avec ce qu'il reste à faire ; au début de la suivante pour reprendre le fil.",
  inputSchema: {
    save: z.object({
      context: z.string().describe('Sur quoi on bossait'),
      next: z.string().describe('Prochaine étape concrète'),
      repo: z.string().optional(),
    }).optional(),
  },
}, async (args) => {
  if (args.save) {
    await writeJson(HANDOFF_PATH, {
      ...args.save,
      saved_at: nowIso(),
    });
    return { content: [{ type: 'text', text: `✓ Handoff sauvegardé pour la prochaine session.` }] };
  }
  const prev = await readJson(HANDOFF_PATH, null);
  if (!prev) return { content: [{ type: 'text', text: '∅ Aucun handoff précédent.' }] };
  const ageH = Math.round((Date.now() - new Date(prev.saved_at).getTime()) / 3600000);
  return { content: [{ type: 'text', text:
    `# 🔁 Reprise (il y a ${ageH}h)\n\n` +
    `**Repo** : ${prev.repo ?? '—'}\n` +
    `**Contexte** : ${prev.context}\n` +
    `**Next** : ${prev.next}\n\n` +
    `_Pour effacer : session_handoff avec save vide._`,
  }] };
});

// Tool 36: pref — préférences persistantes
server.registerTool('pref', {
  title: 'Préférences utilisateur persistantes',
  description: "Get ou set une préférence. Sans args = liste. Le brain s'en sert pour adapter son comportement (langue, verbosité, repos favoris, etc.).",
  inputSchema: {
    key: z.string().optional(),
    value: z.string().optional(),
  },
}, async (args) => {
  const prefs = await readJson(PREFS_PATH, {});
  if (args.key && args.value !== undefined) {
    prefs[args.key] = args.value;
    await writeJson(PREFS_PATH, prefs);
    return { content: [{ type: 'text', text: `✓ ${args.key} = ${args.value}` }] };
  }
  if (args.key) {
    return { content: [{ type: 'text', text: prefs[args.key] !== undefined ? String(prefs[args.key]) : '∅' }] };
  }
  const keys = Object.keys(prefs);
  if (keys.length === 0) return { content: [{ type: 'text', text: '∅ aucune préférence' }] };
  return { content: [{ type: 'text', text: keys.map(k => `- ${k}: ${prefs[k]}`).join('\n') }] };
});

// Tool 37: since_last_visit — quoi de neuf depuis dernier appel à pulse/handoff
server.registerTool('since_last_visit', {
  title: 'Quoi de neuf depuis la dernière session',
  description: "Compare timestamps avec le dernier handoff et liste : commits récents, nouvelles improvements, nouveaux satellites. ~150 tokens.",
  inputSchema: {},
}, async () => {
  const handoff = await readJson(HANDOFF_PATH, null);
  const since = handoff ? new Date(handoff.saved_at).getTime() : Date.now() - 7 * 86400000;
  const data = await loadData();
  const sats = await cachedSatellites();
  const newCommits = data.repos.filter(r => new Date(r.last_pushed).getTime() > since)
    .sort((a, b) => b.last_pushed.localeCompare(a.last_pushed));
  const newSats = sats.filter(s => s.mtime > since)
    .sort((a, b) => b.mtime - a.mtime);
  const ageH = Math.round((Date.now() - since) / 3600000);
  const lines = [];
  lines.push(`# 📰 ${ageH}h écoulées`);
  if (newCommits.length) lines.push(`\n## 🔥 Commits (${newCommits.length})\n${newCommits.slice(0, 5).map(r => `- ${r.name}`).join('\n')}`);
  if (newSats.length) lines.push(`\n## 📝 Notes (${newSats.length})\n${newSats.slice(0, 5).map(s => `- ${s.repo}/${path.basename(s.path)}`).join('\n')}`);
  if (!newCommits.length && !newSats.length) lines.push('\n_Rien de neuf._');
  return { content: [{ type: 'text', text: lines.join('\n') }] };
});

// Tool 38: recommend — meta : étant donné une phrase user, suggère LE bon outil MCP
server.registerTool('recommend', {
  title: 'Recommander le bon outil MCP',
  description: "Étant donné une phrase utilisateur, suggère LE meilleur outil à appeler en premier. Évite à Claude de tâtonner. Quasi-gratuit (~40 tokens).",
  inputSchema: { phrase: z.string() },
}, async (args) => {
  const p = args.phrase.toLowerCase();
  const rules = [
    [/sur quoi.*je.*(travaill|bossai|bosse)|qu'est.*je.*fai|reprend/, 'session_handoff puis intent'],
    [/quoi.*neuf|depuis|nouveau/, 'since_last_visit'],
    [/par quoi.*commenc|action|prochain|next/, 'next_action'],
    [/priorité|priorit|importanc|top/, 'prioritize'],
    [/santé|health|état/, 'repo_health'],
    [/pattern|transvers|tous mes repos|sans test|sans ci/, 'cross_repo_insights'],
    [/nettoy|consolid|slim|allég/, 'consolidation_audit'],
    [/cherch|trouv|où|où est/, 'micro_search puis search_brain'],
    [/résum|brief|tour|aperç/, 'daily_brief'],
    [/note|capt|idée|drop/, 'quick_note'],
    [/score|pourquoi|explique/, 'explain_score'],
    [/préfér|config|réglage/, 'pref'],
    [/lié|similaire|related/, 'link_satellites OU find_similar_repos'],
    [/améli|improvement|backlog/, 'list_improvements OU add_improvement'],
  ];
  for (const [re, tool] of rules) if (re.test(p)) return { content: [{ type: 'text', text: `→ ${tool}` }] };
  return { content: [{ type: 'text', text: '→ pulse (par défaut)' }] };
});

// Tool 39: focus_session — plan d'une session ciblée (3 actions séquentielles)
server.registerTool('focus_session', {
  title: 'Plan de session ciblée',
  description: "Renvoie 3 actions séquentielles optimales pour une session de N heures. Combine intent + prioritize + effort budget.",
  inputSchema: {
    hours: z.number().min(0.5).max(8).optional(),
    repo: z.string().optional(),
  },
}, async (args) => {
  const budget = args.hours ?? 2;
  const all = await cachedImprovements();
  let pool = all.filter(i => !i.done);
  if (args.repo) pool = pool.filter(i => i.repo.toLowerCase() === args.repo.toLowerCase());
  // Boost intent
  const data = await loadData();
  const sats = await cachedSatellites();
  const now = Date.now();
  const intentScore = {};
  for (const r of data.repos) {
    const age = now - new Date(r.last_pushed).getTime();
    if (age < 7 * 86400000) intentScore[r.name] = 1 - age / (7 * 86400000);
  }
  for (const s of sats) {
    const age = now - s.mtime;
    if (age < 7 * 86400000) intentScore[s.repo] = (intentScore[s.repo] ?? 0) + (1 - age / (7 * 86400000)) * 0.5;
  }
  // Knapsack greedy : score / effort, respect budget
  const scored = pool.map(i => ({
    ...i,
    hours: EFFORT_HOURS[i.effort] ?? 8,
    score: ((PRIORITY_WEIGHT[i.priority] ?? 1) * (CATEGORY_WEIGHT[i.category] ?? 1) / (EFFORT_HOURS[i.effort] ?? 8)) * (1 + (intentScore[i.repo] ?? 0)),
  })).sort((a, b) => b.score - a.score);
  const plan = [];
  let used = 0;
  for (const x of scored) {
    if (used + x.hours > budget * 1.1) continue;
    plan.push(x);
    used += x.hours;
    if (plan.length >= 3) break;
  }
  if (plan.length === 0) return { content: [{ type: 'text', text: `Aucune action ne tient en ${budget}h. Réduis ou choisis un repo plus chargé.` }] };
  const lines = plan.map((p, i) => `${i + 1}. **[${p.repo}]** ${p.title} _(${p.effort}, ${p.category}/${p.priority})_`);
  return { content: [{ type: 'text', text:
    `# 🎯 Plan de session (${budget}h, ${used.toFixed(1)}h planifiés)\n\n${lines.join('\n')}\n\n` +
    `_Lance avec next_action pour la #1, puis check_improvement pour clore._`,
  }] };
});

// ═════════════════════════════════════════════════════════════════════
// ═══════════════ INTELLIGENCE LAYER v8 — "Omniscient" ════════════════
// ═════════════════════════════════════════════════════════════════════

// Tool 40: digest — JSON-compact ultra-frugal (~80 tokens pour vault entier)
server.registerTool('digest', {
  title: 'JSON-compact du vault entier',
  description: "ULTRA-CHEAP. JSON one-shot avec repos[name,lang,age,open,health] + top_actions[3]. Pour démarrer une session en 1 seul appel. ~80 tokens.",
  inputSchema: {},
}, async () => {
  return cached('digest', async () => {
    const data = await loadData();
    const sats = await cachedSatellites();
    const imp = await cachedImprovements();
    const now = Date.now();
    const open = imp.filter(i => !i.done);
    const repos = data.repos.map(r => {
      const ageD = Math.floor((now - new Date(r.last_pushed).getTime()) / 86400000);
      const o = open.filter(i => i.repo === r.name).length;
      const d = imp.filter(i => i.done && i.repo === r.name).length;
      const sat = sats.filter(s => s.repo === r.name).length;
      const h = Math.max(0, Math.min(100, Math.round(Math.max(0, 30 - ageD) + (d / Math.max(1, o + d)) * 25 - Math.min(o * 2, 20) + Math.min(sat * 5, 20))));
      return { n: r.name, l: r.language, a: ageD, o, h };
    }).sort((a, b) => b.h - a.h);
    const top = open.map(i => ({
      r: i.repo, t: i.title.slice(0, 50),
      s: ((PRIORITY_WEIGHT[i.priority] ?? 1) * (CATEGORY_WEIGHT[i.category] ?? 1) / (EFFORT_HOURS[i.effort] ?? 8)).toFixed(1),
    })).sort((a, b) => parseFloat(b.s) - parseFloat(a.s)).slice(0, 3);
    return { content: [{ type: 'text', text: JSON.stringify({ repos, top, open: open.length, sats: sats.length }) }] };
  });
});

// Tool 41: estimate — temps de complétion réaliste
server.registerTool('estimate', {
  title: 'Estimer le temps réel',
  description: "Au-delà du champ effort, calcule un temps probable basé sur catégorie + dépendances détectées (mots-clés 'blocked', 'attente', 'décision').",
  inputSchema: { repo: z.string(), title_match: z.string() },
}, async (args) => {
  const all = await cachedImprovements();
  const needle = args.title_match.toLowerCase();
  const i = all.find(x => x.repo === args.repo && x.title.toLowerCase().includes(needle));
  if (!i) return { content: [{ type: 'text', text: `❌ "${args.title_match}" non trouvée.` }], isError: true };
  const baseH = EFFORT_HOURS[i.effort] ?? 8;
  const friction = { security: 1.4, architecture: 1.6, perf: 1.3, testing: 1.2, devops: 1.3, 'code-quality': 1.0, feature: 1.5, bug: 1.1, ux: 1.2, docs: 0.8 };
  const f = friction[i.category] ?? 1;
  const blocked = /blocked by|attente|coordination|décision|access/i.test(i.rationale);
  const totalH = baseH * f * (blocked ? 1.5 : 1);
  const days = totalH / 6;
  return { content: [{ type: 'text', text:
    `**${i.title}**\n` +
    `Effort déclaré : ${i.effort} (~${baseH}h)\n` +
    `Friction catégorie : ×${f}\n` +
    `${blocked ? 'Blocage détecté : ×1.5\n' : ''}` +
    `→ **${totalH.toFixed(1)}h** (~${days.toFixed(1)} jours productifs)`,
  }] };
});

// Tool 42: anomaly — détection d'anomalies vs moyenne
server.registerTool('anomaly', {
  title: 'Détecter ce qui cloche',
  description: "Compare l'activité récente à la moyenne 30j. Détecte silence, surcharge criticals, ratio dégradé, vieux items en attente.",
  inputSchema: {},
}, async () => {
  const data = await loadData();
  const sats = await cachedSatellites();
  const imp = await cachedImprovements();
  const now = Date.now();
  const week = 7 * 86400000;
  const month = 30 * 86400000;
  const recentSats = sats.filter(s => now - s.mtime < week).length;
  const olderSats = sats.filter(s => now - s.mtime >= week && now - s.mtime < month).length / 3;
  const reposPushed7 = data.repos.filter(r => now - new Date(r.last_pushed).getTime() < week).length;
  const reposPushed30 = data.repos.filter(r => now - new Date(r.last_pushed).getTime() < month).length / 4;
  const alerts = [];
  if (recentSats < olderSats * 0.4) alerts.push(`📉 Création de notes en chute (${recentSats}/7j vs ~${olderSats.toFixed(1)}/sem)`);
  if (reposPushed7 < reposPushed30 * 0.5 && reposPushed30 > 0) alerts.push(`💤 Activité git réduite (${reposPushed7} vs ~${reposPushed30.toFixed(1)}/sem)`);
  const openCrit = imp.filter(i => !i.done && i.priority === 'critical');
  if (openCrit.length > 3) alerts.push(`🔥 ${openCrit.length} criticals ouverts (>3 = surcharge)`);
  const ratioOpen = imp.length > 0 ? imp.filter(i => !i.done).length / imp.length : 0;
  if (ratioOpen > 0.7 && imp.length > 5) alerts.push(`📊 ${(ratioOpen * 100).toFixed(0)}% du backlog ouvert (résolution stagnante)`);
  const oldOpen = imp.filter(i => !i.done && i.date && (Date.now() - new Date(i.date).getTime()) > 60 * 86400000);
  if (oldOpen.length > 2) alerts.push(`🦴 ${oldOpen.length} items >60j (dette de décision)`);
  if (alerts.length === 0) return { content: [{ type: 'text', text: '✓ Aucune anomalie. Rythme normal.' }] };
  return { content: [{ type: 'text', text: `# ⚠️ Anomalies\n\n${alerts.join('\n\n')}` }] };
});

// Tool 43: auto_link — paires de satellites cross-repo à wiki-linker
server.registerTool('auto_link', {
  title: 'Suggérer des wiki-links cross-repo',
  description: "Détecte les paires cross-repo avec haute similarité mais sans lien Obsidian. Top 5 paires à wiki-linker manuellement.",
  inputSchema: { threshold: z.number().min(0).max(1).optional() },
}, async (args) => {
  const sats = await cachedSatellites();
  const threshold = args.threshold ?? 0.18;
  const tokenized = sats.map(s => ({ ...s, tokens: new Set(tokenize(s.body).filter(t => t.length > 3)) }));
  const pairs = [];
  for (let i = 0; i < tokenized.length; i++) {
    for (let j = i + 1; j < tokenized.length; j++) {
      if (tokenized[i].repo === tokenized[j].repo) continue;
      let shared = 0;
      for (const t of tokenized[i].tokens) if (tokenized[j].tokens.has(t)) shared++;
      const sim = shared / Math.max(1, Math.sqrt(tokenized[i].tokens.size * tokenized[j].tokens.size));
      if (sim < threshold) continue;
      const aBase = path.basename(tokenized[i].path, '.md');
      const bBase = path.basename(tokenized[j].path, '.md');
      if (tokenized[i].body.includes(bBase) || tokenized[j].body.includes(aBase)) continue;
      pairs.push({ a: tokenized[i], b: tokenized[j], sim });
    }
  }
  pairs.sort((x, y) => y.sim - x.sim);
  const top = pairs.slice(0, 5);
  if (top.length === 0) return { content: [{ type: 'text', text: `Aucun lien suggéré (seuil ${threshold}).` }] };
  const lines = top.map(p => `- **${p.a.repo}** ↔ **${p.b.repo}** _(sim ${p.sim.toFixed(2)})_\n  ${path.basename(p.a.path)} ↔ ${path.basename(p.b.path)}`);
  return { content: [{ type: 'text', text: `# 🔗 Wiki-links suggérés\n\n${lines.join('\n\n')}` }] };
});

// Tool 44: cache_status — debug perf
server.registerTool('cache_status', {
  title: 'État du cache global',
  description: 'Status du cache (gratuit). Permet de débugger la perf.',
  inputSchema: {},
}, async () => {
  return { content: [{ type: 'text', text:
    `sat:${_satCache ? _satCache.data.length + ' items' : 'cold'} · ` +
    `imp:${_impCache ? _impCache.data.length + ' items' : 'cold'} · ` +
    `tools:${_toolCache.size}`,
  }] };
});

// ═════════════════════════════════════════════════════════════════════
// ═══════════════ INTELLIGENCE LAYER v9 — "Cohesive" ══════════════════
// ═════════════════════════════════════════════════════════════════════

const GOALS_PATH = 'GalacticBrain/_goals.json';
const DECISIONS_PATH = 'GalacticBrain/_decisions.jsonl';

// Tool 45: wake_up — UN appel = digest + handoff + since + intent. Le call de démarrage parfait.
server.registerTool('wake_up', {
  title: 'Single-call session start',
  description: "LE point d'entrée d'une session : retourne en 1 appel un compact session-reboot (handoff + delta + intent + top 3). Remplace 4 appels séparés. ~250 tokens.",
  inputSchema: {},
}, async () => {
  const [handoff, data, sats, imp] = await Promise.all([
    readJson(HANDOFF_PATH, null),
    loadData(),
    cachedSatellites(),
    cachedImprovements(),
  ]);
  const now = Date.now();
  const since = handoff ? new Date(handoff.saved_at).getTime() : now - 7 * 86400000;
  const newCommits = data.repos.filter(r => new Date(r.last_pushed).getTime() > since).length;
  const newSats = sats.filter(s => s.mtime > since).length;
  const open = imp.filter(i => !i.done);
  // Intent
  const intentScore = {};
  for (const r of data.repos) {
    const age = now - new Date(r.last_pushed).getTime();
    if (age < 7 * 86400000) intentScore[r.name] = 1 - age / (7 * 86400000);
  }
  for (const s of sats) {
    const age = now - s.mtime;
    if (age < 7 * 86400000) intentScore[s.repo] = (intentScore[s.repo] ?? 0) + (1 - age / (7 * 86400000)) * 0.5;
  }
  const intent = [...Object.entries(intentScore)].sort((a, b) => b[1] - a[1]).slice(0, 3).map(e => e[0]);
  // Top 3 actions
  const top = open.map(i => ({
    ...i,
    score: ((PRIORITY_WEIGHT[i.priority] ?? 1) * (CATEGORY_WEIGHT[i.category] ?? 1) / (EFFORT_HOURS[i.effort] ?? 8)) * (1 + (intentScore[i.repo] ?? 0)),
  })).sort((a, b) => b.score - a.score).slice(0, 3);
  const ageH = handoff ? Math.round((now - new Date(handoff.saved_at).getTime()) / 3600000) : null;
  return { content: [{ type: 'text', text:
    `# ☀️ Wake up\n\n` +
    (handoff
      ? `**Reprise (${ageH}h)** : ${handoff.context}\n→ ${handoff.next}\n\n`
      : `**Pas de handoff précédent.**\n\n`) +
    `**Δ depuis** : ${newCommits} commits · ${newSats} notes\n` +
    `**Foyer d'activité** : ${intent.join(', ') || '—'}\n\n` +
    `**Top 3 à pousser :**\n` +
    top.map((i, n) => `${n + 1}. [${i.repo}] ${i.title.slice(0, 70)} _(${i.priority}/${i.category})_`).join('\n'),
  }] };
});

// Tool 46: commit_intent — extrait intention d'une phrase + propose action
server.registerTool('commit_intent', {
  title: 'Extraire l\'intention d\'une phrase et proposer une action',
  description: "Étant donné une phrase user (\"je veux pousser auth en prod\", \"il faut nettoyer Cycling\"), extrait : repo cible, type d'action, et propose l'outil + arguments.",
  inputSchema: { phrase: z.string() },
}, async (args) => {
  const data = await loadData();
  const p = args.phrase.toLowerCase();
  const repo = data.repos.find(r => p.includes(r.name.toLowerCase()))?.name ?? null;
  const verbMap = [
    [/(nettoy|clean|slim|all[eé]g|consolid)/, { tool: 'consolidation_audit', desc: 'audit ce qui peut être consolidé' }],
    [/(pousse|ship|deploy|prod|relea)/, { tool: 'prioritize', desc: 'priorités à closer avant ship' }],
    [/(audit|s[eé]cur|cve|vuln)/, { tool: 'prioritize', args: { min_priority: 'high' }, desc: 'high+critical seulement' }],
    [/(reprend|continu|hier|recommen)/, { tool: 'wake_up', desc: 'reprise complète' }],
    [/(quoi|qu'est|sur quoi|fais-moi)/, { tool: 'digest', desc: 'vue d\'ensemble' }],
    [/(ajou|nouveau|n[oô]te|capt)/, { tool: 'quick_note', desc: 'capture' }],
    [/(plan|session|aujourd|ce matin)/, { tool: 'focus_session', desc: 'plan de session' }],
    [/(état|sant|health)/, { tool: 'repo_health', desc: 'santé des repos' }],
    [/(neuf|nouveau|change)/, { tool: 'since_last_visit', desc: 'delta' }],
    [/(comparer|patterns|sans test)/, { tool: 'cross_repo_insights', desc: 'patterns transverses' }],
    [/(idée|brainstorm|réfléchi)/, { tool: 'compose_brief', desc: 'brief composite' }],
    [/(suivant|prochain|next|que faire)/, { tool: 'next_action', desc: 'action immédiate' }],
  ];
  const matches = verbMap.filter(([re]) => re.test(p)).map(([_, v]) => v);
  if (matches.length === 0) {
    return { content: [{ type: 'text', text:
      `Aucune intention claire. Suggestion : \`wake_up\` ou \`digest\`.\n\nPhrase : "${args.phrase}"`,
    }] };
  }
  const lines = matches.slice(0, 3).map((m, i) =>
    `${i + 1}. **${m.tool}**${m.args ? ` ${JSON.stringify(m.args)}` : ''} ${repo ? `(repo=${repo})` : ''} — ${m.desc}`
  );
  return { content: [{ type: 'text', text: `# 🎯 Intent\n\nRepo détecté : **${repo ?? '—'}**\n\n${lines.join('\n')}` }] };
});

// Tool 47: goals — long-term goal tracking (persistence JSON)
server.registerTool('goals', {
  title: 'Objectifs long-terme',
  description: "Gestion d'objectifs : list (par défaut), add {title,deadline,repo?}, complete {title_match}, remove {title_match}.",
  inputSchema: {
    action: z.enum(['list', 'add', 'complete', 'remove']).optional(),
    title: z.string().optional(),
    deadline: z.string().optional(),
    repo: z.string().optional(),
    title_match: z.string().optional(),
  },
}, async (args) => {
  const action = args.action ?? 'list';
  const goals = await readJson(GOALS_PATH, []);
  if (action === 'add') {
    if (!args.title) return { content: [{ type: 'text', text: '❌ title requis.' }], isError: true };
    goals.push({ title: args.title, deadline: args.deadline ?? null, repo: args.repo ?? null, created: todayDate(), done: false });
    await writeJson(GOALS_PATH, goals);
    return { content: [{ type: 'text', text: `✓ Objectif ajouté : ${args.title}` }] };
  }
  if (action === 'complete' || action === 'remove') {
    const needle = (args.title_match ?? '').toLowerCase();
    const idx = goals.findIndex(g => g.title.toLowerCase().includes(needle));
    if (idx < 0) return { content: [{ type: 'text', text: `❌ "${args.title_match}" non trouvé.` }], isError: true };
    if (action === 'complete') { goals[idx].done = true; goals[idx].completed = todayDate(); }
    else goals.splice(idx, 1);
    await writeJson(GOALS_PATH, goals);
    return { content: [{ type: 'text', text: `✓ ${action} : ${args.title_match}` }] };
  }
  if (goals.length === 0) return { content: [{ type: 'text', text: '∅ Aucun objectif. Utilise `goals action:add title:"..."`.' }] };
  const now = Date.now();
  const lines = goals.map(g => {
    let status = g.done ? '✅' : '🎯';
    let suffix = '';
    if (g.deadline) {
      const days = Math.round((new Date(g.deadline).getTime() - now) / 86400000);
      suffix = ` · ${days >= 0 ? `J-${days}` : `+${-days}j retard`}`;
    }
    if (g.repo) suffix += ` · [${g.repo}]`;
    return `${status} ${g.title}${suffix}`;
  });
  return { content: [{ type: 'text', text: `# 🎯 Objectifs (${goals.length})\n\n${lines.join('\n')}` }] };
});

// Tool 48: decision — log/query décisions architecturales (append-only JSONL)
server.registerTool('decision', {
  title: 'Logger ou consulter une décision',
  description: "Log append-only des décisions : log {repo,title,reason,alternatives?}, list {repo?,limit?}. Crée le rationale durable d'une architecture.",
  inputSchema: {
    action: z.enum(['log', 'list']),
    repo: z.string().optional(),
    title: z.string().optional(),
    reason: z.string().optional(),
    alternatives: z.string().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  },
}, async (args) => {
  if (args.action === 'log') {
    if (!args.title || !args.reason) return { content: [{ type: 'text', text: '❌ title + reason requis.' }], isError: true };
    const entry = { date: nowIso(), repo: args.repo ?? null, title: args.title, reason: args.reason, alternatives: args.alternatives ?? null };
    const existing = await readNote(DECISIONS_PATH);
    await fs.writeFile(safeVaultPath(DECISIONS_PATH), (existing ?? '') + JSON.stringify(entry) + '\n', 'utf-8');
    return { content: [{ type: 'text', text: `✓ Décision loggée : ${args.title}` }] };
  }
  const raw = await readNote(DECISIONS_PATH);
  if (!raw) return { content: [{ type: 'text', text: '∅ Aucune décision loggée.' }] };
  let entries = raw.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (args.repo) entries = entries.filter(e => e.repo === args.repo);
  entries = entries.slice(-((args.limit ?? 10))).reverse();
  const lines = entries.map(e => `**${e.date.slice(0, 10)}** · ${e.repo ?? 'cross'}\n  ${e.title}\n  _${e.reason.slice(0, 120)}_`);
  return { content: [{ type: 'text', text: `# 📜 Décisions (${entries.length})\n\n${lines.join('\n\n')}` }] };
});

// Tool 49: timeline — vue chronologique unifiée
server.registerTool('timeline', {
  title: 'Vue chronologique du brain',
  description: "Mélange commits + satellites + improvements + décisions par date décroissante. Filtrable par repo. ~250 tokens pour 15 entrées.",
  inputSchema: {
    repo: z.string().optional(),
    limit: z.number().int().min(1).max(30).optional(),
  },
}, async (args) => {
  const limit = args.limit ?? 15;
  const data = await loadData();
  const sats = await cachedSatellites();
  const imp = await cachedImprovements();
  const events = [];
  for (const r of data.repos) {
    if (args.repo && r.name !== args.repo) continue;
    events.push({ t: new Date(r.last_pushed).getTime(), kind: 'commit', repo: r.name, label: `git push ${r.name}` });
  }
  for (const s of sats) {
    if (args.repo && s.repo !== args.repo) continue;
    events.push({ t: s.mtime, kind: 'sat', repo: s.repo, label: `${s.fm.kind ?? 'note'} · ${path.basename(s.path).slice(0, 50)}` });
  }
  for (const i of imp) {
    if (args.repo && i.repo !== args.repo) continue;
    const t = i.date ? new Date(i.date).getTime() : 0;
    if (t > 0) events.push({ t, kind: i.done ? 'done' : 'open', repo: i.repo, label: `${i.done ? '✅' : '➕'} ${i.title.slice(0, 50)}` });
  }
  const dec = await readNote(DECISIONS_PATH);
  if (dec) {
    for (const line of dec.split('\n').filter(Boolean)) {
      try {
        const e = JSON.parse(line);
        if (args.repo && e.repo !== args.repo) continue;
        events.push({ t: new Date(e.date).getTime(), kind: 'decision', repo: e.repo ?? 'cross', label: `📜 ${e.title}` });
      } catch {}
    }
  }
  events.sort((a, b) => b.t - a.t);
  const top = events.slice(0, limit);
  if (top.length === 0) return { content: [{ type: 'text', text: '∅ rien à afficher.' }] };
  const fmt = t => new Date(t).toISOString().slice(0, 10);
  const icons = { commit: '🔥', sat: '📝', done: '✅', open: '➕', decision: '📜' };
  const lines = top.map(e => `${fmt(e.t)} ${icons[e.kind]} [${e.repo}] ${e.label}`);
  return { content: [{ type: 'text', text: `# 🕒 Timeline\n\n${lines.join('\n')}` }] };
});

// Tool 50: dry_run — preview ce qu'un outil ferait sans exécuter
server.registerTool('dry_run', {
  title: 'Simuler un appel d\'outil sans effet',
  description: "Décrit ce que tool ferait avec args sans l'exécuter (pour confirmation user). Ne mute jamais le vault.",
  inputSchema: {
    tool: z.string(),
    args: z.record(z.any()).optional(),
  },
}, async (args) => {
  const sims = {
    add_improvement: (a) => `→ Ajouterait une amélioration "${a?.title}" à ${a?.repo} (priorité=${a?.priority}, catégorie=${a?.category}).`,
    delete_satellite: (a) => `→ Supprimerait ${a?.path ?? `${a?.repo}/${a?.slug}`} (irréversible).`,
    update_satellite: (a) => `→ Remplacerait le body de ${a?.path ?? `${a?.repo}/${a?.slug}`} (${a?.content ? a.content.length + ' chars' : 'sans content'}).`,
    create_satellite_note: (a) => `→ Créerait satellite "${a?.title}" dans ${a?.repo} (kind=${a?.kind}).`,
    check_improvement: (a) => `→ Cocherait l'improvement matchant "${a?.title_match}" dans ${a?.repo}.`,
    delete_improvement: (a) => `→ Supprimerait l'improvement matchant "${a?.title_match}" dans ${a?.repo}.`,
    quick_note: (a) => `→ Drop note ${a?.repo ? `vers ${a.repo}` : `dans _inbox`} : "${a?.text?.slice(0, 60)}…"`,
    session_handoff: (a) => a?.save ? `→ Sauvegarde handoff : ${a.save.next}` : `→ Lit le dernier handoff.`,
    pref: (a) => a?.key && a?.value !== undefined ? `→ Set ${a.key} = ${a.value}` : `→ Get ${a?.key ?? 'all'}`,
    goals: (a) => a?.action === 'add' ? `→ Ajouterait objectif "${a.title}"` : a?.action === 'complete' ? `→ Cocherait "${a.title_match}"` : `→ List goals`,
    decision: (a) => a?.action === 'log' ? `→ Loggerait décision "${a.title}"` : `→ List decisions`,
  };
  const sim = sims[args.tool];
  if (!sim) return { content: [{ type: 'text', text: `Outil "${args.tool}" : pas de simulation dédiée (read-only ou inconnu). Effet probable : aucune mutation.` }] };
  return { content: [{ type: 'text', text: `[DRY] ${sim(args.args ?? {})}` }] };
});

// ═════════════════════════════════════════════════════════════════════
// ═══════════════ INTELLIGENCE LAYER v10 — "Operational" ══════════════
// ═════════════════════════════════════════════════════════════════════

// Tool 51: launch_check — diagnostique l'installation
server.registerTool('launch_check', {
  title: 'Diagnostic d\'installation',
  description: "Vérifie : vault accessible, export présent, satellites/improvements lisibles, plugin styles installé. Renvoie un rapport pour debug.",
  inputSchema: {},
}, async () => {
  const checks = [];
  // Vault
  try { await fs.access(VAULT_RESOLVED); checks.push('✓ Vault accessible : ' + VAULT_RESOLVED); }
  catch { checks.push('✗ Vault inaccessible : ' + VAULT_RESOLVED); }
  // Export
  try {
    const st = await fs.stat(EXPORT_PATH);
    const ageH = Math.round((Date.now() - st.mtimeMs) / 3600000);
    checks.push(`✓ Export trouvé (${(st.size/1024).toFixed(1)} KB, il y a ${ageH}h)`);
  } catch { checks.push('✗ Export absent. Lance "Sync + 🧠 Claude" dans Obsidian.'); }
  // Satellites
  try {
    const sats = await cachedSatellites();
    checks.push(`✓ ${sats.length} satellites lisibles`);
  } catch (e) { checks.push('✗ Satellites : ' + e.message); }
  // Improvements
  try {
    const imp = await cachedImprovements();
    checks.push(`✓ ${imp.length} improvements lisibles`);
  } catch (e) { checks.push('✗ Improvements : ' + e.message); }
  // Plugin styles
  const stylesPath = path.join(VAULT_RESOLVED, '.obsidian/plugins/galactic-brain/styles.css');
  try {
    const st = await fs.stat(stylesPath);
    checks.push(`✓ Plugin styles.css : ${(st.size/1024).toFixed(1)} KB`);
  } catch { checks.push('⚠ styles.css absent — visuel non personnalisé'); }
  // Persistence
  for (const [name, p] of [['prefs', PREFS_PATH], ['handoff', HANDOFF_PATH], ['goals', GOALS_PATH]]) {
    try { await fs.access(safeVaultPath(p)); checks.push(`✓ ${name} initialisé`); }
    catch { checks.push(`◦ ${name} pas encore créé`); }
  }
  return { content: [{ type: 'text', text: `# 🔧 Diagnostic v${VERSION}\n\n${checks.join('\n')}` }] };
});

// Tool 52: heatmap — calendrier d'activité ASCII (30 jours × repos top 5)
server.registerTool('heatmap', {
  title: 'Heatmap ASCII d\'activité 30j',
  description: "Calendrier ASCII : 1 ligne par repo (top 5 par activité), 1 colonne par jour. Caractères : · faible, ▒ moyen, █ fort.",
  inputSchema: { days: z.number().int().min(7).max(60).optional() },
}, async (args) => {
  const days = args.days ?? 30;
  const data = await loadData();
  const sats = await cachedSatellites();
  const now = Date.now();
  const start = now - days * 86400000;
  // Pour chaque repo, count d'activité par jour (commit OR satellite)
  const buckets = {};
  for (const r of data.repos) buckets[r.name] = new Array(days).fill(0);
  for (const r of data.repos) {
    const t = new Date(r.last_pushed).getTime();
    if (t > start) {
      const d = Math.floor((now - t) / 86400000);
      if (d < days) buckets[r.name][days - 1 - d] += 3; // commit pèse 3
    }
  }
  for (const s of sats) {
    if (s.mtime > start) {
      const d = Math.floor((now - s.mtime) / 86400000);
      if (d < days && buckets[s.repo]) buckets[s.repo][days - 1 - d] += 1;
    }
  }
  const totals = Object.entries(buckets).map(([k, v]) => [k, v.reduce((a, b) => a + b, 0)]).sort((a, b) => b[1] - a[1]).slice(0, 5);
  if (totals[0]?.[1] === 0) return { content: [{ type: 'text', text: `∅ Aucune activité sur ${days}j.` }] };
  const ch = n => n === 0 ? '·' : n < 2 ? '░' : n < 4 ? '▒' : '█';
  const header = '         ' + Array.from({length: days}, (_, i) => i % 7 === 0 ? '|' : ' ').join('');
  const lines = totals.map(([repo]) => {
    const b = buckets[repo];
    return repo.padEnd(8).slice(0, 8) + ' ' + b.map(ch).join('');
  });
  return { content: [{ type: 'text', text: `# 📊 Heatmap ${days}j (· faible · ░ ▒ █ fort)\n\n\`\`\`\n${header}\n${lines.join('\n')}\n\`\`\`` }] };
});

// Tool 53: deadlines — objectifs en retard ou imminents
server.registerTool('deadlines', {
  title: 'Échéances imminentes',
  description: "Liste les goals avec deadline triés par urgence. Identifie les retards. Ultra-cheap (~80 tokens).",
  inputSchema: { within_days: z.number().int().min(1).max(365).optional() },
}, async (args) => {
  const within = args.within_days ?? 14;
  const goals = await readJson(GOALS_PATH, []);
  const now = Date.now();
  const dated = goals.filter(g => !g.done && g.deadline);
  const enriched = dated.map(g => {
    const d = Math.round((new Date(g.deadline).getTime() - now) / 86400000);
    return { ...g, days: d };
  }).filter(g => g.days <= within).sort((a, b) => a.days - b.days);
  if (enriched.length === 0) return { content: [{ type: 'text', text: `✓ Rien sous ${within}j.` }] };
  const lines = enriched.map(g => {
    const tag = g.days < 0 ? `🔴 RETARD +${-g.days}j` : g.days === 0 ? `🟠 AUJOURD'HUI` : g.days <= 3 ? `🟡 J-${g.days}` : `🟢 J-${g.days}`;
    return `${tag} · ${g.title}${g.repo ? ` [${g.repo}]` : ''}`;
  });
  return { content: [{ type: 'text', text: `# ⏰ Échéances (≤${within}j)\n\n${lines.join('\n')}` }] };
});

// Tool 54: morning_routine — composite : anomaly + wake_up + deadlines + heatmap quick
server.registerTool('morning_routine', {
  title: 'Routine du matin',
  description: "Composite quotidien : wake_up + deadlines + anomalies + cache_status. À appeler une fois par jour. ~400 tokens.",
  inputSchema: {},
}, async () => {
  const [handoff, data, sats, imp, goals] = await Promise.all([
    readJson(HANDOFF_PATH, null),
    loadData(),
    cachedSatellites(),
    cachedImprovements(),
    readJson(GOALS_PATH, []),
  ]);
  const now = Date.now();
  const since = handoff ? new Date(handoff.saved_at).getTime() : now - 86400000;
  const newCommits = data.repos.filter(r => new Date(r.last_pushed).getTime() > since).length;
  const newSats = sats.filter(s => s.mtime > since).length;
  const open = imp.filter(i => !i.done);
  const crit = open.filter(i => i.priority === 'critical');
  // Deadlines urgentes
  const urgent = goals.filter(g => !g.done && g.deadline)
    .map(g => ({ ...g, days: Math.round((new Date(g.deadline).getTime() - now) / 86400000) }))
    .filter(g => g.days <= 7).sort((a, b) => a.days - b.days).slice(0, 3);
  // Top action
  const intentScore = {};
  for (const r of data.repos) {
    const age = now - new Date(r.last_pushed).getTime();
    if (age < 7 * 86400000) intentScore[r.name] = 1 - age / (7 * 86400000);
  }
  const topAction = open.map(i => ({
    ...i,
    score: ((PRIORITY_WEIGHT[i.priority] ?? 1) * (CATEGORY_WEIGHT[i.category] ?? 1) / (EFFORT_HOURS[i.effort] ?? 8)) * (1 + (intentScore[i.repo] ?? 0)),
  })).sort((a, b) => b.score - a.score)[0];
  const hour = new Date().getHours();
  const salut = hour < 12 ? 'Bonjour' : hour < 18 ? 'Bon après-midi' : 'Bonsoir';
  return { content: [{ type: 'text', text:
    `# ☕ ${salut} — ${todayDate()}\n\n` +
    (handoff ? `**Hier** : ${handoff.context}\n→ ${handoff.next}\n\n` : `_(pas de handoff précédent)_\n\n`) +
    `**Pendant ton absence** : ${newCommits} commits · ${newSats} notes\n` +
    `**Backlog** : ${open.length} ouvertes · ${crit.length} critical\n\n` +
    `## 🎯 Action #1\n${topAction ? `**[${topAction.repo}]** ${topAction.title}` : '_aucune_'}\n\n` +
    (urgent.length ? `## ⏰ Échéances 7j\n${urgent.map(g => `- J${g.days >= 0 ? '-' + g.days : '+' + (-g.days) + ' retard'} · ${g.title}`).join('\n')}\n\n` : '') +
    `_Pour creuser : \`next_action\` ou \`focus_session hours:N\`._`,
  }] };
});

// Tool 55: tag_suggest — propose des tags pour un satellite
server.registerTool('tag_suggest', {
  title: 'Suggérer des tags pour un satellite',
  description: "Analyse le body d'un satellite et propose des tags basés sur tokens fréquents non-stop + frontmatter existant.",
  inputSchema: { path: z.string() },
}, async (args) => {
  const note = await readNote(args.path);
  if (!note) return { content: [{ type: 'text', text: `❌ ${args.path} introuvable.` }], isError: true };
  const { fm, body } = parseFrontmatter(note);
  const tokens = tokenize(body).filter(t => t.length > 4);
  const freq = {};
  for (const t of tokens) freq[t] = (freq[t] ?? 0) + 1;
  const top = Object.entries(freq).filter(([_, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k]) => k);
  const existing = Array.isArray(fm.tags) ? fm.tags : [];
  const newOnes = top.filter(t => !existing.some(e => e.includes(t)));
  return { content: [{ type: 'text', text:
    `# 🏷️ Tags suggérés\n\n` +
    `**Existants** : ${existing.length ? existing.join(', ') : '_aucun_'}\n` +
    `**Suggérés** : ${newOnes.slice(0, 6).join(', ') || '_rien de pertinent_'}`,
  }] };
});

// Tool 56: bulk_check — cocher plusieurs improvements d'un coup
server.registerTool('bulk_check', {
  title: 'Cocher plusieurs improvements en lot',
  description: "Match par contains sur les titres. Renvoie ce qui a été coché vs non trouvé. Utile post-merge.",
  inputSchema: {
    repo: z.string(),
    title_matches: z.array(z.string()),
  },
}, async (args) => {
  const filePath = `GalacticBrain/_improvements/${args.repo}.md`;
  const existing = await readNote(filePath);
  if (!existing) return { content: [{ type: 'text', text: `❌ Pas d'improvements pour ${args.repo}.` }], isError: true };
  const lines = existing.split('\n');
  const checked = [], notFound = [];
  for (const needle of args.title_matches) {
    const nLow = needle.toLowerCase();
    let found = false;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('| [ ]')) continue;
      if (lines[i].toLowerCase().includes(nLow)) {
        lines[i] = lines[i].replace('| [ ] |', '| [x] |');
        checked.push(needle);
        found = true;
        break;
      }
    }
    if (!found) notFound.push(needle);
  }
  if (checked.length > 0) await writeNote(filePath, lines.join('\n'));
  return { content: [{ type: 'text', text:
    `# Bulk check ${args.repo}\n\n✓ Cochés (${checked.length}) :\n${checked.map(c => `  - ${c}`).join('\n') || '_aucun_'}\n\n${notFound.length ? `✗ Non trouvés :\n${notFound.map(c => `  - ${c}`).join('\n')}` : ''}`,
  }] };
});

// ═════════════════════════════════════════════════════════════════════
// ═══════════════ INTELLIGENCE LAYER v11 — "Reasoning" ═════════════════
// ═════════════════════════════════════════════════════════════════════

const HYPOTHESES_PATH = 'GalacticBrain/_hypotheses.jsonl';
const TASKS_PATH = 'GalacticBrain/_tasks.json';
const TIMELOG_PATH = 'GalacticBrain/_timelog.jsonl';
const BOOKMARKS_PATH = 'GalacticBrain/_bookmarks.json';
const INDEX_PERSIST_PATH = 'GalacticBrain/_search_index.json';

// ── Persistance de l'index pour bootstrap instantané ──
async function persistIndex() {
  try {
    const idx = await buildIndex();
    const minimal = {
      chunks: idx.chunks.map(c => ({ r: c.repo, p: c.notePath, s: c.section, t: c.text, k: c.keywords })),
      built_at: nowIso(),
    };
    await writeJson(INDEX_PERSIST_PATH, minimal);
    return minimal.chunks.length;
  } catch { return 0; }
}

// Tool 57: reason — multi-hop reasoning sur question ouverte
server.registerTool('reason', {
  title: 'Raisonnement multi-hop',
  description: "Chain-of-thought structuré : décompose une question en hops (recherche → satellites → improvements → décisions), construit la chaîne de raisonnement, conclut. Plus profond que compose_brief.",
  inputSchema: {
    question: z.string(),
    max_hops: z.number().int().min(2).max(5).optional(),
  },
}, async (args) => {
  const maxHops = args.max_hops ?? 3;
  const hops = [];
  // Hop 1 : micro_search sur la question
  const search = await smartSearch(args.question, 5);
  hops.push({
    n: 1, label: 'Recherche sémantique',
    found: search.slice(0, 3).map(r => `${r.repo}/${r.section}`).join(', ') || 'rien',
  });
  // Hop 2 : repos impliqués → improvements ouvertes correspondantes
  const reposInvolved = [...new Set(search.map(r => r.repo))];
  const imp = await cachedImprovements();
  const relatedImp = imp.filter(i => reposInvolved.includes(i.repo) && !i.done).slice(0, 5);
  hops.push({
    n: 2, label: 'Improvements liées',
    found: relatedImp.map(i => `[${i.repo}] ${i.title.slice(0, 50)}`).join(' · ') || 'aucune',
  });
  // Hop 3 : décisions historiques pertinentes
  let decisions = [];
  if (maxHops >= 3) {
    const decRaw = await readNote(DECISIONS_PATH);
    if (decRaw) {
      const qTok = new Set(tokenize(args.question));
      decisions = decRaw.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
        .map(d => {
          let score = 0;
          const dTok = tokenize(d.title + ' ' + d.reason);
          for (const t of dTok) if (qTok.has(t)) score++;
          return { d, score };
        }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 3).map(x => x.d);
      hops.push({
        n: 3, label: 'Décisions historiques',
        found: decisions.map(d => `${d.date.slice(0, 10)} · ${d.title}`).join(' · ') || 'aucune',
      });
    } else {
      hops.push({ n: 3, label: 'Décisions historiques', found: 'aucune (vide)' });
    }
  }
  // Hop 4 : satellites reflection sur le sujet
  if (maxHops >= 4) {
    const sats = await cachedSatellites();
    const qTok = new Set(tokenize(args.question).filter(t => t.length > 3));
    const reflections = sats.filter(s => s.fm.kind === 'reflection')
      .map(s => {
        const sTok = new Set(tokenize(s.body).filter(t => t.length > 3));
        let shared = 0; for (const t of qTok) if (sTok.has(t)) shared++;
        return { s, score: shared / Math.max(1, Math.sqrt(qTok.size * sTok.size)) };
      }).filter(x => x.score > 0.05).sort((a, b) => b.score - a.score).slice(0, 2);
    hops.push({
      n: 4, label: 'Réflexions antérieures',
      found: reflections.map(x => `${x.s.repo}/${path.basename(x.s.path).slice(0, 40)}`).join(' · ') || 'aucune',
    });
  }
  // Synthèse
  const synth = [];
  if (search.length === 0 && relatedImp.length === 0) synth.push('Le brain ne contient pas de signal sur ce sujet. Démarre par une `quick_note` ou un `add_improvement`.');
  else {
    if (search.length) synth.push(`Le sujet apparaît dans **${reposInvolved.join(', ')}**.`);
    if (relatedImp.length) {
      const top = relatedImp[0];
      synth.push(`Action immédiate liée : **[${top.repo}] ${top.title}** (${top.priority}/${top.category}).`);
    }
    if (decisions.length) synth.push(`${decisions.length} décision(s) passée(s) éclairent ce sujet.`);
  }
  return { content: [{ type: 'text', text:
    `# 🧩 Raisonnement : ${args.question}\n\n` +
    hops.map(h => `**Hop ${h.n}** — ${h.label}\n  ${h.found}`).join('\n\n') +
    `\n\n## Synthèse\n${synth.join('\n')}`,
  }] };
});

// Tool 58: compare_repos — side-by-side analytique
server.registerTool('compare_repos', {
  title: 'Comparer 2 repos sur 10 dimensions',
  description: "Side-by-side : language, age, commits 30j, open/done, sats, top topic, health, tests présents, CI présente, README. ~300 tokens.",
  inputSchema: { a: z.string(), b: z.string() },
}, async (args) => {
  const data = await loadData();
  const A = data.repos.find(r => r.name.toLowerCase() === args.a.toLowerCase());
  const B = data.repos.find(r => r.name.toLowerCase() === args.b.toLowerCase());
  if (!A || !B) return { content: [{ type: 'text', text: `❌ Repo introuvable : ${!A ? args.a : args.b}` }], isError: true };
  const sats = await cachedSatellites();
  const imp = await cachedImprovements();
  const now = Date.now();
  const row = (label, va, vb) => `| ${label} | ${va} | ${vb} |`;
  const ageD = r => Math.floor((now - new Date(r.last_pushed).getTime()) / 86400000);
  const impFor = r => imp.filter(i => i.repo === r.name);
  const impA = impFor(A), impB = impFor(B);
  const noteA = await readNote(A.note_path);
  const noteB = await readNote(B.note_path);
  const hasTests = n => n && /test|spec|jest|mocha|vitest|pytest|cargo test/i.test(n);
  const hasCI = n => n && /\.github\/workflows|gitlab-ci|circleci|jenkins/i.test(n);
  return { content: [{ type: 'text', text:
    `# 🆚 ${A.name} vs ${B.name}\n\n` +
    `| Dimension | ${A.name} | ${B.name} |\n|---|---|---|\n` +
    row('Language', A.language ?? '?', B.language ?? '?') + '\n' +
    row('⭐ Stars', A.stars, B.stars) + '\n' +
    row('Age push (j)', ageD(A), ageD(B)) + '\n' +
    row('Topics', A.topics.slice(0, 3).join(',') || '∅', B.topics.slice(0, 3).join(',') || '∅') + '\n' +
    row('Sats Claude', sats.filter(s => s.repo === A.name).length, sats.filter(s => s.repo === B.name).length) + '\n' +
    row('Open imp.', impA.filter(i => !i.done).length, impB.filter(i => !i.done).length) + '\n' +
    row('Done imp.', impA.filter(i => i.done).length, impB.filter(i => i.done).length) + '\n' +
    row('Tests détectés', hasTests(noteA) ? '✓' : '✗', hasTests(noteB) ? '✓' : '✗') + '\n' +
    row('CI détectée', hasCI(noteA) ? '✓' : '✗', hasCI(noteB) ? '✓' : '✗'),
  }] };
});

// Tool 59: what_if — simule l'effet de clore N improvements
server.registerTool('what_if', {
  title: 'Simulation : et si je closais N items ?',
  description: "Renvoie le delta sur le backlog : temps cumulé, repos touchés, gain de health score estimé. Pas de mutation.",
  inputSchema: {
    scenario: z.enum(['close_top_n', 'close_all_critical', 'close_repo']).describe('Type de simulation'),
    n: z.number().int().min(1).max(50).optional(),
    repo: z.string().optional(),
  },
}, async (args) => {
  const all = await cachedImprovements();
  let target = all.filter(i => !i.done);
  if (args.scenario === 'close_all_critical') target = target.filter(i => i.priority === 'critical');
  else if (args.scenario === 'close_repo') {
    if (!args.repo) return { content: [{ type: 'text', text: '❌ repo requis.' }], isError: true };
    target = target.filter(i => i.repo === args.repo);
  } else if (args.scenario === 'close_top_n') {
    target = target.map(i => ({
      ...i,
      score: (PRIORITY_WEIGHT[i.priority] ?? 1) * (CATEGORY_WEIGHT[i.category] ?? 1) / (EFFORT_HOURS[i.effort] ?? 8),
    })).sort((a, b) => b.score - a.score).slice(0, args.n ?? 5);
  }
  if (target.length === 0) return { content: [{ type: 'text', text: '∅ Rien à simuler.' }] };
  const totalH = target.reduce((s, i) => s + (EFFORT_HOURS[i.effort] ?? 8), 0);
  const totalDays = totalH / 6;
  const reposTouched = [...new Set(target.map(i => i.repo))];
  const byPrio = {};
  for (const i of target) byPrio[i.priority] = (byPrio[i.priority] ?? 0) + 1;
  // Health gain estimate : chaque close +2 points sur repo (approximation)
  const healthGain = {};
  for (const r of reposTouched) healthGain[r] = target.filter(i => i.repo === r).length * 2;
  return { content: [{ type: 'text', text:
    `# 🔮 Simulation : ${args.scenario}\n\n` +
    `**Items concernés** : ${target.length}\n` +
    `**Effort cumulé** : ${totalH}h (~${totalDays.toFixed(1)}j)\n` +
    `**Répartition** : ${Object.entries(byPrio).map(([k, v]) => `${k}=${v}`).join(' · ')}\n\n` +
    `**Repos touchés (${reposTouched.length}) — gain health estimé** :\n` +
    Object.entries(healthGain).map(([r, g]) => `- ${r} : +${g} pts`).join('\n'),
  }] };
});

// Tool 60: pattern_learn — détecte biais récurrents
server.registerTool('pattern_learn', {
  title: 'Détecter les biais récurrents',
  description: "Analyse l'historique : sous-estimes-tu toujours testing ? Closes-tu plus vite security ? Quelle catégorie traîne ? ~250 tokens.",
  inputSchema: {},
}, async () => {
  const all = await cachedImprovements();
  const done = all.filter(i => i.done);
  const open = all.filter(i => !i.done);
  if (done.length < 3) return { content: [{ type: 'text', text: 'Pas assez d\'historique (≥3 done items requis).' }] };
  const byCat = {};
  for (const i of all) {
    if (!byCat[i.category]) byCat[i.category] = { open: 0, done: 0, totalEffort: 0 };
    if (i.done) { byCat[i.category].done++; byCat[i.category].totalEffort += EFFORT_HOURS[i.effort] ?? 8; }
    else byCat[i.category].open++;
  }
  const patterns = [];
  for (const [cat, c] of Object.entries(byCat)) {
    if (c.open + c.done < 3) continue;
    const ratio = c.done / (c.open + c.done);
    if (ratio > 0.75 && c.open + c.done >= 4) patterns.push(`⚡ **${cat}** : tu closes vite (${(ratio*100).toFixed(0)}% done).`);
    if (ratio < 0.3 && c.open >= 3) patterns.push(`🐌 **${cat}** : tu accumules (${c.open} open vs ${c.done} done).`);
  }
  // Bias : priorité 'low' qui reste, vs 'critical' fermée vite
  const critDone = done.filter(i => i.priority === 'critical').length;
  const critTotal = all.filter(i => i.priority === 'critical').length;
  const lowOpen = open.filter(i => i.priority === 'low').length;
  if (critTotal > 0) patterns.push(`🔥 Critical fermés : ${critDone}/${critTotal} (${critTotal > 0 ? Math.round(critDone/critTotal*100) : 0}%).`);
  if (lowOpen > 5) patterns.push(`🦴 ${lowOpen} items 'low' ouverts — bruit de fond à purger ?`);
  // Repos avec ratio open/done > 2 (accumulation)
  const byRepo = {};
  for (const i of all) {
    if (!byRepo[i.repo]) byRepo[i.repo] = { open: 0, done: 0 };
    if (i.done) byRepo[i.repo].done++; else byRepo[i.repo].open++;
  }
  const stuck = Object.entries(byRepo).filter(([_, c]) => c.open > c.done * 2 && c.open > 2).map(([r]) => r);
  if (stuck.length) patterns.push(`🚧 Repos en accumulation : ${stuck.join(', ')}.`);
  if (patterns.length === 0) return { content: [{ type: 'text', text: '✓ Pas de pattern marquant. Comportement équilibré.' }] };
  return { content: [{ type: 'text', text: `# 📈 Patterns détectés\n\n${patterns.join('\n')}` }] };
});

// Tool 61: hypothesis — register / check predictions
server.registerTool('hypothesis', {
  title: 'Hypothèses prédictives',
  description: "Log {claim, repo, check_after_days} pour vérifier plus tard. List {open?} sans args.",
  inputSchema: {
    action: z.enum(['log', 'list', 'verify']),
    claim: z.string().optional(),
    repo: z.string().optional(),
    check_after_days: z.number().int().min(1).max(180).optional(),
    id: z.string().optional(),
    outcome: z.enum(['confirmed', 'refuted', 'inconclusive']).optional(),
  },
}, async (args) => {
  const raw = await readNote(HYPOTHESES_PATH);
  let all = raw ? raw.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
  if (args.action === 'log') {
    if (!args.claim) return { content: [{ type: 'text', text: '❌ claim requis.' }], isError: true };
    const id = `h${Date.now().toString(36)}`;
    const entry = { id, date: nowIso(), claim: args.claim, repo: args.repo ?? null, check_after_days: args.check_after_days ?? 30, status: 'open' };
    await fs.writeFile(safeVaultPath(HYPOTHESES_PATH), (raw ?? '') + JSON.stringify(entry) + '\n', 'utf-8');
    return { content: [{ type: 'text', text: `✓ Hypothèse ${id} loggée.` }] };
  }
  if (args.action === 'verify') {
    if (!args.id || !args.outcome) return { content: [{ type: 'text', text: '❌ id + outcome requis.' }], isError: true };
    const idx = all.findIndex(h => h.id === args.id);
    if (idx < 0) return { content: [{ type: 'text', text: `❌ id "${args.id}" non trouvé.` }], isError: true };
    all[idx].status = args.outcome;
    all[idx].verified_at = nowIso();
    await fs.writeFile(safeVaultPath(HYPOTHESES_PATH), all.map(h => JSON.stringify(h)).join('\n') + '\n', 'utf-8');
    return { content: [{ type: 'text', text: `✓ Hypothèse ${args.id} : ${args.outcome}` }] };
  }
  const now = Date.now();
  const open = all.filter(h => h.status === 'open');
  const due = open.filter(h => (now - new Date(h.date).getTime()) > h.check_after_days * 86400000);
  if (open.length === 0) return { content: [{ type: 'text', text: '∅ Aucune hypothèse ouverte.' }] };
  const lines = open.map(h => {
    const ageD = Math.round((now - new Date(h.date).getTime()) / 86400000);
    const tag = due.includes(h) ? '🔔 À vérifier' : `J+${ageD}/${h.check_after_days}`;
    return `**${h.id}** ${tag} ${h.repo ? `[${h.repo}]` : ''}\n  ${h.claim}`;
  });
  return { content: [{ type: 'text', text: `# 🔬 Hypothèses ouvertes (${open.length}, ${due.length} à vérifier)\n\n${lines.join('\n\n')}` }] };
});

// Tool 62: task — multi-step task avec sub-actions
server.registerTool('task', {
  title: 'Tâches multi-étapes',
  description: "create {title, steps[]} | progress {id, step_idx, status} | list | done {id}. Pour orchestrer des chantiers > 1 improvement.",
  inputSchema: {
    action: z.enum(['create', 'progress', 'list', 'done', 'show']),
    id: z.string().optional(),
    title: z.string().optional(),
    steps: z.array(z.string()).optional(),
    step_idx: z.number().int().min(0).optional(),
    status: z.enum(['todo', 'doing', 'done', 'blocked']).optional(),
  },
}, async (args) => {
  const tasks = await readJson(TASKS_PATH, []);
  if (args.action === 'create') {
    if (!args.title || !args.steps) return { content: [{ type: 'text', text: '❌ title + steps requis.' }], isError: true };
    const id = `t${Date.now().toString(36)}`;
    tasks.push({ id, title: args.title, created: nowIso(), steps: args.steps.map(s => ({ label: s, status: 'todo' })) });
    await writeJson(TASKS_PATH, tasks);
    return { content: [{ type: 'text', text: `✓ Tâche ${id} créée avec ${args.steps.length} étapes.` }] };
  }
  if (args.action === 'progress') {
    const t = tasks.find(x => x.id === args.id);
    if (!t) return { content: [{ type: 'text', text: `❌ id ${args.id} non trouvé.` }], isError: true };
    if (args.step_idx === undefined || !t.steps[args.step_idx]) return { content: [{ type: 'text', text: '❌ step_idx invalide.' }], isError: true };
    t.steps[args.step_idx].status = args.status ?? 'done';
    await writeJson(TASKS_PATH, tasks);
    return { content: [{ type: 'text', text: `✓ ${t.title} · étape ${args.step_idx} → ${t.steps[args.step_idx].status}` }] };
  }
  if (args.action === 'done') {
    const idx = tasks.findIndex(x => x.id === args.id);
    if (idx < 0) return { content: [{ type: 'text', text: `❌ id ${args.id} non trouvé.` }], isError: true };
    tasks[idx].completed = nowIso();
    await writeJson(TASKS_PATH, tasks);
    return { content: [{ type: 'text', text: `✓ Tâche ${args.id} clôturée.` }] };
  }
  if (args.action === 'show') {
    const t = tasks.find(x => x.id === args.id);
    if (!t) return { content: [{ type: 'text', text: `❌ id ${args.id}.` }], isError: true };
    const ic = { todo: '◯', doing: '◐', done: '●', blocked: '⊗' };
    return { content: [{ type: 'text', text: `# ${t.title}\n\n${t.steps.map((s, i) => `${ic[s.status]} ${i}. ${s.label}`).join('\n')}` }] };
  }
  // list
  const open = tasks.filter(t => !t.completed);
  if (open.length === 0) return { content: [{ type: 'text', text: '∅ Aucune tâche en cours.' }] };
  return { content: [{ type: 'text', text:
    `# 📋 Tâches (${open.length})\n\n` +
    open.map(t => {
      const dn = t.steps.filter(s => s.status === 'done').length;
      return `**${t.id}** · ${t.title} (${dn}/${t.steps.length})`;
    }).join('\n'),
  }] };
});

// Tool 63: auto_fix — propose patches pour repos manquants CI/tests/README
server.registerTool('auto_fix', {
  title: 'Suggérer des patches drop-in',
  description: "Pour un repo : détecte les manques (CI absent, tests absents, README court) et propose des improvements à créer en lot. Optionnel : --apply pour les créer.",
  inputSchema: {
    repo: z.string(),
    apply: z.boolean().optional(),
  },
}, async (args) => {
  const data = await loadData();
  const repo = data.repos.find(r => r.name.toLowerCase() === args.repo.toLowerCase());
  if (!repo) return { content: [{ type: 'text', text: `❌ ${args.repo} introuvable.` }], isError: true };
  const note = await readNote(repo.note_path);
  const suggestions = [];
  if (!note || !/\.github\/workflows|gitlab-ci|circleci/i.test(note)) {
    suggestions.push({ title: `Ajouter une CI GitHub Actions (lint + tests)`, priority: 'medium', category: 'devops', effort: '1-4h', rationale: 'Aucun workflow CI détecté. Filet de sécurité essentiel pour ne pas régresser.' });
  }
  if (!note || !/test\/|spec\/|jest|mocha|vitest|pytest/i.test(note)) {
    suggestions.push({ title: `Ajouter une couche de tests unitaires`, priority: 'medium', category: 'testing', effort: '1d', rationale: 'Aucun framework de test détecté. Bloque un refactor confiant.' });
  }
  if (!repo.description || repo.description.length < 30) {
    suggestions.push({ title: `Améliorer la description du repo (GitHub)`, priority: 'low', category: 'docs', effort: '<1h', rationale: 'Description absente ou trop courte (<30 chars).' });
  }
  if (note && note.length < 500) {
    suggestions.push({ title: `Étoffer le README (use case, install, exemples)`, priority: 'low', category: 'docs', effort: '1-4h', rationale: 'README < 500 chars : difficile à reprendre pour un futur toi.' });
  }
  if (suggestions.length === 0) return { content: [{ type: 'text', text: `✓ ${repo.name} a déjà CI/tests/README minimum.` }] };
  if (args.apply) {
    const filePath = `GalacticBrain/_improvements/${repo.name}.md`;
    let existing = await readNote(filePath);
    if (!existing) existing = `---\nparent_repo: ${repo.name}\nkind: improvements\ngenerated_by: claude\n---\n\n# ⚙️ Améliorations — ${repo.name}\n\n| Statut | Priorité | Catégorie | Effort | Titre | Rationale | Ajoutée le |\n|--------|----------|-----------|--------|-------|-----------|------------|\n`;
    for (const s of suggestions) {
      existing += `| [ ] | ${s.priority} | ${s.category} | ${s.effort} | ${escapeMd(s.title)} | ${escapeMd(s.rationale)} | ${todayDate()} |\n`;
    }
    await writeNote(filePath, existing);
    return { content: [{ type: 'text', text: `✓ ${suggestions.length} improvements ajoutées à ${repo.name}.` }] };
  }
  return { content: [{ type: 'text', text:
    `# 🩹 Patches suggérés pour ${repo.name}\n\n` +
    suggestions.map((s, i) => `${i + 1}. **[${s.priority}/${s.category}/${s.effort}]** ${s.title}\n   _${s.rationale}_`).join('\n\n') +
    `\n\n_Re-appelle avec \`apply:true\` pour les créer en lot._`,
  }] };
});

// Tool 64: bookmark — épingler des satellites pour accès rapide
server.registerTool('bookmark', {
  title: 'Bookmarks de satellites',
  description: "add {path, label?} | list | remove {path}. Pour épingler des notes consultées souvent.",
  inputSchema: {
    action: z.enum(['add', 'list', 'remove']),
    path: z.string().optional(),
    label: z.string().optional(),
  },
}, async (args) => {
  const bm = await readJson(BOOKMARKS_PATH, []);
  if (args.action === 'add') {
    if (!args.path) return { content: [{ type: 'text', text: '❌ path requis.' }], isError: true };
    if (bm.find(b => b.path === args.path)) return { content: [{ type: 'text', text: 'Déjà bookmarké.' }] };
    bm.push({ path: args.path, label: args.label ?? path.basename(args.path, '.md'), added: nowIso() });
    await writeJson(BOOKMARKS_PATH, bm);
    return { content: [{ type: 'text', text: `✓ ${args.label ?? args.path}` }] };
  }
  if (args.action === 'remove') {
    const idx = bm.findIndex(b => b.path === args.path);
    if (idx < 0) return { content: [{ type: 'text', text: '∅ pas trouvé.' }] };
    bm.splice(idx, 1);
    await writeJson(BOOKMARKS_PATH, bm);
    return { content: [{ type: 'text', text: '✓ retiré.' }] };
  }
  if (bm.length === 0) return { content: [{ type: 'text', text: '∅ aucun bookmark.' }] };
  return { content: [{ type: 'text', text: `# ⭐ Bookmarks (${bm.length})\n\n${bm.map(b => `- ${b.label}\n  ${b.path}`).join('\n')}` }] };
});

// Tool 65: time_log — log temps réel passé sur une improvement
server.registerTool('time_log', {
  title: 'Logger du temps sur une improvement',
  description: "log {repo, title_match, hours} | summary {repo?}. Permet de comparer effort déclaré vs réel pour calibrer pattern_learn.",
  inputSchema: {
    action: z.enum(['log', 'summary']),
    repo: z.string().optional(),
    title_match: z.string().optional(),
    hours: z.number().min(0.1).max(80).optional(),
  },
}, async (args) => {
  if (args.action === 'log') {
    if (!args.repo || !args.title_match || args.hours === undefined) return { content: [{ type: 'text', text: '❌ repo + title_match + hours requis.' }], isError: true };
    const entry = { date: nowIso(), repo: args.repo, title_match: args.title_match, hours: args.hours };
    const existing = await readNote(TIMELOG_PATH);
    await fs.writeFile(safeVaultPath(TIMELOG_PATH), (existing ?? '') + JSON.stringify(entry) + '\n', 'utf-8');
    return { content: [{ type: 'text', text: `✓ ${args.hours}h logué sur ${args.repo}/${args.title_match}` }] };
  }
  const raw = await readNote(TIMELOG_PATH);
  if (!raw) return { content: [{ type: 'text', text: '∅ Aucun log.' }] };
  let entries = raw.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (args.repo) entries = entries.filter(e => e.repo === args.repo);
  const total = entries.reduce((s, e) => s + e.hours, 0);
  const byRepo = {};
  for (const e of entries) byRepo[e.repo] = (byRepo[e.repo] ?? 0) + e.hours;
  const top = Object.entries(byRepo).sort((a, b) => b[1] - a[1]).slice(0, 5);
  return { content: [{ type: 'text', text:
    `# ⏱️ Time log\n\n**Total** : ${total.toFixed(1)}h sur ${entries.length} entrées\n\n` +
    top.map(([r, h]) => `- ${r} : ${h.toFixed(1)}h`).join('\n'),
  }] };
});

// Tool 66: introspect — meta : catalogue compact de TOUS les outils
server.registerTool('introspect', {
  title: 'Catalogue compact de tous les outils',
  description: "Liste les 77 outils MCP groupés par couche, ~150 tokens. À utiliser quand Claude ne sait pas quel outil appeler.",
  inputSchema: {},
}, async () => {
  return { content: [{ type: 'text', text:
    `# 🛠️ Catalogue v${VERSION}\n\n` +
    `**READ (12)** : user_summary, list_repos, get_repo_summary/section/full, search_brain, get_stack/topics, read_note, get_recent_activity, find_similar_repos, compose_brief\n\n` +
    `**WRITE (5)** : add_improvement, check_improvement, list_improvements, delete_improvement, add_conversation\n\n` +
    `**NOTES (6)** : add_reflection, save_session, create_satellite_note, update_satellite, delete_satellite, list_satellites\n\n` +
    `**STATS (2)** : vault_stats, find_duplicates\n\n` +
    `**INTEL v5 (6)** : prioritize, repo_health, cross_repo_insights, daily_brief, link_satellites, consolidation_audit\n\n` +
    `**PREDICTIVE v6 (5)** : pulse, intent, next_action, micro_search, explain_score\n\n` +
    `**PERSIST v7 (6)** : quick_note, session_handoff, pref, since_last_visit, recommend, focus_session\n\n` +
    `**OMNISCIENT v8 (5)** : digest, estimate, anomaly, auto_link, cache_status\n\n` +
    `**COHESIVE v9 (6)** : wake_up, commit_intent, goals, decision, timeline, dry_run\n\n` +
    `**OPERATIONAL v10 (6)** : launch_check, heatmap, deadlines, morning_routine, tag_suggest, bulk_check\n\n` +
    `**REASONING v11 (10)** : reason, compare_repos, what_if, pattern_learn, hypothesis, task, auto_fix, bookmark, time_log, introspect\n\n` +
    `**ADAPTIVE v12 (8)** : calibrate, sprint_plan, dedup_check, weekly_report, cluster_improvements, deep_reason, adaptive_score, insight_summary\n` +
    `  ↳ + BM25 activé sur search_brain / compose_brief / micro_search / reason\n\n` +
    `**Recommandés au démarrage** : wake_up | morning_routine | digest\n` +
    `**v12 nouveautés** : dedup_check avant add_improvement · sprint_plan pour planifier · deep_reason pour raisonner · weekly_report pour le bilan`,
  }] };
});

// ═════════════════════════════════════════════════════════════════════
// ══════════════ INTELLIGENCE LAYER v12 — "ADAPTIVE" ══════════════════
// ═════════════════════════════════════════════════════════════════════
// 8 outils : calibrate, sprint_plan, dedup_check, weekly_report,
// cluster_improvements, deep_reason, adaptive_score, insight_summary
//
// + BM25 (déjà activé dans smartSearch ci-dessus)

const CALIB_KEY = 'effort_calib';

async function getCalibrationMultipliers() {
  const prefs = await readJson(PREFS_PATH, {});
  const raw = prefs[CALIB_KEY];
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

// ─── Tool 70: calibrate ──────────────────────────────────────────
server.registerTool('calibrate', {
  title: 'Calibrer les estimations d\'effort',
  description: "Lit le time_log (heures réelles) vs les improvements (heures déclarées), calcule les ratios par catégorie, et stocke des multiplicateurs dans _prefs. Améliore la précision de sprint_plan et adaptive_score. Appeler après ≥5 entrées dans time_log.",
  inputSchema: {},
}, async () => {
  const raw = await readNote(TIMELOG_PATH);
  if (!raw) return { content: [{ type: 'text', text: '∅ Aucune entrée time_log. Commence avec `time_log action:log`.' }] };
  const entries = raw.split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (entries.length < 3) return { content: [{ type: 'text', text: `Seulement ${entries.length} entrée(s). Minimum 3 pour calibrer.` }] };
  const all = await cachedImprovements();
  const byCategory = {};
  for (const e of entries) {
    const needle = (e.title_match ?? '').toLowerCase();
    const matched = all.find(i => i.title.toLowerCase().includes(needle) && i.repo === e.repo);
    if (!matched) continue;
    const declared = EFFORT_HOURS[matched.effort] ?? 8;
    const cat = matched.category;
    if (!byCategory[cat]) byCategory[cat] = { declared: 0, actual: 0, n: 0 };
    byCategory[cat].declared += declared;
    byCategory[cat].actual += e.hours;
    byCategory[cat].n++;
  }
  if (Object.keys(byCategory).length === 0) {
    return { content: [{ type: 'text', text: '∅ Aucun match time_log ↔ improvement. Vérifie que title_match correspond au titre.' }] };
  }
  const multipliers = {};
  const lines = [];
  for (const [cat, v] of Object.entries(byCategory)) {
    if (v.n < 2) { lines.push(`- **${cat}** : ${v.n} entrée — insuffisant (≥2)`); continue; }
    const mult = Math.round((v.actual / Math.max(0.1, v.declared)) * 100) / 100;
    multipliers[cat] = mult;
    const bias = mult > 1.1 ? '⬆ sous-estimé' : mult < 0.9 ? '⬇ sur-estimé' : '✓ calibré';
    lines.push(`- **${cat}** : ×${mult} ${bias} (${v.actual.toFixed(1)}h réel / ${v.declared.toFixed(1)}h déclaré, n=${v.n})`);
  }
  const prefs = await readJson(PREFS_PATH, {});
  prefs[CALIB_KEY] = JSON.stringify(multipliers);
  await writeJson(PREFS_PATH, prefs);
  return { content: [{ type: 'text', text:
    `# ⚖️ Calibration sauvegardée\n\n${lines.join('\n')}\n\n` +
    `_Multiplicateurs utilisés automatiquement par sprint_plan et adaptive_score._`,
  }] };
});

// ─── Tool 71: sprint_plan ─────────────────────────────────────────
server.registerTool('sprint_plan', {
  title: 'Planifier un sprint N jours',
  description: "Pack le backlog en un plan jour-par-jour (6h productives/j). Utilise les heures calibrées si disponibles. Minimise les context-switches en groupant par repo. ~300 tokens.",
  inputSchema: {
    days: z.number().min(1).max(14).describe('Nombre de jours de sprint'),
    repo: z.string().optional().describe('Limiter à un repo'),
    min_priority: z.enum(['critical', 'high', 'medium', 'low']).optional(),
  },
}, async (args) => {
  const budgetTotal = args.days * 6;
  const all = await cachedImprovements();
  let pool = all.filter(i => !i.done);
  if (args.repo) pool = pool.filter(i => i.repo.toLowerCase() === args.repo.toLowerCase());
  const priorities = ['critical', 'high', 'medium', 'low'];
  const minIdx = priorities.indexOf(args.min_priority ?? 'low');
  pool = pool.filter(i => priorities.indexOf(i.priority) <= minIdx);
  const calib = await getCalibrationMultipliers();
  const hasCalib = Object.keys(calib).length > 0;
  // Score chaque item avec effort calibré
  const scored = pool.map(i => {
    const baseH = EFFORT_HOURS[i.effort] ?? 8;
    const calibH = baseH * (calib[i.category] ?? 1.0);
    const pw = PRIORITY_WEIGHT[i.priority] ?? 1;
    const cw = CATEGORY_WEIGHT[i.category] ?? 1;
    return { ...i, calibH, score: (pw * cw) / calibH };
  }).sort((a, b) => b.score - a.score);
  // Greedy knapsack par jour
  const dayBudget = 6;
  const days = [];
  let usedH = 0;
  let currentDay = { n: 1, items: [], hoursUsed: 0 };
  for (const item of scored) {
    if (usedH + item.calibH > budgetTotal * 1.05) continue;
    if (currentDay.hoursUsed + item.calibH > dayBudget * 1.1) {
      if (currentDay.items.length > 0) { days.push(currentDay); }
      if (days.length >= args.days) break;
      currentDay = { n: days.length + 1, items: [], hoursUsed: 0 };
    }
    currentDay.items.push(item);
    currentDay.hoursUsed += item.calibH;
    usedH += item.calibH;
  }
  if (currentDay.items.length > 0) days.push(currentDay);
  if (days.length === 0) return { content: [{ type: 'text', text: `∅ Aucune tâche dans le budget de ${args.days}j.` }] };
  const lines = days.slice(0, args.days).map(d => {
    const items = d.items.map(i =>
      `  - **[${i.repo}]** ${i.title.slice(0, 60)} _(${i.priority}/${i.category}, ${i.calibH.toFixed(1)}h)_`
    ).join('\n');
    return `### Jour ${d.n} — ${d.hoursUsed.toFixed(1)}h\n${items}`;
  });
  return { content: [{ type: 'text', text:
    `# 📅 Sprint ${args.days}j — ${usedH.toFixed(1)}/${budgetTotal}h planifiées\n` +
    `${hasCalib ? '_Effort calibré depuis time_log_\n' : '_Sans calibration — appelle `calibrate` après time_logs_\n'}\n` +
    lines.join('\n\n'),
  }] };
});

// ─── Tool 72: dedup_check ─────────────────────────────────────────
server.registerTool('dedup_check', {
  title: 'Vérifier les doublons avant add_improvement',
  description: "Calcule la similarité Jaccard (titre + rationale) entre une nouvelle amélioration et toutes les existantes pour le repo. Retourne les matches >40%. Appeler AVANT add_improvement pour éviter les doublons silencieux.",
  inputSchema: {
    repo: z.string(),
    title: z.string(),
    rationale: z.string().optional(),
    threshold: z.number().min(0.2).max(0.95).optional(),
  },
}, async (args) => {
  const { repo, settings } = await resolveRepo(args.repo);
  const filePath = `${settings.improvementsFolder}/${repo.name}.md`;
  const existing = await readNote(filePath);
  if (!existing) return { content: [{ type: 'text', text: `✓ Aucune amélioration pour ${repo.name} — libre d'ajouter.` }] };
  const threshold = args.threshold ?? 0.40;
  const newTokens = new Set(tokenize((args.title + ' ' + (args.rationale ?? '')).toLowerCase()).filter(t => t.length > 2));
  const rows = existing.split('\n').filter(l => l.startsWith('| [ ]') || l.startsWith('| [x]'));
  const matches = [];
  for (const row of rows) {
    const parsed = parseImprovementRow(row);
    if (!parsed) continue;
    const existTokens = new Set(tokenize((parsed.title + ' ' + parsed.rationale).toLowerCase()).filter(t => t.length > 2));
    let inter = 0;
    for (const t of newTokens) if (existTokens.has(t)) inter++;
    const union = newTokens.size + existTokens.size - inter;
    const sim = union > 0 ? inter / union : 0;
    if (sim >= threshold) matches.push({ parsed, sim });
  }
  if (matches.length === 0) {
    return { content: [{ type: 'text', text: `✓ Aucun doublon (threshold=${threshold}). Tu peux ajouter.` }] };
  }
  matches.sort((a, b) => b.sim - a.sim);
  const lines = matches.map(m =>
    `- sim **${(m.sim * 100).toFixed(0)}%** · ${m.parsed.done ? '✅' : '⏸️'} [${m.parsed.priority}/${m.parsed.category}]\n  _${m.parsed.title}_`
  );
  return { content: [{ type: 'text', text:
    `# ⚠️ Doublons probables pour "${args.title}"\n\n${lines.join('\n\n')}\n\n` +
    `_Si réellement distinct, continue avec \`add_improvement\`. Sinon, complète l'existant._`,
  }] };
});

// ─── Tool 73: weekly_report ───────────────────────────────────────
server.registerTool('weekly_report', {
  title: 'Rapport hebdomadaire complet',
  description: "Synthèse des 7 derniers jours : commits, satellites créés, améliorations ajoutées, backlog critique, deadlines, plan semaine prochaine. ~500 tokens.",
  inputSchema: {
    weeks_back: z.number().int().min(1).max(4).optional(),
  },
}, async (args) => {
  const weeksBack = args.weeks_back ?? 1;
  const since = Date.now() - weeksBack * 7 * 86400000;
  const [data, sats, imp, goals] = await Promise.all([
    loadData(), cachedSatellites(), cachedImprovements(), readJson(GOALS_PATH, []),
  ]);
  const now = Date.now();
  const activRepos = data.repos.filter(r => new Date(r.last_pushed).getTime() > since)
    .sort((a, b) => b.last_pushed.localeCompare(a.last_pushed));
  const newSats = sats.filter(s => s.mtime > since).sort((a, b) => b.mtime - a.mtime);
  const recentAdded = imp.filter(i => !i.done && i.date && new Date(i.date).getTime() > since);
  const openCrit = imp.filter(i => !i.done && i.priority === 'critical');
  const doneLifttime = imp.filter(i => i.done).length;
  const stagnant = data.repos.filter(r =>
    (now - new Date(r.last_pushed).getTime()) > 14 * 86400000 &&
    imp.filter(i => i.repo === r.name && !i.done).length > 0
  );
  const urgent = goals.filter(g => !g.done && g.deadline)
    .map(g => ({ ...g, days: Math.round((new Date(g.deadline).getTime() - now) / 86400000) }))
    .filter(g => g.days <= 14).sort((a, b) => a.days - b.days);
  const intentScore = {};
  for (const r of data.repos) {
    const age = now - new Date(r.last_pushed).getTime();
    if (age < 7 * 86400000) intentScore[r.name] = 1 - age / (7 * 86400000);
  }
  const topNext = imp.filter(i => !i.done).map(i => ({
    ...i,
    score: ((PRIORITY_WEIGHT[i.priority] ?? 1) * (CATEGORY_WEIGHT[i.category] ?? 1) / (EFFORT_HOURS[i.effort] ?? 8)) * (1 + (intentScore[i.repo] ?? 0)),
  })).sort((a, b) => b.score - a.score).slice(0, 3);
  const startDate = new Date(since).toISOString().slice(0, 10);
  return { content: [{ type: 'text', text:
    `# 📊 Rapport ${startDate} → ${todayDate()}\n\n` +
    `## 🔥 Repos actifs (${activRepos.length})\n${activRepos.slice(0, 6).map(r => `- ${r.name} [${r.language ?? '?'}]`).join('\n') || '_aucun_'}\n\n` +
    `## 📝 Notes créées (${newSats.length})\n${newSats.slice(0, 5).map(s => `- [${s.repo}] ${path.basename(s.path, '.md').slice(0, 50)}`).join('\n') || '_aucune_'}\n\n` +
    `## ➕ Améliorations ajoutées (${recentAdded.length})\n${recentAdded.slice(0, 5).map(i => `- [${i.repo}/${i.priority}] ${i.title.slice(0, 60)}`).join('\n') || '_aucune_'}\n\n` +
    `## ✅ Total faites (lifetime : ${doneLifttime})\n\n` +
    (openCrit.length ? `## ⚠️ Criticals ouverts (${openCrit.length})\n${openCrit.map(i => `- **${i.repo}** · ${i.title}`).join('\n')}\n\n` : '') +
    (stagnant.length ? `## 💤 Stagnants avec backlog\n${stagnant.map(r => `- ${r.name}`).join(', ')}\n\n` : '') +
    (urgent.length ? `## ⏰ Échéances ≤14j\n${urgent.map(g => `- J${g.days >= 0 ? '-' + g.days : '+' + (-g.days) + ' retard'} · ${g.title}`).join('\n')}\n\n` : '') +
    `## 🎯 Plan semaine prochaine\n${topNext.map((i, n) => `${n + 1}. **[${i.repo}]** ${i.title.slice(0, 70)} _(${i.priority}/${i.category})_`).join('\n') || '_backlog vide_'}`,
  }] };
});

// ─── Tool 74: cluster_improvements ───────────────────────────────
server.registerTool('cluster_improvements', {
  title: 'Clustering sémantique des améliorations',
  description: "Regroupe les améliorations ouvertes par similarité Jaccard (tokens titre + rationale + catégorie). Révèle des clusters thématiques à traiter ensemble pour maximiser l'efficacité. ~200 tokens.",
  inputSchema: {
    repo: z.string().optional(),
    threshold: z.number().min(0.15).max(0.8).optional(),
    min_cluster_size: z.number().int().min(2).max(10).optional(),
  },
}, async (args) => {
  const all = await cachedImprovements();
  let pool = all.filter(i => !i.done);
  if (args.repo) pool = pool.filter(i => i.repo.toLowerCase() === args.repo.toLowerCase());
  if (pool.length < 3) return { content: [{ type: 'text', text: `∅ Trop peu d'items (${pool.length}) pour clustériser (min 3).` }] };
  const threshold = args.threshold ?? 0.25;
  const minSize = args.min_cluster_size ?? 2;
  const tokenized = pool.map(i => ({
    ...i,
    tokens: new Set(tokenize(i.title + ' ' + i.rationale + ' ' + i.category).filter(t => t.length > 2)),
  }));
  // Single-linkage clustering (greedy)
  const assigned = new Array(pool.length).fill(-1);
  const clusterMap = new Map();
  let nextCluster = 0;
  for (let i = 0; i < tokenized.length; i++) {
    if (assigned[i] !== -1) continue;
    const cluster = nextCluster++;
    assigned[i] = cluster;
    clusterMap.set(cluster, [i]);
    for (let j = i + 1; j < tokenized.length; j++) {
      if (assigned[j] !== -1) continue;
      let inter = 0;
      for (const t of tokenized[i].tokens) if (tokenized[j].tokens.has(t)) inter++;
      const union = tokenized[i].tokens.size + tokenized[j].tokens.size - inter;
      const sim = union > 0 ? inter / union : 0;
      if (sim >= threshold) { assigned[j] = cluster; clusterMap.get(cluster).push(j); }
    }
  }
  const clusters = [...clusterMap.entries()]
    .filter(([_, idxs]) => idxs.length >= minSize)
    .sort((a, b) => b[1].length - a[1].length);
  if (clusters.length === 0) return { content: [{ type: 'text', text: `∅ Aucun cluster ≥${minSize} (threshold=${threshold}). Essaie un threshold plus bas.` }] };
  const lines = clusters.map(([_, idxs], ci) => {
    const items = idxs.map(i => tokenized[i]);
    const totalH = items.reduce((s, i) => s + (EFFORT_HOURS[i.effort] ?? 8), 0);
    const cats = [...new Set(items.map(i => i.category))];
    return `### Cluster ${ci + 1} — ${items.length} items · ${totalH}h · [${cats.join('/')}]\n` +
      items.map(i => `  - **[${i.repo}/${i.priority}]** ${i.title.slice(0, 55)}`).join('\n');
  });
  return { content: [{ type: 'text', text:
    `# 🧩 Clusters d'améliorations (threshold=${threshold})\n\n${lines.join('\n\n')}\n\n` +
    `_${clusters.length} cluster(s). Utilise \`sprint_plan\` pour planifier un cluster._`,
  }] };
});

// ─── Tool 75: deep_reason ─────────────────────────────────────────
server.registerTool('deep_reason', {
  title: 'Raisonnement profond avec chaîne d\'évidence',
  description: "Version avancée de reason : construit une chaîne d'évidence (notes BM25 + décisions + hypothèses + improvements), attribue un score de confiance 0-100, détecte les contradictions, et formule une recommendation actionnable. ~400 tokens.",
  inputSchema: {
    question: z.string(),
    depth: z.enum(['shallow', 'medium', 'deep']).optional(),
  },
}, async (args) => {
  const depth = args.depth ?? 'medium';
  const searchLimit = depth === 'shallow' ? 3 : depth === 'medium' ? 6 : 10;
  const evidence = [];
  const contradictions = [];
  const qTok = new Set(tokenize(args.question).filter(t => t.length > 2));

  // Phase 1 : BM25 search
  const searchHits = await smartSearch(args.question, searchLimit);
  for (const h of searchHits) {
    evidence.push({ type: 'note', weight: Math.min(h.score / 5, 1), source: `${h.repo}/${h.section}`, excerpt: h.excerpt.slice(0, 100) });
  }

  // Phase 2 : improvements liées
  const imp = await cachedImprovements();
  const relImp = imp.filter(i => tokenize(i.title + ' ' + i.rationale).some(t => qTok.has(t))).slice(0, 5);
  for (const i of relImp) {
    evidence.push({ type: i.done ? 'resolved' : 'open', weight: i.done ? 0.4 : 0.6, source: `${i.repo}/${i.category}`, excerpt: i.title.slice(0, 80) });
  }

  // Phase 3 : décisions historiques
  if (depth !== 'shallow') {
    const decRaw = await readNote(DECISIONS_PATH);
    if (decRaw) {
      const decisions = decRaw.split('\n').filter(Boolean)
        .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
        .filter(d => tokenize(d.title + ' ' + (d.reason ?? '')).some(t => qTok.has(t))).slice(0, 3);
      for (const d of decisions) {
        evidence.push({ type: 'decision', weight: 0.8, source: `${d.date?.slice(0, 10)} [${d.repo ?? 'cross'}]`, excerpt: (d.title + ' — ' + (d.reason ?? '')).slice(0, 80) });
      }
    }
  }

  // Phase 4 : hypothèses (deep seulement)
  if (depth === 'deep') {
    const hypRaw = await readNote(HYPOTHESES_PATH);
    if (hypRaw) {
      const hyps = hypRaw.split('\n').filter(Boolean)
        .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
        .filter(h => tokenize(h.claim ?? '').some(t => qTok.has(t))).slice(0, 2);
      for (const h of hyps) {
        const entry = { type: 'hypothesis', weight: 0.3, source: `h:${h.id}`, excerpt: (h.claim ?? '').slice(0, 80) };
        if (h.status === 'refuted') contradictions.push(entry); else evidence.push(entry);
      }
    }
  }

  // Score de confiance
  const evidenceWeight = evidence.reduce((s, e) => s + e.weight, 0);
  const rawConf = Math.min(evidenceWeight / Math.max(searchLimit * 0.8, 1), 1);
  const confidence = Math.max(0, Math.round((rawConf - contradictions.length * 0.1) * 100));
  const confLabel = confidence >= 70 ? '🟢 Haute' : confidence >= 40 ? '🟡 Moyenne' : '🔴 Basse';

  // Synthèse
  const reposInvolved = [...new Set([...searchHits.map(h => h.repo), ...relImp.map(i => i.repo)])];
  const openRel = relImp.filter(i => !i.done);
  const synth = [];
  if (reposInvolved.length) synth.push(`Le sujet touche : **${reposInvolved.join(', ')}**.`);
  if (evidence.some(e => e.type === 'decision')) synth.push('Des décisions architecturales documentées sont pertinentes.');
  if (openRel.length) {
    const top = openRel.sort((a, b) => (PRIORITY_WEIGHT[b.priority] ?? 0) - (PRIORITY_WEIGHT[a.priority] ?? 0))[0];
    synth.push(`Action directe : **[${top.repo}] ${top.title}** _(${top.priority})_.`);
  }
  if (contradictions.length) synth.push(`⚠️ ${contradictions.length} contradiction(s) avec des hypothèses précédentes.`);
  if (!evidence.length) synth.push('Vault sans signal sur ce sujet — commence par `quick_note` ou `add_improvement`.');

  return { content: [{ type: 'text', text:
    `# 🧠 Deep Reason : ${args.question.slice(0, 60)}\n\n` +
    `**Confiance** : ${confidence}/100 ${confLabel} · ${evidence.length} preuves · ${contradictions.length} contradictions\n\n` +
    `## Chaîne d'évidence\n${evidence.slice(0, 6).map(e => `  - [${e.type}] ${e.source} · _${e.excerpt}_`).join('\n') || '_aucune_'}\n\n` +
    (contradictions.length ? `## Contradictions\n${contradictions.map(e => `  - ⚡ [${e.type}] ${e.source} · _${e.excerpt}_`).join('\n')}\n\n` : '') +
    `## Synthèse\n${synth.join('\n') || '_Données insuffisantes._'}\n\n` +
    `_depth=${depth} · Pour enrichir : \`deep_reason depth:deep\` ou alimente le vault._`,
  }] };
});

// ─── Tool 76: adaptive_score ─────────────────────────────────────
server.registerTool('adaptive_score', {
  title: 'Priorités calibrées (vs statiques)',
  description: "Comme prioritize mais utilise les multiplicateurs d'effort calibrés depuis time_log. Affiche le delta vs scoring standard (↑ = monte, ↓ = descend). Requiert une calibration préalable via `calibrate`.",
  inputSchema: {
    limit: z.number().int().min(1).max(20).optional(),
    repo: z.string().optional(),
  },
}, async (args) => {
  const all = await cachedImprovements();
  let open = all.filter(i => !i.done);
  if (args.repo) open = open.filter(i => i.repo.toLowerCase() === args.repo.toLowerCase());
  if (open.length === 0) return { content: [{ type: 'text', text: '∅ Aucun item ouvert.' }] };
  const calib = await getCalibrationMultipliers();
  const hasCalib = Object.keys(calib).length > 0;
  const scored = open.map(i => {
    const pw = PRIORITY_WEIGHT[i.priority] ?? 1;
    const cw = CATEGORY_WEIGHT[i.category] ?? 1;
    const baseH = EFFORT_HOURS[i.effort] ?? 8;
    const calibH = baseH * (calib[i.category] ?? 1.0);
    const standardScore = (pw * cw) / baseH;
    const adaptiveScore = (pw * cw) / calibH;
    return { ...i, standardScore, adaptiveScore, calibH, delta: adaptiveScore - standardScore };
  }).sort((a, b) => b.adaptiveScore - a.adaptiveScore).slice(0, args.limit ?? 10);
  const lines = scored.map((i, n) => {
    const delta = i.delta > 0.1 ? ` ↑+${i.delta.toFixed(1)}` : i.delta < -0.1 ? ` ↓${i.delta.toFixed(1)}` : '';
    const calibNote = hasCalib && calib[i.category] ? ` (×${calib[i.category]} calib)` : '';
    return `**${n + 1}. ${i.repo}** · _${i.priority}/${i.category}_ · score **${i.adaptiveScore.toFixed(2)}**${delta}\n   ${i.title.slice(0, 70)}\n   _${i.effort} → ${i.calibH.toFixed(1)}h réel estimé${calibNote}_`;
  });
  return { content: [{ type: 'text', text:
    `# 🎯 Priorités adaptatives${hasCalib ? ' (calibrées)' : ' (non calibrées — identique à prioritize)'}\n\n` +
    lines.join('\n\n') +
    `\n\n_↑ = plus urgent qu'estimé, ↓ = moins. Lance \`calibrate\` pour activer._`,
  }] };
});

// ─── Tool 77: insight_summary ─────────────────────────────────────
server.registerTool('insight_summary', {
  title: 'Résumé narratif d\'un sujet',
  description: "Génère un résumé en prose (non une liste) sur un sujet en combinant BM25 search, improvements, et décisions. Plus lisible que compose_brief pour comprendre rapidement l'état d'un sujet. ~200 tokens.",
  inputSchema: {
    topic: z.string(),
    repo: z.string().optional(),
  },
}, async (args) => {
  const hits = await smartSearch(args.topic, 6);
  const imp = await cachedImprovements();
  const qTok = new Set(tokenize(args.topic).filter(t => t.length > 2));
  let relImp = imp.filter(i => {
    if (args.repo && i.repo.toLowerCase() !== args.repo.toLowerCase()) return false;
    return tokenize(i.title + ' ' + i.rationale).some(t => qTok.has(t));
  });
  const repos = [...new Set([...hits.map(h => h.repo), ...relImp.map(i => i.repo)])];
  const openImp = relImp.filter(i => !i.done);
  const doneImp = relImp.filter(i => i.done);
  if (hits.length === 0 && openImp.length === 0) {
    return { content: [{ type: 'text', text: `∅ Pas de matériel sur "${args.topic}". Commence par \`quick_note\` ou une session active.` }] };
  }
  const parts = [];
  if (repos.length > 0) {
    parts.push(`Le sujet **"${args.topic}"** est présent dans ${repos.length === 1 ? `**${repos[0]}**` : `**${repos.join('**, **')}**`}.`);
  }
  if (hits.length > 0) {
    const top = hits[0];
    parts.push(`Documentation principale dans \`${top.repo}/${top.section}\` (BM25 score: ${top.score}).`);
    if (top.excerpt.length > 20) parts.push(`> _${top.excerpt.slice(0, 120).replace(/\n/g, ' ')}…_`);
  }
  if (openImp.length > 0) {
    const best = openImp.sort((a, b) => (PRIORITY_WEIGHT[b.priority] ?? 0) - (PRIORITY_WEIGHT[a.priority] ?? 0))[0];
    parts.push(`${openImp.length} amélioration(s) ouverte(s) — la plus urgente : **${best.title}** _(${best.priority}/${best.category})_.`);
  }
  if (doneImp.length > 0) parts.push(`${doneImp.length} item(s) déjà résolus montrent une progression.`);
  parts.push(openImp.length > 0
    ? `→ **Prochaine action** : \`list_improvements ${repos[0]}\` puis traiter la priorité ${openImp[0]?.priority}.`
    : `→ **Statut** : stable, pas d'action immédiate identifiée.`
  );
  return { content: [{ type: 'text', text: `# 💡 "${args.topic}"\n\n${parts.join('\n\n')}` }] };
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Préchauffe l'index pour bootstrap instantané
  persistIndex().then(n => console.error(`   Index préchargé : ${n} chunks`)).catch(() => {});
  console.error(`🌌 Galactic Brain MCP v${VERSION} — v5..v12 (intel + predictive + persistent + omniscient + cohesive + operational + reasoning + adaptive)`);
  console.error(`   Vault : ${VAULT_RESOLVED}`);
  console.error(`   Tools : 77 · v12 ajoute : BM25 search, calibrate, sprint_plan, dedup_check, weekly_report, cluster_improvements, deep_reason, adaptive_score, insight_summary`);
}

main().catch(e => {
  console.error('Fatal:', e);
  process.exit(1);
});