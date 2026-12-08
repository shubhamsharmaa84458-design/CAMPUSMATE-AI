import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import fetch from "node-fetch";
import { Pool } from 'pg';
import rateLimit from "express-rate-limit";
import fs from "fs";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import path from "path";
import { fileURLToPath } from "url";
import multer from "multer";
import nodemailer from "nodemailer";
import { PDFParse } from "pdf-parse";
import { inflateSync } from "zlib";
import { createHash, createHmac, randomInt, timingSafeEqual } from "crypto";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '.env') });

const app = express();
app.set('trust proxy', 1);
const projectRoot = path.resolve(__dirname, '..');
app.use(cors({ origin: process.env.CLIENT_ORIGIN ? process.env.CLIENT_ORIGIN.split(',').map((v) => v.trim()) : true }));
app.use(express.json());
const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (_req, file, cb) => cb(null, file.mimetype === 'application/pdf'),
});
const screenshotUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype.startsWith('image/') || file.mimetype === 'application/pdf'),
});

const OPENAI_KEY = process.env.OPENAI_API_KEY;
const hasOpenAIKey = Boolean(OPENAI_KEY && !OPENAI_KEY.startsWith('replace-with-'));
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const hasGeminiKey = Boolean(GEMINI_KEY && !GEMINI_KEY.startsWith('replace-with-'));
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.6-flash';
const AI_RATE_LIMIT_MESSAGE = 'All AI providers are currently rate-limited, please try again in a minute';
const aiRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  limit: 15,
  keyGenerator: (req) => req.user?.email || req.ip || 'anonymous',
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many AI requests. Please wait a minute before trying again.' },
});
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error("JWT_SECRET must be set to a random value of at least 32 characters.");
  process.exit(1);
}
if (!hasOpenAIKey) {
  console.warn("Warning: OPENAI_API_KEY is missing or still a placeholder. Configure server/.env before using AI.");
}

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function sendSse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function parseRetryDelayMs(response, body) {
  const header = response?.headers?.get?.('retry-after');
  if (header) {
    const sec = Number(header);
    if (Number.isFinite(sec) && sec > 0) return sec * 1000;
  }
  if (body) {
    const details = body?.error?.details;
    if (Array.isArray(details)) {
      const info = details.find((item) => item?.retryDelay || item?.['@type']?.includes('RetryInfo'));
      if (info?.retryDelay) {
        const match = String(info.retryDelay).match(/^([0-9.]+)\s*s?$/i);
        if (match) {
          const sec = parseFloat(match[1]);
          if (Number.isFinite(sec) && sec > 0) return sec * 1000;
        }
      }
    }
  }
  return 1000;
}

async function requestProvider(provider, url, options, route = 'request') {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response;
    try {
      response = await fetch(url, options);
    } catch (error) {
      console.error(`[AI] ${provider} network error on ${route}:`, error.message || error);
      throw error;
    }

    if (response.status !== 429) {
      if (response.ok) {
        console.log(`[AI] ${provider} served ${route}`);
      } else {
        console.warn(`[AI] ${provider} returned status ${response.status} on ${route}`);
      }
      return response;
    }

    // response.status is 429
    if (attempt === 1) {
      console.warn(`[AI] ${provider} rate-limited (429) after retry on ${route}; falling through to next provider`);
      return response;
    }

    let retryDelay = 1000;
    try {
      const cloned = response.clone();
      const body = await cloned.json().catch(() => null);
      retryDelay = parseRetryDelayMs(response, body);
    } catch {
      // response body could not be parsed as json
    }

    const delay = Math.min(Math.max(Math.round(retryDelay), 500), 5000);
    console.warn(`[AI] ${provider} returned 429 on ${route}; retrying in ${delay}ms...`);
    await wait(delay);
  }
}

function rateLimitError(res) {
  if (res.headersSent) {
    sendSse(res, { type: 'error', body: AI_RATE_LIMIT_MESSAGE });
    return res.end();
  }
  return res.status(429).json({ error: AI_RATE_LIMIT_MESSAGE });
}

// Keep persistent files next to the server regardless of the process cwd.
const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const USERS_FILE = path.join(dataDir, 'users.json');
const MESSAGES_FILE = path.join(dataDir, 'messages.json');
const QUIZ_HISTORY_FILE = path.join(dataDir, 'quiz-history.json');
const FINANCE_FILE = path.join(dataDir, 'finance.json');
if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, JSON.stringify({}), 'utf8');
if (!fs.existsSync(MESSAGES_FILE)) fs.writeFileSync(MESSAGES_FILE, JSON.stringify({}), 'utf8');
if (!fs.existsSync(QUIZ_HISTORY_FILE)) fs.writeFileSync(QUIZ_HISTORY_FILE, JSON.stringify({}), 'utf8');
if (!fs.existsSync(FINANCE_FILE)) fs.writeFileSync(FINANCE_FILE, JSON.stringify({}), 'utf8');

function loadAllUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8') || '{}'); } catch { return {}; }
}
function saveAllUsers(obj) { fs.writeFileSync(USERS_FILE, JSON.stringify(obj, null, 2), 'utf8'); }
function loadAllMessages() { try { return JSON.parse(fs.readFileSync(MESSAGES_FILE, 'utf8') || '{}'); } catch { return {}; } }
function saveAllMessages(obj) { fs.writeFileSync(MESSAGES_FILE, JSON.stringify(obj, null, 2), 'utf8'); }
function loadQuizHistory() { try { return JSON.parse(fs.readFileSync(QUIZ_HISTORY_FILE, 'utf8') || '{}'); } catch { return {}; } }
function saveQuizHistory(history) { fs.writeFileSync(QUIZ_HISTORY_FILE, JSON.stringify(history, null, 2), 'utf8'); }
function loadFinance() { try { return JSON.parse(fs.readFileSync(FINANCE_FILE, 'utf8') || '{}'); } catch { return {}; } }
function saveFinance(finance) { fs.writeFileSync(FINANCE_FILE, JSON.stringify(finance, null, 2), 'utf8'); }

function quizCacheKey(topics, materials) {
  return createHash('sha256')
    .update(JSON.stringify({
      topics: [...new Set(topics)].map((topic) => String(topic).trim().toLowerCase()).sort(),
      materials: materials.map((material) => ({
        topic: material.topic,
        text: String(material.text || '').slice(0, 12000),
      })),
    }))
    .digest('hex');
}

async function loadCachedQuizQuestions(cacheKey) {
  if (!useDb || !dbClient) return [];
  try {
    const result = await dbClient.query('SELECT questions FROM quiz_questions WHERE cache_key = $1', [cacheKey]);
    return Array.isArray(result.rows[0]?.questions) ? result.rows[0].questions : [];
  } catch (error) {
    console.warn('[DB] loadCachedQuizQuestions error:', error.message || error);
    return [];
  }
}

async function saveCachedQuizQuestions(cacheKey, questions) {
  if (!useDb || !dbClient || !questions.length) return;
  try {
    await dbClient.query(
      'INSERT INTO quiz_questions(cache_key, questions, updated_at) VALUES($1, $2, NOW()) ON CONFLICT (cache_key) DO UPDATE SET questions = $2, updated_at = NOW()',
      [cacheKey, JSON.stringify(questions)]
    );
  } catch (error) {
    console.warn('[DB] saveCachedQuizQuestions error:', error.message || error);
  }
}

async function loadQuizHistoryForEmail(email) {
  const key = (email || '').trim().toLowerCase();
  if (useDb && dbClient) {
    try {
      const result = await dbClient.query('SELECT questions FROM quiz_history WHERE email = $1', [key]);
      return result.rows[0]?.questions || [];
    } catch (error) {
      console.warn('[DB] loadQuizHistoryForEmail error; falling back to local file:', error.message || error);
    }
  }
  return loadQuizHistory()[key] || [];
}

async function saveQuizHistoryForEmail(email, questions) {
  const key = (email || '').trim().toLowerCase();
  if (useDb && dbClient) {
    try {
      await dbClient.query(
        'INSERT INTO quiz_history(email, questions, updated_at) VALUES($1, $2, NOW()) ON CONFLICT (email) DO UPDATE SET questions = $2, updated_at = NOW()',
        [key, JSON.stringify(questions)]
      );
      return;
    } catch (error) {
      console.warn('[DB] saveQuizHistoryForEmail error; falling back to local file:', error.message || error);
    }
  }
  const history = loadQuizHistory();
  history[key] = questions;
  saveQuizHistory(history);
}

async function parseSyllabus(buffer) {
  const result = await extractPdfText(buffer);
  if (!result) return [];
  const aiSubjects = await parseSyllabusWithAI(result);
  return aiSubjects.length ? aiSubjects : parseSyllabusText(result);
}

function splitSyllabusTopics(topicNames) {
  return [...new Set(topicNames
    .flatMap((topic) => String(topic || '').split(/[,;|]+/))
    .map((topic) => topic
      .replace(/^\s*(?:topic|unit|chapter)\s*[:.-]?\s*/i, '')
      .replace(/^\s*(?:\d+[\s.)-]+)+/, '')
      .replace(/\s+/g, ' ')
      .trim())
    .filter((topic) => topic.length >= 3))];
}

async function parseSyllabusWithAI(text) {
  const prompt = `Extract every subject/course from this syllabus. Return only valid JSON in this exact shape:
{"subjects":[{"name":"Subject name","code":"COURSE CODE","topics":["topic 1","topic 2"]}]}
Each comma-, semicolon-, or pipe-separated item must be a separate topic string. Never combine multiple topics into one array item. Do not include university metadata, semesters, credits, headings, or explanations. If a code or topics are unavailable, use an empty string or empty array.

SYLLABUS:
${text.slice(0, 50000)}`;
  try {
    let responseText = '';
    if (hasGeminiKey) {
      for (const model of await getGeminiModels()) {
        const response = await requestProvider('gemini', `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_KEY)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
        }, 'parseSyllabusWithAI');
        if (response.status === 429) {
          console.warn('[AI] Gemini quota exhausted during syllabus parsing; falling back to OpenAI');
          break;
        }
        if (response.ok) {
          const payload = await response.json();
          responseText = payload?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('') || '';
          if (responseText) break;
        }
      }
    }
    if (!responseText && hasOpenAIKey) {
      const response = await requestProvider('openai', 'https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_KEY}` },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' },
        }),
      }, 'parseSyllabusWithAI');
      if (response.ok) {
        const payload = await response.json();
        responseText = payload?.choices?.[0]?.message?.content || '';
      }
    }
    const jsonText = responseText.replace(/^```json\s*|\s*```$/gi, '').trim();
    const parsed = JSON.parse(jsonText);
    if (!Array.isArray(parsed?.subjects)) return [];
    return parsed.subjects
      .filter((subject) => subject && typeof subject.name === 'string')
      .map((subject) => ({
        name: subject.name.trim(),
        code: typeof subject.code === 'string' ? subject.code.trim() : '',
        topics: Array.isArray(subject.topics) ? splitSyllabusTopics(subject.topics.filter((topic) => typeof topic === 'string')) : [],
      }))
      .filter((subject) => subject.name.length >= 4)
      .slice(0, 30)
      .map((subject, index) => ({
        id: `pdf-${index + 1}`,
        name: subject.name,
        code: subject.code,
        topics: splitSyllabusTopics(subject.topics.length ? subject.topics : [subject.name]).slice(0, 200).map((name, topicIndex) => ({
          id: `pdf-topic-${index + 1}-${topicIndex + 1}`,
          name: name.trim(),
          mastery: 0,
        })),
      }));
  } catch (error) {
    console.error('AI syllabus parsing failed; using heuristic parser:', error);
    return [];
  }
}

