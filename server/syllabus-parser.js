function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function isMetadataLine(value) {
  return /^\d{1,3}$/.test(value)
    || /^(?:page\s+\d+|syllabus|contents|table of contents|semester|university|college|department|credits?|credit hours?|lecture|tutorial|practical|total|elective|objectives|course\s+(?:description|code|type|objectives?|outcomes?)|references?|textbooks?|suggested readings|learning outcomes?|assessment|evaluation|examination|exam pattern|internal marks|external marks|contact hours|teaching scheme|prepared by|approved by|academic year|l\s*[-/]\s*t\s*[-/]\s*p)\b/i.test(value)
    || /^(?:co|po|pso)\s*\d+\b/i.test(value)
    || /^\(?[A-Z]{2,8}[-\s]?\d{2,4}\)?$/i.test(value);
}

const UNIT_PREFIX = /^(?:(?:topic|unit|module|chapter)\s*(?:(?:[-:]\s*)?(?:[ivxlcdm]+|\d+(?:\.\d+)*|[a-z]))?\s*[:.)\-–—]\s*)/i;

function splitSyllabusTopics(topicNames) {
  const topics = topicNames.flatMap((topic) => String(topic || '')
    .split(/\r?\n|[;|•●▪]+/)
    .flatMap((part) => part.split(/(?<=[.!?])\s+(?=[A-Z0-9])/))
    .flatMap((part) => part.split(/(?:^|\s)(?:\d+(?:\.\d+)*[).:-])\s+/))
    .flatMap((part) => part.split(/,\s*(?=[A-Za-z0-9])/)))
    .map((topic) => normalizeText(topic
      .replace(/^[\s\-–—*•▪●]+/, '')
      .replace(UNIT_PREFIX, '')
      .replace(/^(?:\d+(?:\.\d+)*[).:-]\s*)+/, '')
      .replace(/^(?:topic|subtopic)\s*[:.)\-–—]\s*/i, '')
      .replace(/[.!?]+$/, '')))
    .filter((topic) => topic.length >= 3 && topic.length <= 180 && /[a-z]/i.test(topic) && !isMetadataLine(topic));
  return [...new Map(topics.map((topic) => [topic.toLowerCase(), topic])).values()];
}

function createSubject(name, code, topicNames, index) {
  const normalizedName = normalizeText(name).replace(/^[\s\-–—:]+|[\s\-–—:]+$/g, '');
  if (!normalizedName || normalizedName.length < 4 || isMetadataLine(normalizedName) || /^(?:unit|module|chapter|topic)\b/i.test(normalizedName)) return null;
  const topics = splitSyllabusTopics(topicNames).slice(0, 200);
  return {
    id: `pdf-${index + 1}`,
    name: normalizedName,
    code: normalizeText(code),
    topics: topics.map((topic, topicIndex) => ({
      id: `pdf-topic-${index + 1}-${topicIndex + 1}`,
      name: topic,
      mastery: 0,
    })),
  };
}

export function normalizeSyllabusSubjects(input) {
  if (!Array.isArray(input)) return [];
  const subjects = [];
  const seen = new Set();
  for (const candidate of input) {
    if (!candidate || typeof candidate.name !== 'string') continue;
    const subject = createSubject(
      candidate.name,
      typeof candidate.code === 'string' ? candidate.code : '',
      Array.isArray(candidate.topics) ? candidate.topics.filter((topic) => typeof topic === 'string') : [],
      subjects.length,
    );
    if (!subject) continue;
    const key = subject.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    subjects.push({ ...subject, id: `pdf-${subjects.length + 1}` });
    if (subjects.length === 30) break;
  }
  return subjects;
}

function parseCourseHeader(line) {
  const normalized = normalizeText(line)
    .replace(/^(?:\d{1,2}[\s.)-]+)+/, '')
    .replace(/^\(((?:\d{2,4}[-\s]?)?[A-Z]{2,8}[-\s]?\d{2,4})\)\s*/i, '$1 ');
  const leadingCode = normalized.match(/^((?:\d{2,4}[-\s]?)?[A-Z]{2,8}[-\s]?\d{2,4})\s*(?:[:.)\-–—]\s*|\s+)(.{4,120})$/i);
  if (leadingCode) return { code: normalizeText(leadingCode[1]), name: leadingCode[2] };
  const trailingCode = normalized.match(/^(.{4,100}?)\s*\(((?:\d{2,4}[-\s]?)?[A-Z]{2,8}[-\s]?\d{2,4})\)$/i);
  if (trailingCode) return { code: normalizeText(trailingCode[2]), name: trailingCode[1] };
  return null;
}

