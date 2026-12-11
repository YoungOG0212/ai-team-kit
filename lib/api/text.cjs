'use strict';

const fs = require('fs');
const path = require('path');

const PROSE_EXTENSIONS = new Set(['.md', '.mdx', '.markdown', '.rst', '.txt', '.adoc']);

function isProseFile(filePath) {
  return PROSE_EXTENSIONS.has(path.extname(String(filePath || '')).toLowerCase());
}

function isShortChatterLine(lines) {
  const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
  if (nonEmpty.length > 1) return false;
  // Markdown structure (headings, lists, quotes, tables) means it is real content, not model chatter
  return nonEmpty.every((l) => !/^(#|[-*+]\s|>|\||\d+\.\s)/.test(l));
}

/**
 * Remove the wrapper fence a model puts around a whole file.
 * - Exact wrapper (output is one fenced block): always stripped.
 * - `loose` mode: also unwrap a single block surrounded by at most one short chatter line on each side
 *   (e.g. "Here is the file:" / "Done!"). Anything else is returned untouched so real content that
 *   merely contains a code block (Markdown docs, template strings) is never truncated.
 */
function stripOuterCodeFences(text, { loose = true } = {}) {
  const trimmed = String(text || '').trim();
  const exact = trimmed.match(/^```[^\r\n]*\r?\n([\s\S]*?)\r?\n```$/);
  if (exact) return exact[1];
  if (!loose) return text;
  const blocks = [...trimmed.matchAll(/```[^\r\n]*\r?\n([\s\S]*?)\r?\n```/g)];
  if (blocks.length !== 1) return text;
  const block = blocks[0];
  const before = trimmed.slice(0, block.index).split(/\r?\n/);
  const after = trimmed.slice(block.index + block[0].length).split(/\r?\n/);
  if (isShortChatterLine(before) && isShortChatterLine(after)) return block[1];
  return text;
}

function fileBlock(name, content) {
  return `=== FILE: ${name} ===\n${content}\n=== END FILE: ${name} ===`;
}

function readFilesBlock(cwd, filePaths) {
  return filePaths.map((fp) => fileBlock(fp, fs.readFileSync(path.resolve(cwd, fp), 'utf8'))).join('\n\n');
}

function buildSystemWithContext(cwd, baseSystem, contextFiles) {
  const ctxBlock = readFilesBlock(cwd, contextFiles);
  if (!ctxBlock) return baseSystem;
  return `${baseSystem}\n\nUse the following shared project context/conventions as reference:\n\n${ctxBlock}`;
}

function writeOutput(cwd, outPath, content, stripFences) {
  const finalContent = stripFences ? stripOuterCodeFences(content, { loose: !isProseFile(outPath) }) : content;
  const abs = path.resolve(cwd, outPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, finalContent, 'utf8');
  return abs;
}

/** Prompt tokens served from the provider's prefix cache (DeepSeek and OpenAI report it differently). */
function cacheHitTokens(usage) {
  return usage.prompt_cache_hit_tokens || usage.prompt_tokens_details?.cached_tokens || 0;
}

function formatUsage(usage) {
  if (!usage) return '';
  const hit = cacheHitTokens(usage);
  const miss = usage.prompt_cache_miss_tokens ?? 0;
  const cachePart = hit || miss ? `, cache_hit=${hit}, cache_miss=${miss}` : '';
  return `prompt=${usage.prompt_tokens}, completion=${usage.completion_tokens}, total=${usage.total_tokens}${cachePart}`;
}

module.exports = {
  isProseFile,
  stripOuterCodeFences,
  fileBlock,
  readFilesBlock,
  buildSystemWithContext,
  writeOutput,
  cacheHitTokens,
  formatUsage,
};