async function extractPdfText(buffer, kind = 'syllabus') {
  const parser = new PDFParse({ data: buffer });
  try {
    const extracted = (await parser.getText())?.text || '';
    if (isUsablePdfText(extracted)) return extracted;
  } catch (error) {
    console.error('PDF parser text extraction failed; trying raw text fallback:', error);
  } finally {
    await parser.destroy();
  }
  const rawText = extractRawPdfText(buffer);
  if (isUsablePdfText(rawText)) return rawText;
  const aiText = await extractPdfWithGemini(buffer, kind);
  if (isUsablePdfText(aiText)) return aiText;
  const openAiText = await extractPdfWithOpenAI(buffer, kind);
  return isUsablePdfText(openAiText) ? openAiText : '';
}

function isUsablePdfText(text) {
  const value = String(text || '').replace(/--\s*\d+\s+of\s+\d+\s*--/gi, '').trim();
  if (
    value.length < 20 ||
    /(?:Skia\/PDF|PDFium|MuPDF|Ghostscript)/i.test(value) ||
    /^(?:Adobe|Microsoft Print|PDF Creator)\b/i.test(value)
  ) return false;
  const printable = value.replace(/[^\x20-\x7E\r\n\t]/g, '');
  const letters = (value.match(/[A-Za-z]/g) || []).length;
  return printable.length / value.length >= 0.9 && letters >= 12;
}

function extractRawPdfText(buffer) {
  const source = Buffer.from(buffer).toString('latin1');
  const streams = [];
  const streamPattern = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let streamMatch;
  while ((streamMatch = streamPattern.exec(source))) {
    try {
      streams.push(inflateSync(Buffer.from(streamMatch[1], 'latin1')).toString('latin1'));
    } catch {
      streams.push(streamMatch[1]);
    }
  }
  if (!streams.length) streams.push(source);
  const strings = [];
  for (const stream of streams) {
    const textPattern = /\(([^()\\]*(?:\\.[^()\\]*)*)\)/g;
    let match;
    while ((match = textPattern.exec(stream))) {
      const value = match[1]
        .replace(/\\([\\()])/g, '$1')
        .replace(/\\n/g, ' ')
        .replace(/\\r/g, ' ')
        .trim();
      if (value && /[A-Za-z]{2,}/.test(value)) strings.push(value);
    }
    const hexPattern = /<([0-9a-f]{4,})>\s*T[jJ]/gi;
    while ((match = hexPattern.exec(stream))) {
      const bytes = Buffer.from(match[1], 'hex');
      for (let index = 0; index + 1 < bytes.length; index += 2) {
        [bytes[index], bytes[index + 1]] = [bytes[index + 1], bytes[index]];
      }
      const value = bytes.toString('utf16le').trim();
      if (value && /[A-Za-z]{2,}/.test(value)) strings.push(value);
    }
  }
  return [...new Set(strings)].join('\n');
}

async function extractPdfWithGemini(buffer, kind = 'syllabus') {
  if (!hasGeminiKey) return '';
  const prompt = kind === 'notes'
    ? 'Extract all readable text from this chapter or study-notes PDF. Preserve headings, numbered lists, formulas when possible, and the original order. Return only the extracted text with no commentary.'
    : 'Read this syllabus PDF. Return all visible subjects and their chapter/unit/topic names using exactly this format, with no commentary: SUBJECT: <subject name> followed by one or more TOPIC: <topic name> lines. Include every subject and topic you can read.';
  const models = await getGeminiModels();
  let rateLimited = false;
  for (const model of models) {
    try {
      const response = await requestProvider('gemini', `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_KEY)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: prompt },
              { inlineData: { mimeType: 'application/pdf', data: Buffer.from(buffer).toString('base64') } },
            ],
          }],
        }),
      }, 'extractPdfWithGemini');
      if (response.status === 429) {
        rateLimited = true;
        console.warn('[AI] Gemini quota exhausted during PDF extraction; falling back to OpenAI');
        break;
      }
      if (!response.ok) continue;
      const payload = await response.json();
      const text = payload?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('\n').trim() || '';
      if (isUsablePdfText(text)) return text;
    } catch (error) {
      console.error(`Gemini PDF extraction failed with ${model}:`, error);
    }
  }
  if (rateLimited && !hasOpenAIKey) {
    const error = new Error('PDF text extraction is temporarily rate-limited. Please try again later.');
    error.statusCode = 429;
    throw error;
  }
  return '';
}

async function getGeminiModels() {
  const candidates = [GEMINI_MODEL];
  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(GEMINI_KEY)}`);
    if (response.ok) {
      const payload = await response.json();
      const available = (payload.models || [])
        .filter((model) => model.supportedGenerationMethods?.includes('generateContent'))
        .map((model) => model.name?.replace(/^models\//, ''))
        .filter(Boolean);
      return [...new Set([GEMINI_MODEL, ...available.filter((model) => model !== GEMINI_MODEL && /flash|pro/i.test(model))])];
    }
  } catch (error) {
    console.error('Unable to discover Gemini models:', error);
  }
  return [...new Set(candidates)];
}

async function extractPdfWithOpenAI(buffer, kind = 'syllabus') {
  if (!hasOpenAIKey) return '';
  const prompt = kind === 'notes'
    ? 'Read this scanned chapter or study-notes PDF and transcribe all visible text in order. Preserve headings, lists, tables, and formulas where possible. Return only the extracted text.'
    : 'Read this scanned syllabus PDF and extract every visible subject and chapter, unit, or topic. Return only this format with no commentary: SUBJECT: <subject name> followed by TOPIC: <topic name> lines.';
  try {
    const response = await requestProvider('openai', 'https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OPENAI_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        input: [{
          role: 'user',
          content: [
            { type: 'input_text', text: prompt },
            { type: 'input_file', filename: 'document.pdf', file_data: `data:application/pdf;base64,${Buffer.from(buffer).toString('base64')}` },
          ],
        }],
      }),
    }, 'extractPdfWithOpenAI');
    if (!response.ok) {
      const details = await response.text();
      console.error('OpenAI PDF extraction failed:', response.status, details);
      if (response.status === 429) {
        const error = new Error('PDF text extraction is temporarily rate-limited. Please try again later.');
        error.statusCode = 429;
        throw error;
      }
      return '';
    }
    const payload = await response.json();
    return payload?.output_text?.trim() || payload?.output
      ?.flatMap((item) => item.content || [])
      ?.map((item) => item.text || '')
      ?.join('\n')
      ?.trim() || '';
  } catch (error) {
    console.error('OpenAI PDF extraction failed:', error);
    if (error.statusCode === 429) throw error;
    return '';
  }
}

function parseSyllabusText(text) {
  try {
    const rawLines = text
      .split(/\r?\n/)
      .flatMap((line) => line.split(/\s{2,}|\t/))
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const lines = [...rawLines];
    for (const line of rawLines) {
      const matches = line.match(/\b[A-Z]{2,8}[-\s]?\d{2,4}\s*[:.)-]?\s+[A-Za-z][A-Za-z0-9 &'()/,-]{3,100}/g);
      if (matches) lines.push(...matches);
    }
    const subjects = [];
    const seen = new Set();
    const addSubject = (name, code = '', topicNames = []) => {
      const normalized = name.replace(/\s+/g, ' ').trim();
      const key = normalized.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (!normalized || normalized.length < 4 || seen.has(key) || /https?:\/\//i.test(normalized)) return;
      if (/^(syllabus|semester|university|b\.?tech|department|credits?|introduction|objectives|references|total|elective|lecture|tutorial|course outcomes?)\b/i.test(normalized)) return;
      seen.add(key);
      const topics = splitSyllabusTopics(topicNames);
      subjects.push({
        id: `pdf-${subjects.length + 1}`,
        name: normalized,
        code,
        topics: (topics.length ? topics : [normalized]).slice(0, 200).map((topic, index) => ({
          id: `pdf-topic-${subjects.length + 1}-${index + 1}`,
          name: topic,
          mastery: 0,
        })),
      });
    };
    const labeledSubjects = [];
    let currentSubject = null;
    for (const line of rawLines) {
      const subjectMatch = line.match(/^SUBJECT\s*:\s*(.+)$/i);
      const topicMatch = line.match(/^(?:TOPIC|UNIT|CHAPTER)\s*:\s*(.+)$/i);
      if (subjectMatch) {
        currentSubject = { name: subjectMatch[1].trim(), topics: [] };
        labeledSubjects.push(currentSubject);
      } else if (topicMatch && currentSubject) {
        currentSubject.topics.push(topicMatch[1].trim());
      }
    }
    if (labeledSubjects.length) {
      labeledSubjects.forEach((subject) => addSubject(subject.name, '', subject.topics));
      return subjects;
    }
    const codedLines = lines.map((line, index) => ({
      index,
      match: line.match(/^\s*([A-Z]{2,8}[-\s]?\d{2,4})\s*[:.)-]?\s+(.{4,120})$/i),
    })).filter((entry) => entry.match);
    if (codedLines.length) {
      for (let index = 0; index < codedLines.length && subjects.length < 30; index += 1) {
        const current = codedLines[index];
        const nextIndex = codedLines[index + 1]?.index ?? lines.length;
        const topics = lines.slice(current.index + 1, nextIndex)
          .filter((line) => line.length >= 4 && line.length <= 100)
          .filter((line) => !/^(syllabus|semester|university|department|credits?|introduction|objectives|references|total|elective|lecture|tutorial|course outcomes?)\b/i.test(line))
          .slice(0, 12);
        addSubject(current.match[2], current.match[1].toUpperCase(), topics);
      }
      if (subjects.length) return subjects;
    }
    for (const line of lines) {
      if (line.length < 4 || /^\d+$/.test(line)) continue;
      const codeMatch = line.match(/^\s*([A-Z]{2,8}[-\s]?\d{2,4})\s*[:.)-]?\s+(.{4,120})$/i);
      if (codeMatch) {
        addSubject(codeMatch[2], codeMatch[1].toUpperCase(), codeMatch[2].split(/[,;|]/).slice(1));
        if (subjects.length >= 30) break;
        continue;
      }
      const normalized = line
        .replace(/^(unit|module|subject|course)\s*[-:.\d]*/i, '')
        .replace(/^\s*(?:\d+[\s.)-]+)+/, '')
        .replace(/^\s*[A-Z]{2,}(?:[-\s]?\d{2,4})\s*[:.)-]?\s*/i, '')
        .replace(/\s+(?:credits?|hrs?|hours?)\s*[:.-]?\s*\d+(?:\.\d+)?\s*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!normalized || /^(syllabus|semester|university|b\.?tech|department|credits?)\b/i.test(normalized)) continue;
      if (!/[A-Za-z]{3}/.test(normalized) || /https?:\/\//i.test(normalized)) continue;
      if (/^(introduction|objectives|references|total|elective|lecture|tutorial|course outcomes?)\b/i.test(normalized)) continue;
      addSubject(normalized);
      if (subjects.length >= 30) break;
    }
    if (!subjects.length) {
      for (const line of lines) {
        const match = line.match(/^\s*(?:\d+[\s.)-]+)+(.{4,120})$/i);
        if (match) addSubject(match[1]);
        const codeMatch = line.match(/^\s*([A-Z]{2,8}(?:[-\s]?\d{2,4}))\s*[:.)-]?\s+(.{4,120})$/i);
        if (codeMatch) addSubject(codeMatch[2], codeMatch[1].toUpperCase());
        if (subjects.length >= 30) break;
      }
    }
    if (!subjects.length && lines.length === 1) {
      for (const part of lines[0].split(/[|;]+/)) {
        const match = part.match(/^\s*(?:\d+[\s.)-]+)?(.{4,120})$/);
        if (!match) continue;
        addSubject(match[1]);
        if (subjects.length >= 30) break;
      }
    }
    return subjects;
  } catch (error) {
    console.error('Syllabus parsing failed:', error);
    return [];
  }
}