function addTopicsToSubject(subject, topicLine) {
  const normalized = normalizeText(topicLine);
  if (!normalized || isMetadataLine(normalized)
    || /^(?:(?:unit|module|chapter)\s*(?:[-:]\s*)?(?:[ivxlcdm]+|\d+(?:\.\d+)*|[a-z]))$/i.test(normalized)) return;
  const labeled = normalized.match(/^(?:(?:unit|module|chapter)\s*(?:(?:[-:]\s*)?(?:[ivxlcdm]+|\d+(?:\.\d+)*|[a-z]))?\s*[:.)\-–—]\s*)(.+)$/i);
  const content = labeled ? labeled[1] : normalized;
  subject.topics.push(...splitSyllabusTopics([content]));
}

export function parseSyllabusText(text) {
  const lines = String(text || '')
    .replace(/\f/g, '\n')
    .replace(/--\s*\d+\s+of\s+\d+\s*--/gi, '\n')
    .replace(/\s+(?=(?:unit|module|chapter)\s*(?:[-:]\s*)?(?:[ivxlcdm]+|\d+(?:\.\d+)*|[a-z])\s*[:.)\-–—])/gi, '\n')
    .replace(/\s+(?=(?:subject|course)(?:\s+name)?\s*:)/gi, '\n')
    .split(/\r?\n/)
    .flatMap((line) => line.split(/\t+|\s{2,}/))
    .map((line) => normalizeText(line).replace(/^[\s\-–—*•▪●]+/, ''))
    .filter(Boolean);

  const labeledSubjects = [];
  let currentLabeledSubject = null;
  for (const line of lines) {
    const subjectMatch = line.match(/^(?:subject|course)(?:\s+name)?\s*:\s*(.+)$/i);
    const topicMatch = line.match(/^(?:topic|unit|module|chapter)\s*(?:(?:[-:]\s*)?(?:[ivxlcdm]+|\d+(?:\.\d+)*|[a-z]))?\s*[:.)\-–—]\s*(.+)$/i);
    if (subjectMatch) {
      currentLabeledSubject = { name: subjectMatch[1], code: '', topics: [] };
      labeledSubjects.push(currentLabeledSubject);
    } else if (currentLabeledSubject && topicMatch) {
      addTopicsToSubject(currentLabeledSubject, line);
    } else if (currentLabeledSubject && line && !isMetadataLine(line)) {
      addTopicsToSubject(currentLabeledSubject, line);
    }
  }
  if (labeledSubjects.length) return normalizeSyllabusSubjects(labeledSubjects);

  const codedSubjects = [];
  let currentSubject = null;
  let pendingCourseCode = '';
  for (const line of lines) {
    const header = parseCourseHeader(line);
    if (header) {
      currentSubject = { ...header, topics: [] };
      codedSubjects.push(currentSubject);
      pendingCourseCode = '';
    } else if (/^\(?((?:\d{2,4}[-\s]?)?[A-Z]{2,8}[-\s]?\d{2,4})\)?$/i.test(line)) {
      pendingCourseCode = line.replace(/[()]/g, '');
    } else if (pendingCourseCode && !isMetadataLine(line) && !/^(?:unit|module|chapter|topic)\b/i.test(line)) {
      currentSubject = { code: pendingCourseCode, name: line, topics: [] };
      codedSubjects.push(currentSubject);
      pendingCourseCode = '';
    } else if (currentSubject) {
      addTopicsToSubject(currentSubject, line);
    }
  }
  return normalizeSyllabusSubjects(codedSubjects);
}

export function selectSyllabusSubjects(text, aiSubjects) {
  const structuredSubjects = parseSyllabusText(text);
  if (structuredSubjects.length) return structuredSubjects;
  return normalizeSyllabusSubjects(aiSubjects);
}
