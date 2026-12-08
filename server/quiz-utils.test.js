import test from 'node:test';
import assert from 'node:assert/strict';
import { areQuizQuestionsSimilar, isValidQuizQuestion, selectQuizQuestions } from './quiz-utils.js';

test('rejects repeated questions with superficial wording changes', () => {
  assert.equal(areQuizQuestionsSimilar(
    'How does normalization reduce update anomalies in a relational database?',
    'How can normalization help reduce update anomalies in relational databases?',
  ), true);
  assert.equal(areQuizQuestionsSimilar(
    'How does normalization reduce update anomalies in a relational database?',
    'What is the time complexity of binary search on a sorted array?',
  ), false);
});

test('accepts a substantive MCQ with four distinct choices', () => {
  assert.equal(isValidQuizQuestion({
    question: 'A relation has a composite key and a non-key attribute depends on only one key component. Which normal form is violated?',
    options: ['First normal form', 'Second normal form', 'Third normal form', 'Boyce-Codd normal form'],
    answer: 1,
  }), true);
});

test('rejects generic filler and duplicate answer options', () => {
  assert.equal(isValidQuizQuestion({
    question: 'Which statement best describes this topic?',
    options: ['It is important', 'It is unrelated', 'It is hardware', 'It cannot be tested'],
    answer: 0,
  }), false);
  assert.equal(isValidQuizQuestion({
    question: 'Given this input, which algorithmic approach yields the shortest path?',
    options: ['Dijkstra', 'Dijkstra', 'Bellman-Ford', 'Floyd-Warshall'],
    answer: 0,
  }), false);
});

test('keeps only distinct valid questions and maps partial topic labels to selected topics', () => {
  const candidates = [
    {
      topic: 'Dynamic programming',
      question: 'A recurrence has overlapping subproblems and optimal substructure. Which approach avoids recomputing states?',
      options: ['Memoization', 'Randomized hashing', 'Linear probing', 'Depth-first traversal'],
      answer: 0,
    },
    {
      topic: 'unselected topic',
      question: 'A relation has a composite key and a non-key attribute depends on only one key component. Which normal form is violated?',
      options: ['First normal form', 'Second normal form', 'Third normal form', 'Boyce-Codd normal form'],
      answer: 1,
    },
  ];
  const questions = selectQuizQuestions(candidates, ['Algorithms: Dynamic programming'], [], 5);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].topic, 'Algorithms: Dynamic programming');
});