// Database integration (optional). If DATABASE_URL is set the server will use Postgres for users/messages.
let dbClient = null;
let useDb = false;
let databaseState = process.env.DATABASE_URL ? 'connecting' : 'file';
async function initDb() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    databaseState = 'file';
    if (process.env.NODE_ENV === 'production') console.warn('DATABASE_URL is missing; production data will not survive redeploys.');
    return;
  }
  const pool = new Pool({
    connectionString: url,
    ssl: url.includes('localhost') || url.includes('127.0.0.1') ? false : { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  });
  pool.on('error', (err) => {
    console.warn('[DB] Unexpected error on idle PostgreSQL client:', err.message || err);
  });
  dbClient = pool;

  try {
    await dbClient.query('SELECT 1');
    await dbClient.query(`
      CREATE TABLE IF NOT EXISTS users (
        email TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        course TEXT NOT NULL DEFAULT '',
        subjects JSONB NOT NULL DEFAULT '[]',
        notes JSONB NOT NULL DEFAULT '[]',
        syllabus JSONB,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await dbClient.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS course TEXT NOT NULL DEFAULT ''");
    await dbClient.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS subjects JSONB NOT NULL DEFAULT '[]'");
    await dbClient.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS notes JSONB NOT NULL DEFAULT '[]'");
    await dbClient.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS syllabus JSONB");
    await dbClient.query(`
      CREATE TABLE IF NOT EXISTS messages (
        email TEXT PRIMARY KEY,
        chat JSONB,
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await dbClient.query(`
      CREATE TABLE IF NOT EXISTS quiz_history (
        email TEXT PRIMARY KEY,
        questions JSONB NOT NULL DEFAULT '[]',
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await dbClient.query(`
      CREATE TABLE IF NOT EXISTS quiz_questions (
        cache_key TEXT PRIMARY KEY,
        questions JSONB NOT NULL DEFAULT '[]',
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await dbClient.query(`
      CREATE TABLE IF NOT EXISTS finance_transactions (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('income', 'expense', 'lent', 'borrowed')),
        amount NUMERIC NOT NULL CHECK (amount >= 0),
        counterparty_name TEXT NOT NULL DEFAULT '',
        payment_mode TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        transaction_date DATE NOT NULL,
        status TEXT NOT NULL DEFAULT 'settled' CHECK (status IN ('pending', 'settled')),
        recurring BOOLEAN NOT NULL DEFAULT FALSE,
        source_type TEXT NOT NULL DEFAULT 'manual' CHECK (source_type IN ('manual', 'screenshot')),
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await dbClient.query("ALTER TABLE finance_transactions ADD COLUMN IF NOT EXISTS source_type TEXT NOT NULL DEFAULT 'manual'");
    useDb = true;
    databaseState = 'postgres';
    console.log('Connected to DATABASE');
  } catch (error) {
    dbClient = null;
    useDb = false;
    databaseState = 'unavailable';
    try {
      await pool.end();
    } catch (closeError) {
      console.error('[DB] Failed to close PostgreSQL pool after initialization error:', closeError.message || closeError);
    }
    throw error;
  }
}

async function getUserByEmail(email) {
  const key = (email || '').trim().toLowerCase();
  if (useDb && dbClient) {
    try {
      const r = await dbClient.query('SELECT email, name, course, subjects, notes, syllabus, password_hash FROM users WHERE email = $1', [key]);
      if (!r.rows.length) return null;
      return { email: r.rows[0].email, name: r.rows[0].name, course: r.rows[0].course || '', subjects: r.rows[0].subjects || [], notes: r.rows[0].notes || [], syllabus: r.rows[0].syllabus || null, passwordHash: r.rows[0].password_hash };
    } catch (err) {
      console.error('[DB] getUserByEmail failed:', err.message || err);
      throw err;
    }
  }
  const users = loadAllUsers();
  return users[key] || null;
}

async function createUserRecord(email, name, course, subjects, passwordHash) {
  const key = (email || '').trim().toLowerCase();
  if (useDb && dbClient) {
    try {
      await dbClient.query('INSERT INTO users(email, name, course, subjects, password_hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT (email) DO NOTHING', [key, name, course, JSON.stringify(subjects), passwordHash]);
      return { email: key, name, course, subjects };
    } catch (err) {
      console.warn('[DB] createUserRecord error; falling back to file storage:', err.message || err);
    }
  }

  const users = loadAllUsers();
  users[key] = { email: key, name, course, subjects, passwordHash };
  saveAllUsers(users);
  return users[key];
}

async function updateUserStudyData(email, { subjects, notes, syllabus }) {
  const key = (email || '').trim().toLowerCase();
  if (useDb && dbClient) {
    try {
      await dbClient.query(
        'UPDATE users SET subjects = $1, notes = $2, syllabus = $3 WHERE email = $4',
        [JSON.stringify(subjects), JSON.stringify(notes), syllabus ? JSON.stringify(syllabus) : null, key]
      );
      return;
    } catch (err) {
      console.warn('[DB] updateUserStudyData error; falling back to file storage:', err.message || err);
    }
  }
  const users = loadAllUsers();
  if (!users[key]) return;
  users[key].subjects = subjects;
  users[key].notes = notes;
  users[key].syllabus = syllabus || null;
  saveAllUsers(users);
}

async function updateUserPassword(email, passwordHash) {
  const key = (email || '').trim().toLowerCase();
  if (useDb && dbClient) {
    try {
      const result = await dbClient.query('UPDATE users SET password_hash = $1 WHERE email = $2', [passwordHash, key]);
      return result.rowCount > 0;
    } catch (error) {
      console.warn('[DB] updateUserPassword error; falling back to file storage:', error.message || error);
    }
  }
  const users = loadAllUsers();
  if (!users[key]) return false;
  users[key].passwordHash = passwordHash;
  saveAllUsers(users);
  return true;
}

async function saveMessagesForEmail(email, chat) {
  const key = (email || '').trim().toLowerCase();
  if (useDb && dbClient) {
    try {
      await dbClient.query('INSERT INTO messages(email, chat, updated_at) VALUES($1,$2,NOW()) ON CONFLICT (email) DO UPDATE SET chat = $2, updated_at = NOW()', [key, JSON.stringify(chat)]);
      return;
    } catch (err) {
      console.warn('[DB] saveMessagesForEmail error; falling back to file storage:', err.message || err);
    }
  }
  const all = loadAllMessages();
  all[key] = chat;
  saveAllMessages(all);
}

async function loadMessagesForEmail(email) {
  const key = (email || '').trim().toLowerCase();
  if (useDb && dbClient) {
    try {
      const r = await dbClient.query('SELECT chat FROM messages WHERE email = $1', [key]);
      if (!r.rows.length) return [];
      return r.rows[0].chat || [];
    } catch (err) {
      console.warn('[DB] loadMessagesForEmail error; falling back to file storage:', err.message || err);
    }
  }

  const all = loadAllMessages();
  return all[key] || [];
}

const FINANCE_TYPES = new Set(['income', 'expense', 'lent', 'borrowed']);
const PAYMENT_MODES = new Set(['Cash', 'UPI', 'Bank Transfer', 'Card', 'Other']);
const FINANCE_CATEGORIES = new Set(['Food', 'Rent', 'Salary', 'Travel', 'Tuition', 'Other']);

function normalizeTransaction(input, existing = {}) {
  const type = FINANCE_TYPES.has(input.type) ? input.type : existing.type;
  const amount = Number(input.amount ?? existing.amount);
  const paymentMode = PAYMENT_MODES.has(input.paymentMode) ? input.paymentMode : existing.paymentMode;
  const date = String(input.date ?? existing.date ?? '').slice(0, 10);
  if (!type || !Number.isFinite(amount) || amount <= 0 || !paymentMode || !date) return null;
  const status = (type === 'lent' || type === 'borrowed')
    ? (input.status === 'settled' || existing.status === 'settled' ? 'settled' : 'pending')
    : 'settled';
  return {
    id: existing.id || input.id || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    type, amount: Math.round(amount * 100) / 100,
    counterpartyName: String(input.counterpartyName ?? existing.counterpartyName ?? '').trim().slice(0, 160),
    paymentMode,
    category: FINANCE_CATEGORIES.has(input.category) ? input.category : String(input.category ?? existing.category ?? 'Other').trim().slice(0, 80) || 'Other',
    note: String(input.note ?? existing.note ?? '').trim().slice(0, 1000),
    date, status, recurring: Boolean(input.recurring ?? existing.recurring),
    sourceType: input.sourceType === 'screenshot' || existing.sourceType === 'screenshot' ? 'screenshot' : 'manual',
    createdAt: existing.createdAt || input.createdAt || new Date().toISOString(),
  };
}

async function listFinanceTransactions(email) {
  const key = (email || '').trim().toLowerCase();
  if (useDb && dbClient) {
    try {
      const result = await dbClient.query('SELECT id, type, amount, counterparty_name, payment_mode, category, note, transaction_date, status, recurring, source_type, created_at FROM finance_transactions WHERE email = $1 ORDER BY transaction_date DESC, created_at DESC', [key]);
      return result.rows.map((row) => ({ id: row.id, type: row.type, amount: Number(row.amount), counterpartyName: row.counterparty_name, paymentMode: row.payment_mode, category: row.category, note: row.note, date: String(row.transaction_date).slice(0, 10), status: row.status, recurring: row.recurring, sourceType: row.source_type, createdAt: row.created_at }));
    } catch (err) {
      console.warn('[DB] listFinanceTransactions error; falling back to file storage:', err.message || err);
    }
  }
  return (loadFinance()[key] || []).sort((a, b) => `${b.date}${b.createdAt}`.localeCompare(`${a.date}${a.createdAt}`));
}

async function saveFinanceTransaction(email, transaction) {
  const key = (email || '').trim().toLowerCase();
  if (useDb && dbClient) {
    try {
      await dbClient.query(`INSERT INTO finance_transactions
        (id, email, type, amount, counterparty_name, payment_mode, category, note, transaction_date, status, recurring, source_type, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT (id) DO UPDATE SET type=$3, amount=$4, counterparty_name=$5, payment_mode=$6, category=$7, note=$8, transaction_date=$9, status=$10, recurring=$11, source_type=$12`,
      [transaction.id, key, transaction.type, transaction.amount, transaction.counterpartyName, transaction.paymentMode, transaction.category, transaction.note, transaction.date, transaction.status, transaction.recurring, transaction.sourceType, transaction.createdAt]);
      return transaction;
    } catch (err) {
      console.warn('[DB] saveFinanceTransaction error; falling back to file storage:', err.message || err);
    }
  }
  const all = loadFinance();
  all[key] = (all[key] || []).filter((item) => item.id !== transaction.id);
  all[key].push(transaction);
  saveFinance(all);
  return transaction;
}

async function deleteFinanceTransaction(email, id) {
  const key = (email || '').trim().toLowerCase();
  if (useDb && dbClient) {
    try {
      const result = await dbClient.query('DELETE FROM finance_transactions WHERE id = $1 AND email = $2', [id, key]);
      return result.rowCount > 0;
    } catch (err) {
      console.warn('[DB] deleteFinanceTransaction error; falling back to file storage:', err.message || err);
    }
  }
  const all = loadFinance();
  const before = all[key] || [];
  all[key] = before.filter((item) => item.id !== id);
  saveFinance(all);
  return all[key].length !== before.length;
}

function filterFinanceTransactions(transactions, query) {
  const today = new Date();
  const range = query.range || 'all';
  let from = query.from ? new Date(`${query.from}T00:00:00`) : null;
  const to = query.to ? new Date(`${query.to}T23:59:59`) : null;
  if (!from && range !== 'all') {
    from = new Date(today);
    from.setHours(0, 0, 0, 0);
    from.setDate(from.getDate() - (range === 'week' ? 6 : 29));
  }
  return transactions.filter((transaction) => {
    const date = new Date(`${transaction.date}T12:00:00`);
    return (!from || date >= from) && (!to || date <= to) && (!query.type || transaction.type === query.type);
  });
}

function summarizeFinanceTransactions(transactions) {
  const summary = { totalIncome: 0, totalExpense: 0, netBalance: 0, totalPendingToReceive: 0, totalPendingToPay: 0, byCategory: {} };
  for (const transaction of transactions) {
    if (transaction.type === 'income') summary.totalIncome += transaction.amount;
    if (transaction.type === 'expense') {
      summary.totalExpense += transaction.amount;
      summary.byCategory[transaction.category || 'Other'] = (summary.byCategory[transaction.category || 'Other'] || 0) + transaction.amount;
    }
    if (transaction.type === 'lent' && transaction.status === 'pending') summary.totalPendingToReceive += transaction.amount;
    if (transaction.type === 'borrowed' && transaction.status === 'pending') summary.totalPendingToPay += transaction.amount;
  }
  summary.netBalance = summary.totalIncome - summary.totalExpense;
  for (const key of Object.keys(summary)) if (key !== 'byCategory') summary[key] = Math.round(summary[key] * 100) / 100;
  return summary;
}

// Limit authenticated requests per account and unauthenticated requests per IP.
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  keyGenerator: (req) => {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (token) {
      try {
        const payload = jwt.verify(token, JWT_SECRET);
        if (typeof payload.email === 'string' && payload.email.trim()) {
          return `user:${payload.email.trim().toLowerCase()}`;
        }
      } catch {
        // Invalid tokens are handled by the route's authentication middleware.
      }
    }
    return req.ip || 'anonymous';
  },
});
app.use('/api', limiter);
const passwordResetRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many password reset requests. Please try again later.' },
});
const passwordResetVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many password reset attempts. Please try again later.' },
});
const passwordResetCodes = new Map();

// serve public for debug page
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/ping', (_req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()) });
});

// Middleware: accept either PROXY_KEY or valid JWT for /api endpoints when PROXY_KEY is set
function requireProxyKeyOrJwt(req, res, next) {
  if (req.originalUrl.startsWith('/api/password-reset/')) return next();
  const key = process.env.PROXY_KEY;
  if (!key) return next();
  const headerKey = req.headers['x-proxy-key'] || '';
  if (headerKey === key) return next();
  const auth = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (auth) {
    try {
      jwt.verify(auth, JWT_SECRET);
      return next();
    } catch {
      // fallthrough to reject
    }
  }
  return res.status(401).json({ error: 'Missing or invalid proxy key / token' });
}
app.use('/api', requireProxyKeyOrJwt);

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    aiConfigured: hasGeminiKey || hasOpenAIKey,
    provider: hasGeminiKey ? 'gemini' : hasOpenAIKey ? 'openai' : null,
    model: hasGeminiKey ? GEMINI_MODEL : OPENAI_MODEL,
    database: databaseState,
  });
});

app.use('/api', (req, res, next) => {
  if (databaseState === 'unavailable') {
    return res.status(503).json({
      error: 'The database is temporarily unavailable. Check the DATABASE_URL configuration and try again.',
    });
  }
  return next();
});

// Auth helper
function signToken(user) {
  return jwt.sign({ email: user.email, name: user.name, course: user.course || '', subjects: user.subjects || [] }, JWT_SECRET, { expiresIn: '7d' });
}

function authMiddleware(req, res, next) {
  const authHeader = (req.headers.authorization || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : (req.headers['x-proxy-key'] || null);
  if (!token) return res.status(401).json({ error: 'Missing token' });

  // allow proxy key as well
  const key = process.env.PROXY_KEY;
  if (key && token === key) return next();

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = payload;
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

// User endpoints
function isValidEmail(email) {
  return typeof email === 'string'
    && email.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function getPasswordResetMailer() {
  const { SMTP_HOST: host, SMTP_USER: user, SMTP_PASS: pass } = process.env;
  const port = Number(process.env.SMTP_PORT || 587);
  if (!host || !user || !pass || !Number.isInteger(port) || port < 1 || port > 65535) return null;

  const secure = process.env.SMTP_SECURE
    ? process.env.SMTP_SECURE.toLowerCase() === 'true'
    : port === 465;
  return {
    from: process.env.SMTP_FROM || user,
    transport: nodemailer.createTransport({ host, port, secure, auth: { user, pass } }),
  };
}

function hashPasswordResetCode(email, code) {
  return createHmac('sha256', JWT_SECRET).update(`${email}:${code}`).digest();
}

app.post('/api/register', upload.single('syllabus'), async (req, res) => {
  try {
    const { name, email, password, course } = req.body || {};
    if (typeof name !== 'string' || typeof password !== 'string' || typeof course !== 'string' || !isValidEmail(email) || !name.trim() || !course.trim() || !password) {
      return res.status(400).json({ error: 'Valid name, email, password, and course are required' });
    }
    if (/\p{N}/u.test(name)) return res.status(400).json({ error: 'Numbers are not allowed in the username.' });
    if (password.length < 4) return res.status(400).json({ error: 'Password must contain at least 4 characters.' });
    const key = email.trim().toLowerCase();
    const existing = await getUserByEmail(key);
    if (existing) return res.status(400).json({ error: 'User exists' });
    const hash = await bcrypt.hash(password, 10);
    const subjects = req.file ? await parseSyllabus(req.file.buffer).catch((error) => {
      console.error('Syllabus parsing failed during registration:', error);
      return [];
    }) : [];
    const created = await createUserRecord(key, name.trim(), course.trim(), subjects, hash);
    const token = signToken(created);
    return res.json({ token, user: { email: created.email, name: created.name, course: created.course, subjects: created.subjects } });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'server error' });
  }
});

app.post('/api/password-reset/request', passwordResetRequestLimiter, async (req, res) => {
  const { email } = req.body || {};
  if (!isValidEmail(email)) return res.status(400).json({ error: 'A valid email address is required' });

  const mailer = getPasswordResetMailer();
  if (!mailer) return res.status(503).json({ error: 'Password reset email is not configured. Please contact support.' });

  const key = email.trim().toLowerCase();
  try {
    const now = Date.now();
    for (const [resetEmail, pendingReset] of passwordResetCodes) {
      if (pendingReset.expiresAt <= now) passwordResetCodes.delete(resetEmail);
    }

    const user = await getUserByEmail(key);
    if (!user) return res.json({ message: 'If an account exists for this email, a verification code has been sent.' });

    const currentReset = passwordResetCodes.get(key);
    if (currentReset && currentReset.requestedAt > now - 60 * 1000) {
      return res.json({ message: 'If an account exists for this email, a verification code has been sent.' });
    }

    const code = String(randomInt(100000, 1000000));
    const reset = {
      codeHash: hashPasswordResetCode(key, code),
      expiresAt: now + 10 * 60 * 1000,
      attempts: 0,
      requestedAt: now,
    };
    passwordResetCodes.set(key, reset);

    try {
      await mailer.transport.sendMail({
        from: mailer.from,
        to: key,
        subject: 'Your EduNova AI password reset code',
        text: `Your password reset code is ${code}. It expires in 10 minutes. If you did not request this, you can ignore this email.`,
      });
    } catch (error) {
      if (passwordResetCodes.get(key) === reset) passwordResetCodes.delete(key);
      console.error('[AUTH] Password reset email delivery failed:', error.message || error);
      return res.status(503).json({ error: 'Unable to send a password reset email right now. Please try again later.' });
    }

    return res.json({ message: 'If an account exists for this email, a verification code has been sent.' });
  } catch (error) {
    console.error('[AUTH] Password reset request failed:', error.message || error);
    return res.status(500).json({ error: 'Unable to process the password reset request' });
  }
});

app.post('/api/password-reset/confirm', passwordResetVerifyLimiter, async (req, res) => {
  const { email, code, newPassword } = req.body || {};
  if (!isValidEmail(email) || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: 'A valid email and six-digit verification code are required' });
  }
  if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128) {
    return res.status(400).json({ error: 'New password must be between 8 and 128 characters' });
  }

  const key = email.trim().toLowerCase();
  const reset = passwordResetCodes.get(key);
  if (!reset || reset.expiresAt <= Date.now()) {
    if (reset) passwordResetCodes.delete(key);
    return res.status(400).json({ error: 'Invalid or expired verification code' });
  }

  const submittedHash = hashPasswordResetCode(key, code);
  if (!timingSafeEqual(reset.codeHash, submittedHash)) {
    reset.attempts += 1;
    if (reset.attempts >= 5) passwordResetCodes.delete(key);
    return res.status(400).json({ error: 'Invalid or expired verification code' });
  }

  try {
    const passwordHash = await bcrypt.hash(newPassword, 12);
    const updated = await updateUserPassword(key, passwordHash);
    if (!updated) {
      passwordResetCodes.delete(key);
      return res.status(400).json({ error: 'Invalid or expired verification code' });
    }
    passwordResetCodes.delete(key);
    return res.json({ message: 'Password reset successfully. You can now sign in.' });
  } catch (error) {
    console.error('[AUTH] Password reset confirmation failed:', error.message || error);
    return res.status(500).json({ error: 'Unable to reset the password right now' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!isValidEmail(email) || typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'Valid email and password are required' });
    }
    const key = email.trim().toLowerCase();
    const user = await getUserByEmail(key);
    if (!user) return res.status(401).json({ error: 'Invalid credentials' });
    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) return res.status(401).json({ error: 'Invalid credentials' });
    const token = signToken(user);
    return res.json({ token, user: { email: user.email, name: user.name, course: user.course || '' } });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'server error' });
  }
});

app.get('/api/me', authMiddleware, async (req, res) => {
  const user = await getUserByEmail(req.user?.email);
  if (!user) return res.status(404).json({ error: 'User not found' });
  return res.json({ user: { email: user.email, name: user.name, course: user.course || '', subjects: user.subjects || [], notes: user.notes || [], syllabus: user.syllabus || null } });
});

app.patch('/api/me/study-data', authMiddleware, async (req, res) => {
  try {
    const subjects = req.body?.subjects;
    const notes = req.body?.notes;
    const syllabus = req.body?.syllabus || null;
    if (!Array.isArray(subjects)) return res.status(400).json({ error: 'Subjects must be an array' });
    if (!Array.isArray(notes)) return res.status(400).json({ error: 'Notes must be an array' });
    if (!req.user?.email) return res.status(400).json({ error: 'Missing email in token' });
    await updateUserStudyData(req.user.email, { subjects, notes, syllabus });
    return res.json({ ok: true, subjects, notes, syllabus });
  } catch (error) {
    console.error('Study data update failed:', error);
    return res.status(500).json({ error: 'Unable to update study data' });
  }
});

app.post('/api/pdf-extract', authMiddleware, upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'A PDF file is required' });
    const kind = req.body?.kind === 'notes' ? 'notes' : 'syllabus';
    const text = await extractPdfText(req.file.buffer, kind);
    if (!text) return res.status(422).json({ error: 'No readable text was found. For scanned/image PDFs, configure GEMINI_API_KEY or OPENAI_API_KEY for OCR.' });
    const subjects = kind === 'syllabus' ? await parseSyllabusWithAI(text) : [];
    return res.json({
      name: req.file.originalname,
      text,
      textLength: text.length,
      subjects: subjects.length ? subjects : parseSyllabusText(text),
    });
  } catch (error) {
    console.error('PDF extraction failed:', error);
    return res.status(error.statusCode || 422).json({
      error: error.statusCode === 429
        ? error.message
        : 'Unable to read this PDF. Please use a text-based PDF.',
    });
  }
});

// Messages endpoints (require auth)
app.post('/api/messages', authMiddleware, async (req, res) => {
  try {
    const email = req.user?.email;
    const { chat } = req.body || {};
    if (!email) return res.status(400).json({ error: 'Missing email in token' });
    if (!Array.isArray(chat) || chat.some((message) => (
      !message
      || typeof message !== 'object'
      || typeof message.id !== 'string'
      || !['user', 'assistant'].includes(message.role)
      || typeof message.text !== 'string'
    ))) {
      return res.status(400).json({ error: 'Chat must be an array of valid messages' });
    }
    const normalized = chat.map((message) => ({
      id: message.id,
      role: message.role,
      text: message.text,
      time: typeof message.time === 'string' ? message.time : new Date().toISOString(),
    }));
    await saveMessagesForEmail(email, normalized);
    return res.json({ ok: true });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'db error' });
  }
});

app.get('/api/messages', authMiddleware, async (req, res) => {
  try {
    const email = req.user?.email;
    if (!email) return res.status(400).json({ error: 'Missing email in token' });
    const chat = await loadMessagesForEmail(email);
    return res.json({ chat: chat || [] });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'db error' });
  }
});

function parseAiJson(text) {
  const cleaned = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  return JSON.parse(cleaned.slice(start, end + 1));
}

function screenshotUploadMiddleware(req, res, next) {
  screenshotUpload.single('screenshot')(req, res, (error) => {
    if (error) {
      if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'Screenshot must be 10 MB or smaller' });
      }
      return res.status(400).json({ error: 'Please upload an image or PDF screenshot' });
    }
    return next();
  });
}

app.post('/api/finance/extract-screenshot', authMiddleware, aiRateLimit, screenshotUploadMiddleware, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'A screenshot file is required' });
  if (!hasGeminiKey && !process.env.ANTHROPIC_API_KEY && !hasOpenAIKey) {
    return res.status(503).json({ error: 'No AI provider configured for screenshot reading' });
  }

  const mediaType = req.file.mimetype;
  const extractionPrompt = `Extract payment details visible in this screenshot. Return ONLY valid JSON with exactly these keys:
{"amount": number|null, "date": "YYYY-MM-DD"|null, "paymentMode": "Cash"|"UPI"|"Bank Transfer"|"Card"|"Other"|null, "counterpartyName": string|null, "note": string|null, "type": "income"|"expense"|null}
Use null when a value is not visible. Type is expense when money was sent and income when money was received. Do not invent values.`;
  try {
    let text = '';
    let rateLimitedProviders = 0;
    let totalConfigured = 0;
    if (process.env.ANTHROPIC_API_KEY) {
      totalConfigured += 1;
      const content = mediaType === 'application/pdf'
        ? [{ type: 'document', source: { type: 'base64', media_type: mediaType, data: req.file.buffer.toString('base64') } }, { type: 'text', text: extractionPrompt }]
        : [{ type: 'image', source: { type: 'base64', media_type: mediaType, data: req.file.buffer.toString('base64') } }, { type: 'text', text: extractionPrompt }];
      const response = await requestProvider('anthropic', 'https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-3-5-sonnet-latest', max_tokens: 500, messages: [{ role: 'user', content }] }),
      }, '/api/finance/extract-screenshot');
      if (response.ok) {
        const body = await response.json();
        text = body?.content?.map((block) => block?.text || '').join('') || '';
      } else if (response.status === 429) {
        rateLimitedProviders += 1;
      } else {
        throw new Error(`Anthropic request failed (${response.status})`);
      }
    }
    if (!text && hasGeminiKey) {
      totalConfigured += 1;
      const response = await requestProvider('gemini', `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_KEY)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: extractionPrompt }, { inline_data: { mime_type: mediaType, data: req.file.buffer.toString('base64') } }] }] }),
      }, '/api/finance/extract-screenshot');
      if (response.ok) {
        const body = await response.json();
        text = body?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('') || '';
      } else if (response.status === 429) {
        rateLimitedProviders += 1;
      } else {
        throw new Error(`Gemini request failed (${response.status})`);
      }
    }
    if (!text && hasOpenAIKey) {
      totalConfigured += 1;
      const response = await requestProvider('openai', 'https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_KEY}` },
        body: JSON.stringify({ model: OPENAI_MODEL, messages: [{ role: 'user', content: [{ type: 'text', text: extractionPrompt }, { type: mediaType === 'application/pdf' ? 'file' : 'image_url', ...(mediaType === 'application/pdf' ? { file: { filename: req.file.originalname, file_data: `data:${mediaType};base64,${req.file.buffer.toString('base64')}` } } : { image_url: { url: `data:${mediaType};base64,${req.file.buffer.toString('base64')}` } }) }] }], response_format: { type: 'json_object' } }),
      }, '/api/finance/extract-screenshot');
      if (response.ok) {
        const body = await response.json();
        text = body?.choices?.[0]?.message?.content || '';
      } else if (response.status === 429) {
        rateLimitedProviders += 1;
      } else {
        throw new Error(`OpenAI request failed (${response.status})`);
      }
    }
    if (!text && rateLimitedProviders > 0 && rateLimitedProviders === totalConfigured) return rateLimitError(res);
    const extracted = parseAiJson(text);
    if (!extracted || typeof extracted !== 'object') return res.status(500).json({ error: 'AI returned invalid screenshot details' });
    return res.json({ extracted: {
      amount: Number.isFinite(Number(extracted.amount)) && Number(extracted.amount) > 0 ? Number(extracted.amount) : null,
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(extracted.date || '')) ? extracted.date : null,
      paymentMode: PAYMENT_MODES.has(extracted.paymentMode) ? extracted.paymentMode : null,
      counterpartyName: extracted.counterpartyName ? String(extracted.counterpartyName).trim().slice(0, 160) : null,
      note: extracted.note ? String(extracted.note).trim().slice(0, 1000) : null,
      type: FINANCE_TYPES.has(extracted.type) && extracted.type !== 'lent' && extracted.type !== 'borrowed' ? extracted.type : null,
    } });
  } catch (error) {
    console.error('Finance screenshot extraction failed:', error);
    return res.status(500).json({ error: 'Unable to read payment details from this screenshot' });
  }
});

