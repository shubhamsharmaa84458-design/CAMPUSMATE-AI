const QUESTION_STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'does', 'for', 'from',
  'how', 'in', 'is', 'it', 'of', 'on', 'or', 'should', 'that', 'the', 'to',
  'was', 'what', 'when', 'which', 'who', 'why', 'with',
]);

export function normalizeQuizQuestion(question) {
  return String(question || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function questionTokens(question) {
  return new Set(normalizeQuizQuestion(question)
    .split(/\s+/)
    .filter((token) => token.length > 1 && !QUESTION_STOP_WORDS.has(token))
    .map((token) => token.endsWith('ies') ? `${token.slice(0, -3)}y`
      : token.endsWith('s') && !token.endsWith('ss') ? token.slice(0, -1) : token));
}

export function areQuizQuestionsSimilar(first, second) {
  const firstText = normalizeQuizQuestion(first);
  const secondText = normalizeQuizQuestion(second);
  if (!firstText || !secondText) return false;
  if (firstText === secondText) return true;

  const firstTokens = questionTokens(firstText);
  const secondTokens = questionTokens(secondText);
  if (Math.min(firstTokens.size, secondTokens.size) < 5) return false;
  let shared = 0;
  for (const token of firstTokens) if (secondTokens.has(token)) shared += 1;
  return shared / Math.min(firstTokens.size, secondTokens.size) >= 0.8;
}

export function isValidQuizQuestion(question) {
  if (!question || typeof question.question !== 'string' || !Array.isArray(question.options)
    || question.options.length !== 4 || !Number.isInteger(question.answer)
    || question.answer < 0 || question.answer > 3) return false;

  const prompt = question.question.trim();
  const normalizedPrompt = normalizeQuizQuestion(prompt);
  if (prompt.length < 20 || prompt.length > 500 || !prompt.endsWith('?')) return false;
  if (/^(?:which statement best describes|what is a useful way to study|what activity best checks understanding|which activity best checks understanding)\b/i.test(prompt)) return false;
  if (/(?:\bthis topic\b|\bselected topic\b|\btopic name\b)/i.test(prompt)) return false;
  if (question.options.some((option) => !['string', 'number'].includes(typeof option))) return false;

  const options = question.options.map((option) => String(option || '').trim());
  if (options.some((option) => option.length < 1 || option.length > 240)) return false;
  if (new Set(options.map((option) => normalizeQuizQuestion(option))).size !== 4) return false;
  return normalizedPrompt.length > 0;
}

export function selectQuizQuestions(candidates, topics, previousQuestions, limit) {
  const questions = [];
  for (const candidate of candidates) {
    if (!isValidQuizQuestion(candidate)) continue;
    const requestedTopic = topics.find((topic) =>
      String(candidate.topic || '').trim().toLowerCase() === topic.toLowerCase()
      || (candidate.topic && (
        topic.toLowerCase().includes(String(candidate.topic).trim().toLowerCase())
        || String(candidate.topic).trim().toLowerCase().includes(topic.toLowerCase())
      ))
    );
    if (candidate.topic && !requestedTopic) continue;
    const questionText = candidate.question.trim();
    if (previousQuestions.some((previous) => areQuizQuestionsSimilar(questionText, previous))) continue;
    if (questions.some((question) => areQuizQuestionsSimilar(questionText, question.question))) continue;
    questions.push({
      topic: requestedTopic || topics[questions.length % topics.length],
      question: questionText,
      options: candidate.options.map((option) => String(option).trim()),
      answer: candidate.answer,
    });
    if (questions.length === limit) break;
  }
  return questions;
}