app.post('/api/finance/transactions', authMiddleware, async (req, res) => {
  try {
    const transaction = normalizeTransaction(req.body || {});
    if (!transaction) return res.status(400).json({ error: 'Type, positive amount, payment mode, and date are required' });
    await saveFinanceTransaction(req.user.email, transaction);
    return res.status(201).json({ transaction });
  } catch (error) {
    console.error('Finance transaction creation failed:', error);
    return res.status(500).json({ error: 'Unable to save transaction' });
  }
});

app.get('/api/finance/transactions', authMiddleware, async (req, res) => {
  try {
    const transactions = filterFinanceTransactions(await listFinanceTransactions(req.user.email), req.query || {});
    return res.json({ transactions });
  } catch (error) {
    console.error('Finance transaction listing failed:', error);
    return res.status(500).json({ error: 'Unable to load transactions' });
  }
});

app.patch('/api/finance/transactions/:id', authMiddleware, async (req, res) => {
  try {
    const transactions = await listFinanceTransactions(req.user.email);
    const existing = transactions.find((transaction) => transaction.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'Transaction not found' });
    const transaction = normalizeTransaction(req.body || {}, existing);
    if (!transaction) return res.status(400).json({ error: 'Invalid transaction data' });
    await saveFinanceTransaction(req.user.email, transaction);
    return res.json({ transaction });
  } catch (error) {
    console.error('Finance transaction update failed:', error);
    return res.status(500).json({ error: 'Unable to update transaction' });
  }
});

app.delete('/api/finance/transactions/:id', authMiddleware, async (req, res) => {
  try {
    const deleted = await deleteFinanceTransaction(req.user.email, req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Transaction not found' });
    return res.json({ ok: true });
  } catch (error) {
    console.error('Finance transaction deletion failed:', error);
    return res.status(500).json({ error: 'Unable to delete transaction' });
  }
});

app.get('/api/finance/summary', authMiddleware, async (req, res) => {
  try {
    const transactions = filterFinanceTransactions(await listFinanceTransactions(req.user.email), req.query || {});
    return res.json(summarizeFinanceTransactions(transactions));
  } catch (error) {
    console.error('Finance summary failed:', error);
    return res.status(500).json({ error: 'Unable to load finance summary' });
  }
});

app.post('/api/quiz-generate', authMiddleware, aiRateLimit, async (req, res) => {
  try {
    const topics = Array.isArray(req.body?.topics) ? req.body.topics.filter(Boolean) : [];
  const pool = topics.length ? [...new Set(topics)] : ['Data Structures', 'DBMS', 'Computer Networks'];
  const materials = Array.isArray(req.body?.materials) ? req.body.materials : [];
  const count = Math.max(1, Math.min(10, Number(req.body?.count) || 5));
  const email = req.user?.email || 'anonymous';
  const used = new Set(await loadQuizHistoryForEmail(email));
  const cacheKey = quizCacheKey(pool, materials);
  const cached = (await loadCachedQuizQuestions(cacheKey))
    .filter((question) => question && typeof question.question === 'string' && !used.has(question.question));
  if (cached.length >= count) {
    const questions = cached.slice(0, count).map((question, index) => ({
      ...question,
      id: `cached-${Date.now()}-${index}`,
    }));
    await saveQuizHistoryForEmail(email, [...used, ...questions.map((question) => question.question)]);
    return res.json({ questions, cached: true });
  }

  const materialText = materials
    .map((material) => `${material.topic}: ${String(material.text || '').slice(0, 12000)}`)
    .join('\n\n');
  const quizPrompt = `Create exactly ${count} important, distinct multiple-choice questions ONLY about these selected topics: ${pool.join(', ')}.
Return ONLY valid JSON in this exact shape: {"questions":[{"topic":"topic name","question":"...","options":["...","...","...","..."],"answer":0}]}.
The answer must be the zero-based index of the correct option. Make every question materially different, cover different concepts, and never repeat or paraphrase these previous questions: ${JSON.stringify([...used].slice(-30))}

Chapter notes:
${materialText || 'No chapter notes supplied.'}`;
  try {
    let payload;
    let rateLimitedProviders = 0;
    let totalConfigured = 0;
    if (hasGeminiKey) {
      totalConfigured += 1;
      for (const model of await getGeminiModels()) {
        const response = await requestProvider('gemini', `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_KEY)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: quizPrompt }] }] }),
        }, '/api/quiz-generate');
        if (response.status === 429) {
          rateLimitedProviders += 1;
          console.warn('[AI] Gemini quota exhausted for quiz generation; falling back to next provider');
          break;
        } else if (response.ok) {
          const body = await response.json();
          const text = body?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('').trim() || '';
          payload = JSON.parse(text.replace(/^```json\s*|\s*```$/g, ''));
          if (payload?.questions) break;
        }
      }
    }
    if (!payload && process.env.ANTHROPIC_API_KEY) {
      totalConfigured += 1;
      const response = await requestProvider('anthropic', 'https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: 'claude-sonnet-5',
          max_tokens: 1800,
          messages: [{ role: 'user', content: quizPrompt }],
        }),
      }, '/api/quiz-generate');
      if (response.status === 429) {
        rateLimitedProviders += 1;
        console.warn('[AI] Anthropic quota exhausted for quiz generation; falling back to next provider');
      } else if (response.ok) {
        const body = await response.json();
        const text = body?.content?.map((block) => block?.text || '').join('').trim() || '';
        payload = JSON.parse(text.replace(/^```json\s*|\s*```$/g, ''));
      }
    }
    if (!payload && hasOpenAIKey) {
      totalConfigured += 1;
      const response = await requestProvider('openai', 'https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_KEY}` },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          messages: [{ role: 'user', content: quizPrompt }],
          response_format: { type: 'json_object' },
        }),
      }, '/api/quiz-generate');
      if (response.status === 429) {
        rateLimitedProviders += 1;
        console.warn('[AI] OpenAI quota exhausted for quiz generation');
      } else if (response.ok) {
        const body = await response.json();
        payload = JSON.parse(body?.choices?.[0]?.message?.content || '{}');
      }
    }
    if (!payload && rateLimitedProviders > 0 && rateLimitedProviders === totalConfigured) return rateLimitError(res);
    const aiQuestions = payload?.questions;
    if (Array.isArray(aiQuestions) && aiQuestions.length) {
      const questionTexts = new Set();
      const questions = aiQuestions.filter((question) =>
        question && typeof question.question === 'string' && Array.isArray(question.options)
        && question.options.length === 4 && Number.isInteger(question.answer)
        && question.answer >= 0 && question.answer < 4
      ).map((question, index) => ({
        id: `generated-${Date.now()}-${index}`,
        topic: pool.find((topic) => String(question.topic || '').toLowerCase().includes(String(topic).toLowerCase())) || pool[index % pool.length],
        question: question.question.trim(),
        options: question.options.map((option) => String(option)),
        answer: question.answer,
      })).filter((question) => {
        const key = question.question.toLowerCase().replace(/\s+/g, ' ').trim();
        if (!key || used.has(question.question) || questionTexts.has(key)) return false;
        questionTexts.add(key);
        return true;
      }).slice(0, count);
      if (questions.length >= count) {
        await saveCachedQuizQuestions(cacheKey, questions.map(({ id: _id, ...question }) => question));
        await saveQuizHistoryForEmail(email, [...used, ...questions.map((question) => question.question)]);
        return res.json({ questions, cached: false });
      }
    }
  } catch (error) {
    console.error('AI quiz generation failed; using local questions:', error);
  }

  const questionTemplates = [
    {
      matches: ['sql', 'dbms', 'database'],
      question: 'Which SQL clause filters rows before grouping?',
      options: ['WHERE', 'ORDER BY', 'GROUP BY', 'HAVING'],
      answer: 0,
    },
    {
      matches: ['sql', 'dbms', 'database'],
      question: 'Which SQL operation combines rows from related tables?',
      options: ['JOIN', 'SORT', 'CAST', 'INDEX'],
      answer: 0,
    },
    {
      matches: ['normalization'],
      question: 'Which normal form removes partial functional dependency?',
      options: ['1NF', '2NF', '3NF', 'BCNF'],
      answer: 1,
    },
    {
      matches: ['normalization'],
      question: 'Which normal form removes transitive dependencies?',
      options: ['1NF', '2NF', '3NF', '4NF'],
      answer: 2,
    },
    {
      matches: ['array', 'linked', 'stack', 'queue', 'tree', 'data structure'],
      question: 'Which data structure follows the LIFO principle?',
      options: ['Queue', 'Stack', 'Heap', 'Graph'],
      answer: 1,
    },
    {
      matches: ['array', 'linked', 'stack', 'queue', 'tree', 'data structure'],
      question: 'Which structure processes elements in FIFO order?',
      options: ['Stack', 'Queue', 'Tree', 'Heap'],
      answer: 1,
    },
    {
      matches: ['network', 'osi', 'tcp', 'routing'],
      question: 'How many layers are in the OSI model?',
      options: ['4', '5', '7', '8'],
      answer: 2,
    },
    {
      matches: ['network', 'osi', 'tcp', 'routing'],
      question: 'Which protocol provides reliable, ordered transport?',
      options: ['IP', 'UDP', 'TCP', 'ARP'],
      answer: 2,
    },
  ];
  const candidatePool = pool;
  const shuffledPool = [...candidatePool];
  for (let i = shuffledPool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffledPool[i], shuffledPool[j]] = [shuffledPool[j], shuffledPool[i]];
  }
  const genericTemplates = [
    (topic) => ({ question: `Which statement best describes ${topic}?`, options: [`It is a core concept in ${topic}`, 'It is unrelated to computing', 'It is only a hardware component', 'It cannot be tested'], answer: 0 }),
    (topic) => ({ question: `What is a useful way to study ${topic}?`, options: ['Practice and explain examples', 'Avoid practicing', 'Memorize without understanding', 'Skip all examples'], answer: 0 }),
    (topic) => ({ question: `Which approach helps build confidence in ${topic}?`, options: ['Apply it to a small problem', 'Ignore feedback', 'Only read the title', 'Avoid revising it'], answer: 0 }),
    (topic) => ({ question: `Which activity best checks understanding of ${topic}?`, options: ['Explain it with an example', 'Read only the heading', 'Skip difficult parts', 'Avoid questions'], answer: 0 }),
    (topic) => ({ question: `What should a learner do after making an error in ${topic}?`, options: ['Review the reasoning and try again', 'Ignore the error', 'Delete the notes', 'Stop practicing'], answer: 0 }),
  ];
  const fallbackQuestions = Array.from({ length: count * 3 }, (_, index) => {
    const topic = shuffledPool[index % shuffledPool.length];
    const matchingTemplates = questionTemplates.filter(({ matches }) =>
      matches.some((match) => topic.toLowerCase().includes(match))
    );
    const unusedTemplates = matchingTemplates.filter((candidate) => !used.has(candidate.question));
    const availableGeneric = genericTemplates
      .map((createQuestion) => createQuestion(topic))
      .filter((candidate) => !used.has(candidate.question));
    const templates = unusedTemplates.length ? unusedTemplates : availableGeneric.length ? availableGeneric : matchingTemplates;
    const template = templates[Math.floor(Math.random() * templates.length)]
      || availableGeneric[Math.floor(Math.random() * availableGeneric.length)]
      || genericTemplates[index % genericTemplates.length](topic);
    const question = {
      id: `generated-${Date.now()}-${index}`,
      topic,
      question: template.question,
      options: template.options,
      answer: template.answer,
    };
    return question;
  });
  const uniqueQuestions = [];
  const fallbackSeen = new Set(used);
  for (const question of fallbackQuestions) {
    if (fallbackSeen.has(question.question)) continue;
    fallbackSeen.add(question.question);
    uniqueQuestions.push(question);
    if (uniqueQuestions.length === count) break;
  }
  const questions = uniqueQuestions;
  if (questions.length < count) return res.status(502).json({ error: 'Unable to generate enough unique questions for this topic. Please try again.' });
  await saveCachedQuizQuestions(cacheKey, questions.map(({ id: _id, ...question }) => question));
  await saveQuizHistoryForEmail(email, [...new Set([...used, ...questions.map((question) => question.question)])]);
    return res.json({ questions });
  } catch (error) {
    console.error('Quiz generation route failed:', error);
    return res.status(500).json({ error: 'Quiz generation failed. Please try again.' });
  }
});

// Non-streaming AI endpoint (requires auth)
app.post('/api/ai', authMiddleware, aiRateLimit, async (req, res) => {
  try {
    const { prompt, context } = req.body || {};
    if (!prompt) return res.status(400).json({ error: 'Missing prompt' });

    const systemMsg = `You are EduNova AI, a helpful study assistant aware of the user's tracked subjects, weak topics, and planner. Use the provided context to tailor concise study advice.`;
    let reply = '';
    let rateLimitedCount = 0;
    let totalConfigured = 0;

    if (hasOpenAIKey) {
      totalConfigured += 1;
      try {
        const messages = [ { role: 'system', content: systemMsg }, { role: 'user', content: `${JSON.stringify(context||{})}\n\nUser: ${prompt}` } ];
        const response = await requestProvider('openai', 'https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_KEY}` },
          body: JSON.stringify({ model: OPENAI_MODEL, messages })
        }, '/api/ai');

        if (response.status === 429) {
          rateLimitedCount += 1;
          console.warn('[AI] OpenAI quota exhausted in /api/ai; falling back to next provider');
        } else if (!response.ok) {
          const body = await response.text();
          return res.status(502).json({ error: 'OpenAI API error', status: response.status, body });
        } else {
          const payload = await response.json();
          reply = payload?.choices?.[0]?.message?.content?.trim() || '';
          if (reply) return res.json({ reply });
        }
      } catch (err) {
        console.error('OpenAI error in /api/ai:', err);
      }
    }

    if (!reply && hasGeminiKey) {
      totalConfigured += 1;
      try {
        const response = await requestProvider('gemini', `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_KEY)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemMsg }] },
            contents: [{ parts: [{ text: `${JSON.stringify(context || {})}\n\nUser: ${prompt}` }] }],
          }),
        }, '/api/ai');

        if (response.status === 429) {
          rateLimitedCount += 1;
          console.warn('[AI] Gemini quota exhausted in /api/ai; falling back to next provider');
        } else if (!response.ok) {
          const body = await response.text();
          return res.status(502).json({ error: 'Gemini API error', status: response.status, body });
        } else {
          const payload = await response.json();
          reply = payload?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('').trim() || '';
          if (reply) return res.json({ reply });
        }
      } catch (err) {
        console.error('Gemini error in /api/ai:', err);
      }
    }

    if (!reply && process.env.ANTHROPIC_API_KEY) {
      totalConfigured += 1;
      try {
        const resp = await requestProvider('anthropic', 'https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': process.env.ANTHROPIC_API_KEY,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: 'claude-sonnet-5',
            max_tokens: 500,
            system: systemMsg,
            messages: [{ role: 'user', content: `${JSON.stringify(context || {})}\n\nUser: ${prompt}` }],
          }),
        }, '/api/ai');

        if (resp.status === 429) {
          rateLimitedCount += 1;
          console.warn('[AI] Anthropic quota exhausted in /api/ai');
        } else if (!resp.ok) {
          const body = await resp.text();
          return res.status(502).json({ error: 'Anthropic API error', status: resp.status, body });
        } else {
          const payload = await resp.json();
          reply = payload?.content?.map((block) => block?.text || '').join('').trim() || '';
          if (reply) return res.json({ reply });
        }
      } catch (err) {
        console.error('Anthropic error in /api/ai:', err);
      }
    }

    if (totalConfigured > 0 && rateLimitedCount === totalConfigured) {
      return rateLimitError(res);
    }

    if (totalConfigured === 0) {
      return res.status(503).json({ error: 'No AI provider configured' });
    }

    return res.status(502).json({ error: 'No AI provider returned a reply' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Simulated streaming endpoint for local testing (does not call OpenAI).
// Useful when OPENAI_API_KEY is not set.
app.post('/api/ai-stream-sim', authMiddleware, aiRateLimit, async (req, res) => {
  try {
    const { prompt } = req.body || {};
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const simulated = (`Simulated reply: ${prompt || ''}`).trim();
    const parts = simulated.split(/\s+/);
    for (const p of parts) {
      await new Promise((r) => setTimeout(r, 120));
      res.write(`data: ${JSON.stringify({ type: 'delta', text: p + ' ' })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
    return res.end();
  } catch (e) {
    console.error('Sim stream error', e);
    res.write(`data: ${JSON.stringify({ type: 'error', body: '' })}\n\n`);
    return res.end();
  }
});

async function streamOpenAI(prompt, context, res, route = '/api/ai-stream-v2') {
  const url = 'https://api.openai.com/v1/chat/completions';
  const options = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_KEY}` },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      messages: [
        { role: 'system', content: 'You are EduNova AI, a helpful study assistant aware of the user context.' },
        { role: 'user', content: `${JSON.stringify(context || {})}\n\nUser: ${prompt}` },
      ],
      stream: true,
    }),
  };

  const response = await requestProvider('openai', url, options, route);
  if (response.status === 429) {
    return { rateLimited: true };
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`OpenAI streaming request failed (${response.status}): ${text}`);
  }

  if (!res.headersSent) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
  }

  let buffer = '';
  for await (const chunk of response.body) {
    buffer += chunk.toString('utf8');
    const events = buffer.split('\n\n');
    buffer = events.pop() || '';
    for (const event of events) {
      const data = event.replace(/^data:\s*/m, '').trim();
      if (!data || data === '[DONE]') continue;
      try {
        const payload = JSON.parse(data);
        const text = payload?.choices?.[0]?.delta?.content;
        if (text) sendSse(res, { type: 'delta', text });
      } catch {
        // ignore JSON parse error in streaming chunks
      }
    }
  }
  return { success: true };
}

async function streamAnthropic(prompt, context, res, route = '/api/ai-stream-v2') {
  const url = 'https://api.anthropic.com/v1/messages';
  const options = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: 500,
      stream: true,
      system: 'You are EduNova AI, a helpful study assistant aware of the user context.',
      messages: [{ role: 'user', content: `${JSON.stringify(context || {})}\n\nUser: ${prompt}` }],
    }),
  };

  const response = await requestProvider('anthropic', url, options, route);
  if (response.status === 429) {
    return { rateLimited: true };
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Anthropic streaming request failed (${response.status}): ${text}`);
  }

  if (!res.headersSent) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
  }

  let buffer = '';
  for await (const chunk of response.body) {
    buffer += chunk.toString('utf8');
    const events = buffer.split('\n\n');
    buffer = events.pop() || '';
    for (const event of events) {
      const data = event.split('\n').find((line) => line.startsWith('data:'))?.replace(/^data:\s*/, '');
      if (!data) continue;
      try {
        const payload = JSON.parse(data);
        const text = payload?.type === 'content_block_delta' ? payload?.delta?.text : '';
        if (text) sendSse(res, { type: 'delta', text });
      } catch {
        // ignore JSON parse error in streaming chunks
      }
    }
  }
  return { success: true };
}

async function streamGemini(prompt, context, res, route = '/api/ai-stream-v2') {
  const model = GEMINI_MODEL;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(GEMINI_KEY)}`;
  const options = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: 'You are EduNova AI, a helpful study assistant aware of the user context.' }] },
      contents: [{ parts: [{ text: `${JSON.stringify(context || {})}\n\nUser: ${prompt}` }] }],
    }),
  };

  const response = await requestProvider('gemini', url, options, route);
  if (response.status === 429) {
    return { rateLimited: true };
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Gemini streaming request failed (${response.status}): ${text}`);
  }

  if (!res.headersSent) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
  }

  let buffer = '';
  for await (const chunk of response.body) {
    buffer += chunk.toString('utf8');
    const events = buffer.split('\n\n');
    buffer = events.pop() || '';
    for (const event of events) {
      const data = event.replace(/^data:\s*/m, '').trim();
      if (!data) continue;
      try {
        const payload = JSON.parse(data);
        const text = payload?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('') || '';
        if (text) sendSse(res, { type: 'delta', text });
      } catch {
        // ignore JSON parse error in streaming chunks
      }
    }
  }
  return { success: true };
}

// Streaming endpoint: forwards streaming chunks as SSE-style data events (JSON payloads)
app.post('/api/ai-stream', authMiddleware, aiRateLimit, async (req, res) => {
  try {
    const { prompt, context } = req.body || {};
    if (!prompt) return res.status(400).json({ error: 'Missing prompt' });

    let served = false;
    let rateLimitedCount = 0;
    let totalConfigured = 0;

    if (hasOpenAIKey) {
      totalConfigured += 1;
      const result = await streamOpenAI(prompt, context, res, '/api/ai-stream');
      if (result.success) served = true;
      else if (result.rateLimited) {
        rateLimitedCount += 1;
        console.warn('[AI] OpenAI quota exhausted in /api/ai-stream; falling back to next provider');
      }
    }

    if (!served && hasGeminiKey) {
      totalConfigured += 1;
      const result = await streamGemini(prompt, context, res, '/api/ai-stream');
      if (result.success) served = true;
      else if (result.rateLimited) {
        rateLimitedCount += 1;
        console.warn('[AI] Gemini quota exhausted in /api/ai-stream; falling back to next provider');
      }
    }

    if (!served && process.env.ANTHROPIC_API_KEY) {
      totalConfigured += 1;
      const result = await streamAnthropic(prompt, context, res, '/api/ai-stream');
      if (result.success) served = true;
      else if (result.rateLimited) {
        rateLimitedCount += 1;
        console.warn('[AI] Anthropic quota exhausted in /api/ai-stream');
      }
    }

    if (served) {
      sendSse(res, { type: 'done' });
      return res.end();
    }

    if (totalConfigured > 0 && rateLimitedCount === totalConfigured) {
      return rateLimitError(res);
    }

    if (totalConfigured === 0) {
      return res.status(503).json({ error: 'No AI provider configured' });
    }

    return res.status(502).json({ error: 'Unable to stream AI response' });
  } catch (err) {
    console.error('Streaming error in /api/ai-stream:', err);
    if (!res.headersSent) return res.status(502).json({ error: err.message || 'AI streaming failed' });
    sendSse(res, { type: 'error', body: err.message || 'AI streaming failed' });
    return res.end();
  }
});

// New AI endpoints (v2) — support Anthropic, Gemini, or OpenAI with 429 resilience
app.post('/api/ai-v2', authMiddleware, aiRateLimit, async (req, res) => {
  try {
    const { prompt, context } = req.body || {};
    if (!prompt) return res.status(400).json({ error: 'Missing prompt' });
    const systemMsg = `You are EduNova AI, a helpful study assistant aware of the user's tracked subjects, weak topics, and planner.`;

    let reply = '';
    let rateLimitedCount = 0;
    let totalConfigured = 0;

    // Prefer Anthropic if configured
    if (process.env.ANTHROPIC_API_KEY) {
      totalConfigured += 1;
      try {
        const resp = await requestProvider('anthropic', 'https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': process.env.ANTHROPIC_API_KEY,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: 'claude-sonnet-5',
            max_tokens: 500,
            system: systemMsg,
            messages: [{ role: 'user', content: `${JSON.stringify(context || {})}\n\nUser: ${prompt}` }],
          }),
        }, '/api/ai-v2');

        if (resp.status === 429) {
          rateLimitedCount += 1;
          console.warn('[AI] Anthropic quota exhausted in /api/ai-v2; falling back to next provider');
        } else if (!resp.ok) {
          const body = await resp.text();
          return res.status(502).json({ error: 'Anthropic API error', status: resp.status, body });
        } else {
          const payload = await resp.json();
          reply = payload?.content?.map((block) => block?.text || '').join('').trim() || '';
          if (reply) return res.json({ reply });
        }
      } catch (e) {
        console.error('Anthropic error in /api/ai-v2:', e);
      }
    }

    if (!reply && hasGeminiKey) {
      totalConfigured += 1;
      try {
        const response = await requestProvider('gemini', `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_KEY)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemMsg }] },
            contents: [{ parts: [{ text: `${JSON.stringify(context || {})}\n\nUser: ${prompt}` }] }],
          }),
        }, '/api/ai-v2');

        if (response.status === 429) {
          rateLimitedCount += 1;
          console.warn('[AI] Gemini quota exhausted in /api/ai-v2; falling back to next provider');
        } else if (!response.ok) {
          const body = await response.text();
          return res.status(502).json({ error: 'Gemini API error', status: response.status, body });
        } else {
          const payload = await response.json();
          reply = payload?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('').trim() || '';
          if (reply) return res.json({ reply });
        }
      } catch (e) {
        console.error('Gemini error in /api/ai-v2:', e);
      }
    }

    // Fallback to OpenAI when configured
    if (!reply && hasOpenAIKey) {
      totalConfigured += 1;
      try {
        const messages = [ { role: 'system', content: systemMsg }, { role: 'user', content: `${JSON.stringify(context||{})}\n\nUser: ${prompt}` } ];
        const response = await requestProvider('openai', 'https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_KEY}` },
          body: JSON.stringify({ model: OPENAI_MODEL, messages })
        }, '/api/ai-v2');

        if (response.status === 429) {
          rateLimitedCount += 1;
          console.warn('[AI] OpenAI quota exhausted in /api/ai-v2');
        } else if (!response.ok) {
          const body = await response.text();
          return res.status(502).json({ error: 'OpenAI API error', status: response.status, body });
        } else {
          const payload = await response.json();
          reply = payload?.choices?.[0]?.message?.content?.trim() || '';
          if (reply) return res.json({ reply });
        }
      } catch (e) {
        console.error('OpenAI error in /api/ai-v2:', e);
      }
    }

    if (totalConfigured > 0 && rateLimitedCount === totalConfigured) {
      return rateLimitError(res);
    }

    if (totalConfigured === 0) {
      return res.status(503).json({ error: 'No AI provider configured (set GEMINI_API_KEY, ANTHROPIC_API_KEY, or OPENAI_API_KEY)' });
    }

    return res.status(502).json({ error: 'No AI provider returned a reply' });
  } catch (e) {
    console.error('ai-v2 error:', e);
    return res.status(500).json({ error: 'server error' });
  }
});

app.post('/api/quiz-explain', authMiddleware, aiRateLimit, async (req, res) => {
  try {
    const { question, options, correctAnswerIndex, userAnswerIndex } = req.body || {};
    if (
      typeof question !== 'string' ||
      !Array.isArray(options) ||
      options.length !== 4 ||
      !Number.isInteger(correctAnswerIndex) ||
      correctAnswerIndex < 0 ||
      correctAnswerIndex >= options.length ||
      !Number.isInteger(userAnswerIndex) ||
      userAnswerIndex < 0 ||
      userAnswerIndex >= options.length
    ) {
      return res.status(400).json({ error: 'Question, four options, and valid answer indexes are required' });
    }

    const correctOption = options[correctAnswerIndex];
    const userOption = options[userAnswerIndex];
    const prompt = `Explain this multiple-choice answer in 2-4 concise sentences. Explain why the correct option is right. ${userAnswerIndex !== correctAnswerIndex ? 'The student chose a wrong answer, so briefly explain why that choice is a common mistake.' : 'The student answered correctly, so reinforce the key idea.'}

Question: ${question}
Options: ${options.map((option, index) => `${index}: ${option}`).join(' | ')}
Correct option: ${correctAnswerIndex}: ${correctOption}
Student option: ${userAnswerIndex}: ${userOption}
Return only the explanation text.`;
    let explanation = '';
    let rateLimitedProviders = 0;
    let totalConfigured = 0;

    if (process.env.ANTHROPIC_API_KEY) {
      totalConfigured += 1;
      const response = await requestProvider('anthropic', 'https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-5',
          max_tokens: 300,
          messages: [{ role: 'user', content: prompt }],
        }),
      }, '/api/quiz-explain');
      if (response.status === 429) {
        rateLimitedProviders += 1;
        console.warn('[AI] Anthropic quota exhausted for quiz explanation; trying the next provider');
      } else if (response.ok) {
        const payload = await response.json();
        explanation = payload?.content?.map((block) => block?.text || '').join('').trim() || '';
      }
    }

    if (!explanation && hasGeminiKey) {
      totalConfigured += 1;
      for (const model of await getGeminiModels()) {
        const response = await requestProvider('gemini', `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_KEY)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
        }, '/api/quiz-explain');
        if (response.status === 429) {
          rateLimitedProviders += 1;
          console.warn('[AI] Gemini quota exhausted for quiz explanation; trying the next provider');
          break;
        } else if (response.ok) {
          const payload = await response.json();
          explanation = payload?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('').trim() || '';
          if (explanation) break;
        }
      }
    }

    if (!explanation && hasOpenAIKey) {
      totalConfigured += 1;
      const response = await requestProvider('openai', 'https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_KEY}` },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          messages: [{ role: 'user', content: prompt }],
        }),
      }, '/api/quiz-explain');
      if (response.status === 429) {
        rateLimitedProviders += 1;
        console.warn('[AI] OpenAI quota exhausted for quiz explanation');
      } else if (response.ok) {
        const payload = await response.json();
        explanation = payload?.choices?.[0]?.message?.content?.trim() || '';
      }
    }

    if (explanation) return res.json({ explanation });

    if (totalConfigured > 0 && rateLimitedProviders === totalConfigured) {
      return rateLimitError(res);
    }

    return res.status(502).json({ error: 'No AI provider returned an explanation' });
  } catch (error) {
    console.error('Quiz explanation failed:', error);
    return res.status(502).json({ error: 'Unable to generate quiz explanation' });
  }
});

app.post('/api/ai-stream-v2', authMiddleware, aiRateLimit, async (req, res) => {
  try {
    const { prompt, context } = req.body || {};
    if (!prompt) return res.status(400).json({ error: 'Missing prompt' });

    let served = false;
    let rateLimitedCount = 0;
    let totalConfigured = 0;

    if (hasGeminiKey) {
      totalConfigured += 1;
      const result = await streamGemini(prompt, context, res, '/api/ai-stream-v2');
      if (result.success) {
        served = true;
      } else if (result.rateLimited) {
        rateLimitedCount += 1;
        console.warn('[AI] Gemini quota exhausted in /api/ai-stream-v2; falling back to next provider');
      }
    }

    if (!served && process.env.ANTHROPIC_API_KEY) {
      totalConfigured += 1;
      const result = await streamAnthropic(prompt, context, res, '/api/ai-stream-v2');
      if (result.success) {
        served = true;
      } else if (result.rateLimited) {
        rateLimitedCount += 1;
        console.warn('[AI] Anthropic quota exhausted in /api/ai-stream-v2; falling back to next provider');
      }
    }

    if (!served && hasOpenAIKey) {
      totalConfigured += 1;
      const result = await streamOpenAI(prompt, context, res, '/api/ai-stream-v2');
      if (result.success) {
        served = true;
      } else if (result.rateLimited) {
        rateLimitedCount += 1;
        console.warn('[AI] OpenAI quota exhausted in /api/ai-stream-v2');
      }
    }

    if (served) {
      sendSse(res, { type: 'done' });
      return res.end();
    }

    if (totalConfigured > 0 && rateLimitedCount === totalConfigured) {
      console.error('[AI] All configured AI providers are rate-limited for /api/ai-stream-v2');
      return rateLimitError(res);
    }

    if (totalConfigured === 0) {
      return res.status(503).json({ error: 'No AI provider configured' });
    }

    return res.status(502).json({ error: 'Unable to stream AI response' });
  } catch (e) {
    console.error('Stream v2 error', e);
    if (!res.headersSent) return res.status(502).json({ error: e.message || 'AI streaming failed' });
    sendSse(res, { type: 'error', body: e.message || 'AI streaming failed' });
    return res.end();
  }
});

app.use('/api', (req, res) => {
  return res.status(404).json({ error: 'API route not found' });
});

app.use('/api', (error, req, res, next) => {
  if (res.headersSent) return next(error);
  console.error('API request failed:', error);
  return res.status(error.statusCode || 500).json({ error: error.message || 'API request failed' });
});

// In production the Express service serves the Vite build and provides SPA fallback.
// Keep API routes above this middleware so /api requests are never swallowed.
const distDir = path.join(projectRoot, 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    return res.sendFile(path.join(distDir, 'index.html'));
  });
}

const port = process.env.PORT || 5174;
async function startServer() {
  try {
    await initDb();
  } catch (error) {
    console.error('[DB] Database initialization failed; starting in database-unavailable mode:', error.message || error);
  }
  app.listen(port, () => {
    console.log(`EduNova AI server running on http://localhost:${port}`);
  });
}

startServer();
